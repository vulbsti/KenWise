import test from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../lib/store.mjs";
import { NodeManager } from "../lib/node-manager.mjs";
import { createNodeClient, parseNodeIdFromToken } from "../node-client.mjs";

test("NoRunningOnOfflineNode and TaskAtMostOnce across disconnect, TTL expiry, and reconnect", () => {
  const store = openStore();
  let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  const nodes = new NodeManager({ store, defaultHeartbeatTtlMs: 10_000, clock: () => nowMs });

  const { node: laptop, token } = nodes.pair({ nodeId: "laptop-1", name: "MacBook Pro", mode: "personal_sandbox" });
  const { node: cloud, token: cloudToken } = nodes.pair({ nodeId: "cloud-1", name: "Cloud VM", mode: "dedicated" });
  assert.equal(laptop.online, false);
  assert.equal(parseNodeIdFromToken(token), "laptop-1");

  // Token auth is strictly scoped per node and plaintext token is never persisted.
  assert.equal(nodes.verifyNodeToken("laptop-1", token), true);
  assert.equal(nodes.verifyNodeToken("cloud-1", token), false);
  assert.equal(nodes.verifyNodeToken("laptop-1", cloudToken), false);
  const rawRow = store.db.prepare("SELECT token_hash FROM nodes WHERE node_id = ?").get("laptop-1");
  assert.notEqual(rawRow.token_hash, token);

  // Dispatching while offline queues the task (never running on an offline node).
  const t1 = nodes.dispatchTask({ nodeId: "laptop-1", agentId: "files", title: "Index local notes" });
  assert.equal(t1.status, "queued");
  assert.equal(t1.execCount, 0);

  // Heartbeat brings node online and starts queued tasks.
  const beat1 = nodes.heartbeat("laptop-1", { hostname: "macbook", platform: "darwin" });
  assert.equal(beat1.node.online, true);
  assert.equal(beat1.dispatchedTasks.length, 1);
  assert.equal(nodes.getTask(t1.taskId).status, "running");

  // Explicit offline immediately pauses running tasks to paused_offline.
  const off = nodes.markOffline("laptop-1", { reason: "lid_closed" });
  assert.equal(off.node.online, false);
  assert.equal(off.pausedTasks.length, 1);
  assert.equal(nodes.getTask(t1.taskId).status, "paused_offline");
  assert.throws(() => nodes.completeTask("laptop-1", t1.taskId, { summary: "late" }), { code: "NODE_OFFLINE" });

  // Reconnect resumes paused_offline cleanly without incrementing execCount.
  nowMs += 2_000;
  const beat2 = nodes.heartbeat("laptop-1");
  assert.equal(beat2.node.online, true);
  assert.equal(beat2.resumedTasks.length, 1);
  assert.equal(nodes.getTask(t1.taskId).status, "running");
  assert.equal(nodes.getTask(t1.taskId).execCount, 0);

  // Missed heartbeat TTL automatically transitions node offline and pauses running tasks.
  nowMs += 15_000;
  assert.equal(nodes.getNode("laptop-1").online, false);
  assert.equal(nodes.getTask(t1.taskId).status, "paused_offline");
  assert.equal(cloud.online, false);

  // Bring node back online, complete once, and verify duplicate completion is idempotent (execCount <= 1).
  nodes.heartbeat("laptop-1");
  assert.equal(nodes.getTask(t1.taskId).status, "running");
  const done1 = nodes.completeTask("laptop-1", t1.taskId, { summary: "Indexed 42 notes" });
  assert.equal(done1.replayed, false);
  assert.equal(done1.task.status, "completed");
  assert.equal(done1.task.execCount, 1);

  const done2 = nodes.completeTask("laptop-1", t1.taskId, { summary: "Duplicate report" });
  assert.equal(done2.replayed, true);
  assert.equal(done2.task.execCount, 1);
  assert.equal(done2.task.result.summary, "Indexed 42 notes");

  store.close();
});

test("node-client sends outbound heartbeats with scoped token and clean offline on stop", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? "GET", auth: options.headers?.Authorization });
    if (url.endsWith("/tasks?status=running")) {
      return { ok: true, status: 200, json: async () => ({ tasks: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const client = createNodeClient({
    engineUrl: "https://engine.example.ts.net",
    token: "kwn_laptop-9.secret123",
    mode: "personal_sandbox",
    heartbeatMs: 60_000,
    fetchImpl,
    log: () => {},
    logError: () => {},
  });

  await client.start();
  await client.stop("sigterm");

  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "https://engine.example.ts.net/api/v1/nodes/laptop-9/heartbeat");
  assert.equal(calls[0].auth, "Bearer kwn_laptop-9.secret123");
  assert.equal(calls[1].url, "https://engine.example.ts.net/api/v1/nodes/laptop-9/tasks?status=running");
  assert.equal(calls[2].url, "https://engine.example.ts.net/api/v1/nodes/laptop-9/offline");
});
