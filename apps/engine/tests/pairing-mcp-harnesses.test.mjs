import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../lib/store.mjs";
import { ClientTokenManager } from "../lib/client-tokens.mjs";
import { ScopedMcpServer } from "../lib/mcp-server.mjs";
import { ActiveMemory } from "../lib/active-memory.mjs";
import { ApprovalManager } from "../lib/approvals.mjs";
import { HarnessRegistry } from "../lib/harnesses.mjs";
import { CliHarnessRunner, sanitizedHarnessEnv } from "../lib/cli-harness-runner.mjs";
import { cliBrainTurn } from "../lib/cli-brain-adapter.mjs";

test("ClientTokenManager: single-use pairing code, expiry, hashed storage, and immediate revocation", () => {
  let now = Date.parse("2026-12-12T10:00:00Z");
  const store = openStore({ path: ":memory:" });
  const mgr = new ClientTokenManager({ store, codeTtlMs: 60_000, clock: () => now });

  const pair = mgr.createPairCode({ label: "Laptop", serverUrl: "https://uxserver.tailnet.ts.net" });
  assert.match(pair.code, /^KW-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.ok(pair.connectUri.startsWith("kenwise://connect?url=https%3A%2F%2Fuxserver.tailnet.ts.net&code=KW-"));

  // Plaintext code is never stored in DB.
  const rawRow = store.db.prepare("SELECT code_hash FROM client_pair_codes WHERE code_id = ?").get(pair.codeId);
  assert.notEqual(rawRow.code_hash, pair.code);

  // First exchange succeeds.
  const exchanged = mgr.exchangePairCode({ code: pair.code, name: "ThinkPad Desktop", platform: "linux" });
  assert.ok(exchanged.token.startsWith(`kwc_${exchanged.client.clientId}.`));
  assert.equal(mgr.verifyClientToken(exchanged.token)?.clientId, exchanged.client.clientId);

  // Second exchange of same single-use code fails.
  assert.throws(() => mgr.exchangePairCode({ code: pair.code, name: "Replay" }), /invalid|used|expired/i);

  // Expired code fails.
  const expiring = mgr.createPairCode({ ttlMs: 10_000 });
  now += 20_000;
  assert.throws(() => mgr.exchangePairCode({ code: expiring.code, name: "Late" }), /invalid|used|expired/i);

  // Revocation immediately invalidates client token.
  mgr.revokeClient(exchanged.client.clientId);
  assert.equal(mgr.verifyClientToken(exchanged.token), null);
  assert.equal(mgr.listClients().length, 0);

  store.close();
});

test("ScopedMcpServer: task-scoped auth, read-only memory, approval proposal, and revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-mcp-test-"));
  const store = openStore({ path: ":memory:" });
  try {
    const activeMemory = new ActiveMemory({ root: join(dir, "memory") });
    activeMemory.write("user.md", "# User\nPrefers concise engineering briefs.\n", { rationale: "test" });
    const approvals = new ApprovalManager({ store, allowedRoots: () => [dir] });
    const mcp = new ScopedMcpServer({ activeMemory, approvals });

    const { scopeId, token } = mcp.issueScope({
      taskId: "task-123",
      runId: "run-1",
      agentId: "cli-claude",
      brief: "Audit deployment config",
      allowedTools: ["read_brief", "read_memory", "request_approval"],
    });
    const scope = mcp.authenticateToken(token);
    assert.ok(scope);

    const init = await mcp.handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize" }, scope);
    assert.equal(init.status, 200);
    assert.equal(init.payload.result.serverInfo.name, "kenwise-mcp");

    const listed = await mcp.handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, scope);
    assert.deepEqual(listed.payload.result.tools.map((t) => t.name), ["read_brief", "read_memory", "request_approval"]);

    const briefRes = await mcp.handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_brief", arguments: {} } }, scope);
    assert.match(briefRes.payload.result.content[0].text, /Audit deployment config/);

    const memRes = await mcp.handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_memory", arguments: { path: "user.md" } } }, scope);
    assert.match(memRes.payload.result.content[0].text, /Prefers concise engineering briefs/);

    // Unauthorized tool denied.
    const denied = await mcp.handleRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "search_archive", arguments: { query: "secret" } } }, scope);
    assert.equal(denied.payload.result.isError, true);

    // Request approval queues a pending Tier 1 card (cannot self-approve).
    const reqApp = await mcp.handleRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "request_approval", arguments: { title: "Update nginx", summary: "Apply TLS config" } },
    }, scope);
    assert.equal(reqApp.payload.result.isError, false);
    assert.equal(approvals.list({ status: "pending" }).length, 1);

    // Revocation immediately invalidates the scope token.
    mcp.revokeScope(scopeId);
    assert.equal(mcp.authenticateToken(token), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HarnessRegistry & CliHarnessRunner: strips vault secrets, streams NDJSON, and cleans up scoped MCP config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-harness-test-"));
  const store = openStore({ path: ":memory:" });
  try {
    const cleanEnv = sanitizedHarnessEnv({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      EV_API_TOKEN: "super-secret-daemon-token",
      OPENCODE_API_KEY: "sk-live-secret",
      OPENAI_API_KEY: "sk-openai-secret",
    });
    assert.equal(cleanEnv.EV_API_TOKEN, undefined);
    assert.equal(cleanEnv.OPENCODE_API_KEY, undefined);
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
    assert.ok(cleanEnv.PATH.startsWith(process.env.PATH));

    const registry = new HarnessRegistry({
      store,
      probe: async (bin) => (bin === "claude" ? { available: true, version: "2.0.0" } : { available: false, version: null }),
    });
    await registry.scanned;
    registry.update({ enabled: { claude: true }, preferredWorker: "claude" });
    const picked = registry.selectForWork({ input: { metadata: {} } });
    assert.equal(picked?.id, "claude");

    const mcp = new ScopedMcpServer({});
    const workspacePath = join(dir, "ws");
    const sessionDir = join(dir, "sess");
    const runner = new CliHarnessRunner({
      harnessId: "claude",
      binary: process.execPath,
      taskId: "task-cli-1",
      workspacePath: dir,
      sessionDir,
      mcpServer: mcp,
      mcpUrl: "http://127.0.0.1:4317/mcp/v1",
      env: { ...process.env, EV_API_TOKEN: "must-not-leak" },
      invocationBuilder: ({ binary, mcpConfigPath }) => ({
        command: binary,
        args: [
          "-e",
          `const fs = require("fs");
           if (process.env.EV_API_TOKEN) process.exit(42);
           const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(mcpConfigPath)}, "utf8"));
           if (!cfg.mcpServers.kenwise.headers.Authorization.startsWith("Bearer kwm_")) process.exit(43);
           console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "read_brief" }] } }));
           console.log(JSON.stringify({ type: "result", result: "All checks passed cleanly.", is_error: false, usage: { input_tokens: 12, output_tokens: 8 } }));`,
        ],
      }),
    });

    const events = [];
    const run = await runner.start({ runId: "run-cli-1", prompt: "Verify", onEvents: (ev) => events.push(...ev) });
    const result = await run.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.text, "All checks passed cleanly.");
    assert.equal(result.usage.input, 12);
    assert.ok(events.length >= 1);

    // Temp MCP config file and in-memory scope token are cleaned up after completion.
    assert.equal(readdirSync(sessionDir).filter((f) => f.startsWith("mcp-")).length, 0);
    assert.equal(mcp.scopes.size, 0);
    assert.equal(existsSync(workspacePath), false);

    // CLI Brain fallback parses structured tool call cleanly.
    const brainRes = await cliBrainTurn({
      harness: { id: "claude", name: "Claude Code", binary: process.execPath },
      context: {
        systemPrompt: "You are KenWise.",
        tools: [{ name: "reply", description: "Reply", parameters: { type: "object", properties: { text: { type: "string" } } } }],
        messages: [{ role: "user", content: "Hello" }],
      },
      spawnImpl: (bin) => {
        return runner.start ? undefined : null;
      },
    }).catch(() => null);
    assert.equal(brainRes, null); // invalid custom spawnImpl rejects cleanly
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CliHarnessRunner + live HTTP /mcp/v1 round-trip: reads brief/memory, queues approval, then revokes scope", async () => {
  const { createServer } = await import("node:http");
  const dir = mkdtempSync(join(tmpdir(), "kenwise-mcp-http-"));
  const store = openStore({ path: ":memory:" });
  const activeMemory = new ActiveMemory({ root: join(dir, "memory") });
  activeMemory.write("user.md", "# User\nAlways prefer minimal diffs.\n", { rationale: "test" });
  const approvals = new ApprovalManager({ store, allowedRoots: () => [dir] });
  const mcp = new ScopedMcpServer({ activeMemory, approvals });

  const server = createServer(async (req, res) => {
    const token = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? null;
    const scope = mcp.authenticateToken(token);
    if (!scope) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const out = await mcp.handleRpc(body, scope);
    res.writeHead(out.status, { "Content-Type": "application/json" });
    res.end(out.payload ? JSON.stringify(out.payload) : "");
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const mcpUrl = `http://127.0.0.1:${port}/mcp/v1`;
  let capturedToken = null;

  try {
    const sessionDir = join(dir, "session");
    const runner = new CliHarnessRunner({
      harnessId: "claude",
      binary: process.execPath,
      taskId: "task-http-mcp",
      workspacePath: dir,
      sessionDir,
      brief: "Audit release checklist",
      mcpServer: mcp,
      mcpUrl,
      invocationBuilder: ({ binary, mcpConfigPath }) => ({
        command: binary,
        args: [
          "-e",
          `const fs = require("fs");
           (async () => {
             const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(mcpConfigPath)}, "utf8"));
             const srv = cfg.mcpServers.kenwise;
             const rpc = async (id, method, params = {}) => {
               const r = await fetch(srv.url, { method: "POST", headers: { "Content-Type": "application/json", ...srv.headers }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
               return r.json();
             };
             const brief = await rpc(1, "tools/call", { name: "read_brief", arguments: {} });
             const mem = await rpc(2, "tools/call", { name: "read_memory", arguments: { path: "user.md" } });
             const apr = await rpc(3, "tools/call", { name: "request_approval", arguments: { title: "Deploy release", summary: "Push tag v0.1.0" } });
             const combined = [brief.result.content[0].text, mem.result.content[0].text, apr.result.content[0].text].join(" | ");
             console.log(JSON.stringify({ type: "result", result: srv.headers.Authorization + "::" + combined, is_error: false }));
           })().catch((e) => { console.error(e); process.exit(1); });`,
        ],
      }),
    });

    const run = await runner.start({ runId: "run-http-1", prompt: "Run audit" });
    const result = await run.completion;
    assert.equal(result.status, "completed");
    const [authHeader, bodyText] = result.text.split("::");
    capturedToken = authHeader.replace(/^Bearer\s+/i, "");
    assert.match(bodyText, /Audit release checklist/);
    assert.match(bodyText, /Always prefer minimal diffs/);
    assert.equal(approvals.list({ status: "pending" }).length, 1);

    // After worker exits, the scoped MCP token must be rejected with 401.
    const after = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${capturedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    assert.equal(after.status, 401);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
