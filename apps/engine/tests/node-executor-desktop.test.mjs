import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPersonalSandboxExecutor } from "../lib/node-executor.mjs";
import { createDesktopConfigStore, parseConnectUri, resolveLocalEngineDataDir } from "../../desktop/lib/desktop-config.mjs";
import { renderUserUnit } from "../../desktop/lib/background-service.mjs";

test("personal_sandbox node executor: enforces privacy masking, symlink boundaries, and Diff & Apply approvals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-node-exec-"));
  try {
    const fakeHome = join(dir, "home");
    const sandbox = join(dir, "sandbox");
    const proj = join(fakeHome, "proj");
    const sshDir = join(fakeHome, ".ssh");
    mkdirSync(proj, { recursive: true });
    mkdirSync(sshDir, { recursive: true });

    writeFileSync(join(proj, "readme.txt"), "hello kenwise\n", "utf8");
    writeFileSync(join(proj, ".env"), "SECRET=top-secret\n", "utf8");
    writeFileSync(join(sshDir, "id_ed25519"), "PRIVATE KEY\n", "utf8");
    symlinkSync(join(sshDir, "id_ed25519"), join(proj, "sneaky-link"));

    const executor = createPersonalSandboxExecutor({
      sandboxRoot: sandbox,
      grantedFolders: [proj],
      home: fakeHome,
      mode: "personal_sandbox",
    });

    // Allowed read in granted folder works.
    const okRead = await executor.execute({ taskId: "t1", title: "Read readme", payload: { kind: "read_file", path: join(proj, "readme.txt") } });
    assert.equal(okRead.status, "completed");
    assert.equal(okRead.output.content, "hello kenwise\n");

    // Masked .env, .ssh, and symlink pointing to .ssh are all blocked!
    const envRead = await executor.execute({ taskId: "t2", title: "Read env", payload: { kind: "read_file", path: join(proj, ".env") } });
    assert.equal(envRead.status, "failed");
    assert.match(envRead.error, /masked/i);

    const sshRead = await executor.execute({ taskId: "t3", title: "Read ssh", payload: { kind: "read_file", path: join(sshDir, "id_ed25519") } });
    assert.equal(sshRead.status, "failed");

    const linkRead = await executor.execute({ taskId: "t4", title: "Read symlink", payload: { kind: "read_file", path: join(proj, "sneaky-link") } });
    assert.equal(linkRead.status, "failed");

    // list_dir hides .env and symlink to .ssh!
    const listed = await executor.execute({ taskId: "t5", title: "List proj", payload: { kind: "list_dir", path: proj } });
    assert.equal(listed.status, "completed");
    assert.deepEqual(listed.output.entries.map((e) => e.name), ["readme.txt"]);

    // propose_patch on read-only granted personal folder NEVER mutates file directly — queues Tier 1 approval!
    const proposedApprovals = [];
    const patchRes = await executor.execute(
      { taskId: "t6", title: "Patch readme", payload: { kind: "propose_patch", targetPath: join(proj, "readme.txt"), content: "updated\n" } },
      { proposeApproval: async (card) => { proposedApprovals.push(card); return { approval: { approvalId: "apr-1" } }; } }
    );
    assert.equal(patchRes.status, "completed");
    assert.equal(patchRes.output.applied, false);
    assert.equal(patchRes.output.pendingApproval, true);
    assert.equal(patchRes.output.approvalId, "apr-1");
    assert.equal(proposedApprovals.length, 1);
    assert.equal(readFileSync(join(proj, "readme.txt"), "utf8"), "hello kenwise\n");

    // Writing inside sandboxRoot applies directly.
    const sbWrite = await executor.execute({ taskId: "t7", title: "Write sandbox", payload: { kind: "write_file", path: "draft.md", content: "# Draft\n" } });
    assert.equal(sbWrite.status, "completed");
    assert.equal(sbWrite.output.applied, true);
    assert.equal(readFileSync(join(sandbox, "draft.md"), "utf8"), "# Draft\n");

    // sandbox_exec runs cleanly without leaking secrets.
    const execRes = await executor.execute({
      taskId: "t8",
      title: "Run node",
      payload: { kind: "sandbox_exec", command: process.execPath, args: ["-e", "console.log('node-ok')"] },
    });
    assert.equal(execRes.status, "completed");
    assert.match(execRes.output.stdout, /node-ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Desktop config store: XDG paths, safeStorage encryption, kenwise://connect parsing, and systemd unit", () => {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-desktop-cfg-"));
  try {
    const configPath = join(dir, "desktop.json");
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`ENC:${s}`, "utf8"),
      decryptString: (b) => b.toString("utf8").replace(/^ENC:/, ""),
    };
    const store = createDesktopConfigStore({ configPath, safeStorage: mockSafeStorage });
    store.setRemoteConnection({
      url: "https://uxserver.tailnet.ts.net/",
      clientId: "client-1",
      clientName: "Laptop",
      token: "kwc_client-1.supersecret",
      autoPairNode: true,
      grantedFolders: ["~/proj"],
    });
    store.setRemoteNode({ nodeId: "node-laptop", token: "kwn_node-laptop.nodesecret", enabled: true });

    // Plaintext tokens must NOT appear in desktop.json on disk.
    const rawDisk = readFileSync(configPath, "utf8");
    assert.equal(rawDisk.includes("supersecret"), false);
    assert.equal(rawDisk.includes("nodesecret"), false);
    assert.equal(store.getRemoteToken(), "kwc_client-1.supersecret");
    assert.equal(store.getNodeToken(), "kwn_node-laptop.nodesecret");

    // Deep-link parsing validates scheme & host cleanly.
    const parsed = parseConnectUri("kenwise://connect?url=https%3A%2F%2Fuxserver.tailnet.ts.net&code=KW-ABCD-1234-EFGH");
    assert.deepEqual(parsed, { url: "https://uxserver.tailnet.ts.net", code: "KW-ABCD-1234-EFGH" });
    assert.equal(parseConnectUri("kenwise://connect?url=javascript:alert(1)&code=KW-1234"), null);

    // XDG data dir never points inside /opt/KenWise.
    const dataDir = resolveLocalEngineDataDir({ projectRoot: "/opt/KenWise", env: { XDG_DATA_HOME: join(dir, "xdg-data") }, home: dir });
    assert.equal(dataDir, join(dir, "xdg-data", "kenwise"));

    const unit = renderUserUnit({ nodeBin: "/usr/bin/node", engineEntry: "/opt/KenWise/apps/engine/server.mjs", dataDir, projectRoot: "/opt/KenWise", port: 4317 });
    assert.match(unit, /EV_DATA_DIR=/);
    assert.match(unit, /KENWISE_USE_XDG=1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NodeManager + personal_sandbox executor: paused_offline transitions and resumes cleanly once", async () => {
  const { openStore } = await import("../lib/store.mjs");
  const { NodeManager } = await import("../lib/node-manager.mjs");
  const dir = mkdtempSync(join(tmpdir(), "kenwise-node-pause-"));
  const store = openStore({ path: ":memory:" });
  try {
    let now = Date.parse("2026-12-12T12:00:00Z");
    const mgr = new NodeManager({ store, defaultHeartbeatTtlMs: 10_000, clock: () => now });
    const { node } = mgr.pair({ name: "Laptop", mode: "personal_sandbox" });
    mgr.heartbeat(node.nodeId, { capabilities: ["files", "cli:claude"], grantedFolders: [dir] });

    const task = mgr.dispatchTask({ nodeId: node.nodeId, title: "Run sandbox echo", payload: { kind: "echo", msg: "resume-ok" } });
    assert.equal(task.status, "running");

    // Simulate laptop lid close (heartbeat timeout) -> task pauses cleanly.
    now += 15_000;
    const expired = mgr.sweepOffline();
    assert.equal(expired.length, 1);
    assert.equal(mgr.getTask(task.taskId).status, "paused_offline");

    // Laptop wakes up -> heartbeat resumes task to running and executor completes it at most once.
    const resumed = mgr.heartbeat(node.nodeId, { capabilities: ["files", "cli:claude"], grantedFolders: [dir] });
    assert.equal(resumed.resumedTasks.length, 1);
    assert.equal(resumed.resumedTasks[0].taskId, task.taskId);

    const executor = createPersonalSandboxExecutor({ sandboxRoot: dir, mode: "personal_sandbox" });
    const out = await executor.execute(resumed.resumedTasks[0]);
    const done = mgr.completeTask(node.nodeId, task.taskId, out);
    assert.equal(done.replayed, false);
    assert.equal(done.task.status, "completed");
    assert.equal(done.task.execCount, 1);

    // Replay completion is idempotent.
    const replay = mgr.completeTask(node.nodeId, task.taskId, out);
    assert.equal(replay.replayed, true);
    assert.equal(replay.task.execCount, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
