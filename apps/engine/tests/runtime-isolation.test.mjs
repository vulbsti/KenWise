import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { probeNodeBinary, resolveNodeRuntime } from "../lib/runtime-resolver.mjs";
import { discoverContainerRuntime, isRemoteDockerEndpoint, resetContainerDiscoveryCache } from "../lib/place.mjs";
import { openClawCommand } from "../lib/openclaw-worker-adapter.mjs";
import { renderUserUnit } from "../../desktop/lib/background-service.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-runtime-iso-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resolveNodeRuntime honors priority: KENWISE_NODE_BIN -> runtime/node -> Electron (ELECTRON_RUN_AS_NODE=1) -> rejects Node 18", () => {
  const projectRoot = "/opt/KenWise";
  const bundledNode = join(projectRoot, "runtime", "node");
  const bundledElectron = join(projectRoot, "electron", "electron");

  // 1. Explicit KENWISE_NODE_BIN wins when healthy
  const explicit = resolveNodeRuntime({
    projectRoot,
    electronExecPath: bundledElectron,
    env: { KENWISE_NODE_BIN: "/custom/node22" },
    existsSyncImpl: (p) => p === bundledNode || p === bundledElectron,
    execPath: "/usr/bin/node",
    isElectronProcess: false,
    probe: (bin) => ({ ok: true, version: bin === "/custom/node22" ? "22.19.0" : "22.16.0", hasSqlite: true }),
  });
  assert.equal(explicit.command, "/custom/node22");
  assert.equal(explicit.source, "env");
  assert.deepEqual(explicit.envPatch, {});

  // 2. Incompatible KENWISE_NODE_BIN (Node 18 without sqlite) falls through to bundled runtime/node
  const fromBundledNode = resolveNodeRuntime({
    projectRoot,
    electronExecPath: bundledElectron,
    env: { KENWISE_NODE_BIN: "/nvm/v18/bin/node" },
    existsSyncImpl: (p) => p === bundledNode || p === bundledElectron,
    execPath: "/nvm/v18/bin/node",
    isElectronProcess: false,
    probe: (bin) => {
      if (bin === "/nvm/v18/bin/node") return { ok: true, version: "18.20.4", hasSqlite: false };
      if (bin === bundledNode) return { ok: true, version: "22.19.0", hasSqlite: true };
      return { ok: false, version: null, hasSqlite: false };
    },
  });
  assert.equal(fromBundledNode.command, bundledNode);
  assert.equal(fromBundledNode.source, "bundled-node");
  assert.deepEqual(fromBundledNode.envPatch, {});

  // 3. When runtime/node is missing, falls through to bundled Electron with ELECTRON_RUN_AS_NODE=1
  const probeCalls = [];
  const fromElectron = resolveNodeRuntime({
    projectRoot,
    electronExecPath: bundledElectron,
    env: {},
    existsSyncImpl: (p) => p === bundledElectron,
    execPath: bundledElectron,
    isElectronProcess: true,
    probe: (bin, extraEnv) => {
      probeCalls.push([bin, extraEnv]);
      if (bin === bundledElectron && extraEnv.ELECTRON_RUN_AS_NODE === "1") {
        return { ok: true, version: "22.16.0", hasSqlite: true };
      }
      return { ok: false, version: "18.19.0", hasSqlite: false };
    },
  });
  assert.equal(fromElectron.command, bundledElectron);
  assert.equal(fromElectron.source, "bundled-electron");
  assert.deepEqual(fromElectron.envPatch, { ELECTRON_RUN_AS_NODE: "1" });
  assert.equal(fromElectron.version, "22.16.0");
  assert.deepEqual(probeCalls[0], [bundledElectron, { ELECTRON_RUN_AS_NODE: "1" }]);

  // 4. Rejects Node 18 without node:sqlite with clear NODE_RUNTIME_UNSUPPORTED error
  assert.throws(
    () =>
      resolveNodeRuntime({
        projectRoot,
        env: {},
        existsSyncImpl: () => false,
        execPath: "/usr/bin/node",
        isElectronProcess: false,
        probe: () => ({ ok: true, version: "18.20.0", hasSqlite: false }),
      }),
    (error) => {
      assert.equal(error.code, "NODE_RUNTIME_UNSUPPORTED");
      assert.match(error.message, /22\.16/);
      assert.match(error.message, /node:sqlite/);
      return true;
    }
  );

  // 5. Real probeNodeBinary succeeds on the current Node process
  const live = probeNodeBinary(process.execPath);
  assert.equal(live.ok, true);
  assert.equal(live.hasSqlite, true);
  assert.ok(live.version);
});

test("discoverContainerRuntime skips remote ssh:// and tcp://prod contexts and finds local Docker sockets or Podman", () => {
  resetContainerDiscoveryCache();

  assert.equal(isRemoteDockerEndpoint("ssh://ubuntu@prod.example.com"), true);
  assert.equal(isRemoteDockerEndpoint("tcp://prod.internal:2376"), true);
  assert.equal(isRemoteDockerEndpoint("tcp://10.0.0.5:2375"), true);
  assert.equal(isRemoteDockerEndpoint("tcp://127.0.0.1:2375"), false);
  assert.equal(isRemoteDockerEndpoint("tcp://localhost:2375"), false);
  assert.equal(isRemoteDockerEndpoint("tcp://[::1]:2375"), false);
  assert.equal(isRemoteDockerEndpoint("unix:///var/run/docker.sock"), false);

  // 1. Active docker context is remote ssh:// -> must NOT probe default docker info, discovers live rootless socket
  const remoteCalls = [];
  const rootlessSock = "/run/user/1000/docker.sock";
  const fromRootless = discoverContainerRuntime({
    env: { XDG_RUNTIME_DIR: "/run/user/1000", DOCKER_CONTEXT: "prod-ssh" },
    home: "/home/dev",
    existsSyncImpl: (p) => p === rootlessSock,
    execFileSyncImpl: (cmd, args, opts) => {
      remoteCalls.push({ cmd, args, host: opts?.env?.DOCKER_HOST ?? null, ctx: opts?.env?.DOCKER_CONTEXT ?? null });
      if (cmd === "docker" && args[0] === "context") {
        return JSON.stringify([{ Name: "prod-ssh", Endpoints: { docker: { Host: "ssh://ubuntu@prod.example.com" } } }]);
      }
      if (cmd === "docker" && args[0] === "info" && opts?.env?.DOCKER_HOST === `unix://${rootlessSock}`) {
        return "";
      }
      throw new Error("unreachable");
    },
  });
  assert.equal(fromRootless.available, true);
  assert.equal(fromRootless.cli, "docker");
  assert.equal(fromRootless.kind, "docker");
  assert.equal(fromRootless.socket, rootlessSock);
  assert.deepEqual(fromRootless.hostEnv, { DOCKER_HOST: `unix://${rootlessSock}` });
  assert.match(fromRootless.skippedRemoteContext, /ssh:\/\/ubuntu@prod\.example\.com/);
  // Must never have run `docker info` against the remote context without DOCKER_HOST override
  assert.equal(
    remoteCalls.some((c) => c.cmd === "docker" && c.args[0] === "info" && c.host === null),
    false
  );
  // DOCKER_CONTEXT must be stripped when probing with explicit DOCKER_HOST
  assert.equal(
    remoteCalls.find((c) => c.cmd === "docker" && c.args[0] === "info")?.ctx,
    null
  );

  // 2. Remote DOCKER_HOST=tcp://prod.internal:2376 + dead local docker sockets -> falls back to live Docker Desktop socket
  const desktopSock = "/home/dev/.docker/desktop/docker.sock";
  const fromDesktop = discoverContainerRuntime({
    env: { DOCKER_HOST: "tcp://prod.internal:2376" },
    home: "/home/dev",
    existsSyncImpl: (p) => p === "/var/run/docker.sock" || p === desktopSock,
    execFileSyncImpl: (cmd, args, opts) => {
      if (cmd === "docker" && args[0] === "info" && opts?.env?.DOCKER_HOST === `unix://${desktopSock}`) {
        return "";
      }
      throw new Error("daemon offline");
    },
  });
  assert.equal(fromDesktop.available, true);
  assert.equal(fromDesktop.socket, desktopSock);
  assert.deepEqual(fromDesktop.hostEnv, { DOCKER_HOST: `unix://${desktopSock}` });
  assert.equal(fromDesktop.skippedRemoteContext, "tcp://prod.internal:2376");

  // 3. Dead Docker + live Podman -> cleanly selects podman
  const fromPodman = discoverContainerRuntime({
    env: {},
    home: "/home/dev",
    existsSyncImpl: (p) => p === "/var/run/docker.sock",
    execFileSyncImpl: (cmd, args) => {
      if (cmd === "docker" && args[0] === "context") {
        return JSON.stringify([{ Name: "default", Endpoints: { docker: { Host: "unix:///var/run/docker.sock" } } }]);
      }
      if (cmd === "docker") throw new Error("Cannot connect to the Docker daemon");
      if (cmd === "podman" && args[0] === "info") return "";
      throw new Error("unexpected");
    },
  });
  assert.equal(fromPodman.available, true);
  assert.equal(fromPodman.cli, "podman");
  assert.equal(fromPodman.kind, "podman");
  assert.deepEqual(fromPodman.hostEnv, {});
  assert.equal(fromPodman.problem, null);

  // 4. Explicit EV_CONTAINER_CLI + EV_CONTAINER_SOCKET override
  const explicit = discoverContainerRuntime({
    env: { EV_CONTAINER_CLI: "docker", EV_CONTAINER_SOCKET: "/custom/docker.sock" },
    home: "/home/dev",
    existsSyncImpl: () => false,
    execFileSyncImpl: (cmd, args, opts) => {
      assert.equal(cmd, "docker");
      assert.deepEqual(args, ["info"]);
      assert.equal(opts.env.DOCKER_HOST, "unix:///custom/docker.sock");
      return "";
    },
  });
  assert.equal(explicit.available, true);
  assert.equal(explicit.socket, "/custom/docker.sock");
  assert.deepEqual(explicit.hostEnv, { DOCKER_HOST: "unix:///custom/docker.sock" });
});

test("openClawCommand includes --label kenwise.managed=true while preserving container security boundaries", () => {
  const { command, args } = openClawCommand({
    executable: "openclaw",
    args: ["agent"],
    sandbox: { image: "ev-openclaw", mountRoot: "/ev/workspaces/goal" },
    workspacePath: "/ev/workspaces/goal/tasks/t1",
    sessionDir: "/ev/sessions/t1",
    homeDir: "/ev/homes/t1",
    runId: "run-1234567890ab",
    taskId: "t1",
    cli: "docker",
  });
  assert.equal(command, "docker");
  const labels = args.flatMap((arg, idx) => (args[idx - 1] === "--label" ? [arg] : []));
  assert.ok(labels.includes("kenwise.managed=true"), "missing kenwise.managed=true label");
  assert.ok(labels.includes("ev.task=t1"), "missing ev.task label");
  assert.ok(args.includes("--cap-drop") && args.includes("ALL"));
  assert.ok(args.includes("--security-opt") && args.includes("no-new-privileges"));
  assert.ok(!args.includes("--privileged"));
  assert.ok(!args.some((arg) => arg.includes("docker.sock")));
  const envFlags = args.flatMap((arg, idx) => (args[idx - 1] === "-e" ? [arg.split("=")[0]] : []));
  assert.deepEqual(envFlags.sort(), ["HOME", "OPENCLAW_CONFIG_PATH"]);
});

test("background-service renderUserUnit resolves bundled runtime/node or Electron with ELECTRON_RUN_AS_NODE=1", () => {
  const unitWithBundledNode = renderUserUnit({
    engineEntry: "/opt/KenWise/apps/engine/server.mjs",
    dataDir: "/home/dev/.local/share/kenwise",
    projectRoot: "/opt/KenWise",
    port: 4317,
    env: {},
    existsSyncImpl: (p) => p === "/opt/KenWise/runtime/node",
    execPath: "/nvm/v18/bin/node",
    isElectronProcess: false,
    probe: (bin) => (bin === "/opt/KenWise/runtime/node" ? { ok: true, version: "22.19.0", hasSqlite: true } : { ok: false }),
  });
  assert.match(unitWithBundledNode, /^ExecStart=\/opt\/KenWise\/runtime\/node \/opt\/KenWise\/apps\/engine\/server\.mjs$/m);
  assert.doesNotMatch(unitWithBundledNode, /ELECTRON_RUN_AS_NODE/);

  const unitWithElectron = renderUserUnit({
    engineEntry: "/opt/KenWise/apps/engine/server.mjs",
    dataDir: "/home/dev/.local/share/kenwise",
    projectRoot: "/opt/KenWise",
    electronExecPath: "/opt/KenWise/electron/electron",
    port: 4317,
    env: {},
    existsSyncImpl: (p) => p === "/opt/KenWise/electron/electron",
    execPath: "/opt/KenWise/electron/electron",
    isElectronProcess: true,
    probe: (bin, extraEnv) =>
      bin === "/opt/KenWise/electron/electron" && extraEnv.ELECTRON_RUN_AS_NODE === "1"
        ? { ok: true, version: "22.16.0", hasSqlite: true }
        : { ok: false },
  });
  assert.match(unitWithElectron, /^Environment=ELECTRON_RUN_AS_NODE=1$/m);
  assert.match(unitWithElectron, /^ExecStart=\/opt\/KenWise\/electron\/electron \/opt\/KenWise\/apps\/engine\/server\.mjs$/m);
});

test("bin/kenwise resolve_node isolates KenWise from an incompatible Node 18 on PATH", () => {
  withTempDir((tmp) => {
    const fakeBin = join(tmp, "fake-path");
    mkdirSync(fakeBin, { recursive: true });
    // Stub a broken Node 18 earlier in PATH
    const fakeNode18 = join(fakeBin, "node");
    writeFileSync(fakeNode18, "#!/usr/bin/env bash\nexit 1\n", "utf8");
    chmodSync(fakeNode18, 0o755);

    // Run `bin/kenwise` resolve_node with KENWISE_NODE_BIN pointing to our real Node binary while PATH leads with fake Node 18
    const out = execFileSync(
      "bash",
      [
        "-c",
        `source <(sed '/^if \\[ \\$# -eq 0 \\]; then$/,$d' "$1"); resolve_node; printf '%s|%s' "$NODE_BIN" "$NODE_AS_ELECTRON"`,
        "_",
        join(root, "bin", "kenwise"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          KENWISE_NODE_BIN: process.execPath,
        },
      }
    );
    assert.equal(out, `${process.execPath}|0`);
  });
});

test("packaging scripts, desktop main/background-service, and bin/kenwise pass syntax checks", () => {
  execFileSync("bash", ["-n", join(root, "bin", "kenwise")], { stdio: "pipe" });
  for (const rel of [
    "scripts/build-packages.mjs",
    "apps/desktop/main.mjs",
    "apps/desktop/lib/background-service.mjs",
    "apps/engine/lib/runtime-resolver.mjs",
  ]) {
    execFileSync(process.execPath, ["--check", join(root, rel)], { stdio: "pipe" });
  }
});
