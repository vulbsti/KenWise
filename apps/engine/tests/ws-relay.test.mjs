import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { acceptWebSocket, connectWebSocket, encodeFrame, WS_OPCODE } from "../lib/ws-codec.mjs";
import { environmentDiscoveryPayload, KenWiseWsHub, WebSocketTicketStore } from "../lib/ws-hub.mjs";
import { E2eChannel, EngineRelayClient, RemoteRelayClient } from "../lib/relay-tunnel.mjs";
import { createRelayServer } from "../relay-server.mjs";
import { createNodeClient } from "../node-client.mjs";
import { openStore } from "../lib/store.mjs";
import { NodeManager } from "../lib/node-manager.mjs";

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const { port } = server.address();
      resolve({ port, url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function waitForEvent(emitter, eventName, predicate = () => true, timeoutMs = 4_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(eventName, onEvent);
      reject(new Error(`Timed out waiting for "${eventName}"`));
    }, timeoutMs);
    timer.unref?.();
    const onEvent = (...args) => {
      if (predicate(...args)) {
        clearTimeout(timer);
        emitter.off(eventName, onEvent);
        resolve(args[0]);
      }
    };
    emitter.on(eventName, onEvent);
  });
}

test("RFC 6455 ws-codec: small/medium/large/fragmented round-trip, ping/pong, close, and oversize rejection", async () => {
  const MAX_PAYLOAD = 96 * 1024; // 96 KiB
  const server = createServer();
  const serverConns = [];

  server.on("upgrade", (req, socket, head) => {
    const conn = acceptWebSocket(req, socket, head, { maxPayloadBytes: MAX_PAYLOAD, pingIntervalMs: 0 });
    serverConns.push(conn);
    conn.on("message", (msg, meta) => {
      if (meta.isBinary) conn.sendBinary(msg);
      else conn.sendText(msg);
    });
  });

  const { wsUrl } = await listenServer(server);
  try {
    const client = await connectWebSocket(`${wsUrl}/echo`, { maxPayloadBytes: MAX_PAYLOAD, pingIntervalMs: 0 });

    // Small (<126 B), medium (>125 B -> 16-bit length), large (>64 KiB -> 64-bit length)
    const payloads = [
      "hello-ws",
      "m".repeat(512),
      "L".repeat(70_000),
    ];

    for (const payload of payloads) {
      const replyPromise = waitForEvent(client, "message");
      client.sendText(payload);
      const received = await replyPromise;
      assert.equal(received, payload);
    }

    // Fragmented text frame (2 fragments + interleaved ping)
    const fragReply = waitForEvent(client, "message");
    const pongPromise = waitForEvent(client, "pong");
    client.socket.write(encodeFrame(WS_OPCODE.TEXT, Buffer.from("frag-part-1-", "utf8"), { mask: true, fin: false }));
    client.ping("keepalive");
    client.socket.write(encodeFrame(WS_OPCODE.CONTINUATION, Buffer.from("frag-part-2", "utf8"), { mask: true, fin: true }));
    const pongBuf = await pongPromise;
    assert.equal(pongBuf.toString("utf8"), "keepalive");
    const assembled = await fragReply;
    assert.equal(assembled, "frag-part-1-frag-part-2");

    // Clean close with status code
    const serverClosed = waitForEvent(serverConns[0], "close");
    client.close(1000, "bye");
    const closeInfo = await serverClosed;
    assert.equal(closeInfo.code, 1000);
    assert.equal(closeInfo.reason, "bye");

    // Oversize frame (> MAX_PAYLOAD) is rejected by server with 1009 (Message Too Big)
    const client2 = await connectWebSocket(`${wsUrl}/echo`, { maxPayloadBytes: 256 * 1024, pingIntervalMs: 0 });
    const client2Closed = waitForEvent(client2, "close");
    client2.sendText("X".repeat(MAX_PAYLOAD + 1024));
    const oversizeClose = await client2Closed;
    assert.equal(oversizeClose.code, 1009);
  } finally {
    for (const c of serverConns) c.terminate();
    await closeServer(server);
  }
});

test("WebSocketTicketStore: single-use atomic consumption, tamper rejection, expiry, and discovery payload", () => {
  let now = Date.parse("2026-12-15T12:00:00Z");
  const store = new WebSocketTicketStore({ ttlMs: 30_000, clock: () => now });

  const issued = store.issue({ subject: "client-1", kind: "client", conversationId: "default", scopes: ["chat"] });
  assert.match(issued.ticket, /^kwt_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  // Tampered secret fails without consuming the real ticket
  const tampered = `${issued.ticket.slice(0, -1)}${issued.ticket.endsWith("A") ? "B" : "A"}`;
  assert.equal(store.consume(tampered), null);

  // Valid ticket consumes once, then replay is rejected
  const first = store.consume(issued.ticket);
  assert.ok(first);
  assert.equal(first.subject, "client-1");
  assert.equal(first.kind, "client");
  assert.equal(first.conversationId, "default");
  assert.equal(store.consume(issued.ticket), null);

  // Expired ticket is rejected
  const expiring = store.issue({ subject: "node-1", kind: "node", nodeId: "laptop-1", ttlMs: 5_000 });
  now += 5_001;
  assert.equal(store.consume(expiring.ticket), null);

  const discovery = environmentDiscoveryPayload({
    environmentId: "env-prod-1",
    name: "Cloud Engine",
    place: "cloud",
    version: "1.2.3",
    relayUrl: "wss://relay.kenwise.dev",
  });
  assert.equal(discovery.environmentId, "env-prod-1");
  assert.equal(discovery.transports.ws, "/ws/v1");
  assert.equal(discovery.transports.nodeWs, "/ws/node/v1");
  assert.ok(discovery.capabilities.includes("e2e_relay"));
});

test("/ws/v1 full flow: ticket auth, hello + snapshot, live broadcasts, lossless afterSeq catch-up, and typed RPC", async () => {
  const tickets = new WebSocketTicketStore();
  const persistedReplay = [];
  const hub = new KenWiseWsHub({
    environmentId: "env-test-1",
    tickets,
    pingIntervalMs: 0,
    getSnapshot: async (conversationId) => ({
      data: { conversationId, messages: [{ id: "m1", text: "Initial snapshot" }], thinking: false },
    }),
    replaySince: async (afterSeq, conversationId) =>
      persistedReplay.filter((e) => e.seq > afterSeq && e.conversationId === conversationId),
    rpcHandlers: {
      "chat.echo": async (params, ctx) => ({ echoed: params.text, subject: ctx.auth.subject }),
      "chat.fail": async () => {
        throw Object.assign(new Error("Synthetic failure"), { code: "E_BOOM" });
      },
    },
  });

  const server = createServer();
  hub.attach(server);
  const { wsUrl } = await listenServer(server);

  try {
    // Rejects unauthenticated connect
    await assert.rejects(() => connectWebSocket(`${wsUrl}/ws/v1`), (err) => err.statusCode === 401);

    // Connect with single-use ticket
    const t1 = tickets.issue({ subject: "desktop-1", kind: "client", conversationId: "conv-a" });
    const c1 = await connectWebSocket(`${wsUrl}/ws/v1?ticket=${encodeURIComponent(t1.ticket)}&conversationId=conv-a`, {
      pingIntervalMs: 0,
    });
    const received1 = [];
    c1.on("json", (m) => received1.push(m));

    await waitForEvent(c1, "json", (m) => m.type === "snapshot");
    assert.equal(received1[0].type, "hello");
    assert.equal(received1[0].environmentId, "env-test-1");
    assert.equal(received1[1].type, "snapshot");
    assert.equal(received1[1].data.messages[0].text, "Initial snapshot");

    // Reusing the same ticket is rejected (401)
    await assert.rejects(
      () => connectWebSocket(`${wsUrl}/ws/v1?ticket=${encodeURIComponent(t1.ticket)}`),
      (err) => err.statusCode === 401
    );

    // Live delta + tool_status + action_card broadcast
    const gotCard = waitForEvent(c1, "json", (m) => m.type === "action_card");
    const ev1 = hub.broadcastDelta({ conversationId: "conv-a", delta: "Hel" });
    const ev2 = hub.broadcastToolStatus({ conversationId: "conv-a", tool: "search", state: "running" });
    const ev3 = hub.broadcastActionCard({ cardId: "card-1", title: "Review" }, { conversationId: "conv-a" });
    // Event for another conversation should NOT be delivered to conv-a client
    hub.broadcastDelta({ conversationId: "conv-other", delta: "ignore me" });
    await gotCard;

    assert.equal(ev1.seq, 1);
    assert.equal(ev2.seq, 2);
    assert.equal(ev3.seq, 3);
    const liveTypes = received1.slice(2).map((m) => m.type);
    assert.deepEqual(liveTypes, ["assistant_delta", "tool_status", "action_card"]);

    // Typed RPC success, handler error, and unknown method
    const rpcOkPromise = waitForEvent(c1, "json", (m) => m.type === "rpc_result" && m.id === "r1");
    c1.sendJson({ type: "rpc", id: "r1", method: "chat.echo", params: { text: "ping!" } });
    const rpcOk = await rpcOkPromise;
    assert.equal(rpcOk.ok, true);
    assert.deepEqual(rpcOk.result, { echoed: "ping!", subject: "desktop-1" });

    const rpcErrPromise = waitForEvent(c1, "json", (m) => m.type === "rpc_result" && m.id === "r2");
    c1.sendJson({ type: "rpc", id: "r2", method: "chat.fail", params: {} });
    const rpcErr = await rpcErrPromise;
    assert.equal(rpcErr.ok, false);
    assert.equal(rpcErr.error.code, "E_BOOM");

    const rpcMissingPromise = waitForEvent(c1, "json", (m) => m.type === "rpc_result" && m.id === "r3");
    c1.sendJson({ type: "rpc", id: "r3", method: "no.such.method", params: {} });
    const rpcMissing = await rpcMissingPromise;
    assert.equal(rpcMissing.ok, false);
    assert.equal(rpcMissing.error.code, "METHOD_NOT_FOUND");

    // Disconnect at lastSeq = ev3.seq (3)
    const c1Closed = waitForEvent(c1, "close");
    c1.close(1000, "reconnect test");
    await c1Closed;

    // Emit missed events while disconnected (ring buffer + persisted replaySince)
    persistedReplay.push({
      seq: 4,
      type: "change",
      conversationId: "conv-a",
      at: new Date().toISOString(),
      data: { persistedCatchup: true },
    });
    const missed1 = hub.broadcastDelta({ conversationId: "conv-a", delta: "lo " });
    const missed2 = hub.broadcastDelta({ conversationId: "conv-a", delta: "world!" });
    assert.equal(missed1.seq, 5);
    assert.equal(missed2.seq, 6);

    // Reconnect with afterSeq=3 -> lossless catch-up in exact order before snapshot
    const t2 = tickets.issue({ subject: "desktop-1", kind: "client", conversationId: "conv-a" });
    const c2 = await connectWebSocket(
      `${wsUrl}/ws/v1?ticket=${encodeURIComponent(t2.ticket)}&conversationId=conv-a&afterSeq=${ev3.seq}`,
      { pingIntervalMs: 0 }
    );
    const received2 = [];
    c2.on("json", (m) => received2.push(m));
    await waitForEvent(c2, "json", (m) => m.type === "snapshot");

    assert.equal(received2[0].type, "hello");
    assert.equal(received2[0].latestSeq, 6);
    const replayedTypes = received2.slice(1, -1).map((m) => [m.seq, m.type]);
    assert.deepEqual(replayedTypes, [
      [4, "change"],
      [5, "assistant_delta"],
      [6, "assistant_delta"],
    ]);
    assert.equal(received2.at(-1).type, "snapshot");
    c2.close(1000, "done");
  } finally {
    hub.closeAll();
    await closeServer(server);
  }
});

test("/ws/node/v1 full flow: node connect, instant task_dispatch push, completion, and abrupt disconnect pauses running tasks", async () => {
  const store = openStore({ path: ":memory:" });
  const nodeManager = new NodeManager({ store, defaultHeartbeatTtlMs: 30_000 });
  const { node, token } = nodeManager.pair({ nodeId: "laptop-ws", name: "Laptop WS", mode: "personal_sandbox" });

  const hub = new KenWiseWsHub({
    environmentId: "env-node-test",
    nodeManager,
    pingIntervalMs: 0,
  });

  const server = createServer();
  hub.attach(server);
  const { url } = await listenServer(server);

  try {
    const handledTasks = [];
    let stallSecondTask = null;

    const client = createNodeClient({
      engineUrl: url,
      token,
      nodeId: node.nodeId,
      mode: "personal_sandbox",
      heartbeatMs: 60_000,
      useWs: true,
      useSse: false,
      log: () => {},
      logError: () => {},
      onTask: async (task, { complete }) => {
        handledTasks.push(task.taskId);
        if (task.payload?.hold) {
          await new Promise((resolve) => { stallSecondTask = resolve; });
          return;
        }
        await complete({
          status: "completed",
          summary: `Ran ${task.title}`,
          output: { echoed: task.payload?.msg ?? "ok" },
        });
      },
    });

    const started = await client.start();
    assert.equal(started.transport, "ws");
    assert.equal(client.isWsConnected(), true);
    assert.equal(hub.isNodeConnected(node.nodeId), true);
    assert.equal(nodeManager.getNode(node.nodeId).online, true);

    // Dispatch task and push instantly over WS (0ms polling!)
    const t0 = Date.now();
    const task1 = nodeManager.dispatchTask({
      nodeId: node.nodeId,
      title: "Instant WS task",
      payload: { msg: "fast-push" },
    });
    assert.equal(hub.pushTaskToNode(node.nodeId, task1), true);

    // Wait for completion via store change
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for task1 completion")), 3_000);
      const stop = store.onChange(() => {
        const fresh = nodeManager.getTask(task1.taskId);
        if (fresh?.status === "completed") {
          clearTimeout(timer);
          stop();
          resolve();
        }
      });
      if (nodeManager.getTask(task1.taskId)?.status === "completed") {
        clearTimeout(timer);
        stop();
        resolve();
      }
    });

    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 2_000, `Expected instant WS push completion, took ${elapsedMs}ms`);
    const completed = nodeManager.getTask(task1.taskId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.execCount, 1);
    assert.equal(completed.result.output.echoed, "fast-push");

    // Dispatch a second long-running task, then abruptly disconnect the node -> paused_offline!
    const task2 = nodeManager.dispatchTask({
      nodeId: node.nodeId,
      title: "Long task during disconnect",
      payload: { hold: true },
    });
    assert.equal(task2.status, "running");
    hub.pushTaskToNode(node.nodeId, task2);

    // Wait until node received task2
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (handledTasks.includes(task2.taskId)) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    await client.stop("lid_closed");
    stallSecondTask?.();

    // Wait briefly for server socket close to trigger markOffline
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for paused_offline")), 3_000);
      const poll = setInterval(() => {
        const n = nodeManager.getNode(node.nodeId);
        const t = nodeManager.getTask(task2.taskId);
        if (!n.online && t.status === "paused_offline") {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 10);
    });

    assert.equal(nodeManager.getNode(node.nodeId).online, false);
    assert.equal(nodeManager.getTask(task2.taskId).status, "paused_offline");
  } finally {
    hub.closeAll();
    await closeServer(server);
    store.close();
  }
});

test("E2E Encrypted Relay Tunnel: X25519 + HKDF + AES-256-GCM guarantees relay NEVER sees plaintext", async () => {
  // 1. Standalone E2eChannel security invariants: replay, reorder, tamper, reflection rejected
  const cChan = new E2eChannel({ role: "client", environmentId: "env-sec" });
  const eChan = new E2eChannel({ role: "engine", environmentId: "env-sec" });
  cChan.completeHandshake({ sessionId: "sess-1", peerPublicKey: eChan.publicKeyBase64 });
  eChan.completeHandshake({ sessionId: "sess-1", peerPublicKey: cChan.publicKeyBase64 });

  const f1 = cChan.encrypt({ secret: "alpha" });
  const f2 = cChan.encrypt({ secret: "beta" });
  // Reflection back to sender fails direction check
  assert.throws(() => cChan.decrypt(f1), /direction mismatch/i);
  // Out-of-order: decrypt f2 first, then f1 must be rejected as replay/out-of-order
  assert.deepEqual(eChan.decryptJson(f2), { secret: "beta" });
  assert.throws(() => eChan.decrypt(f1), /replay|out-of-order/i);
  // Replay f2 fails
  assert.throws(() => eChan.decrypt(f2), /replay|out-of-order/i);
  // Tampered ciphertext fails GCM auth
  const f3 = cChan.encrypt({ secret: "gamma" });
  const tampered = { ...f3, ciphertext: `${f3.ciphertext.slice(0, -2)}AA` };
  assert.throws(() => eChan.decrypt(tampered));

  // 2. Full Relay Server + EngineRelayClient + RemoteRelayClient E2E test
  const observedRelayFrames = [];
  const relay = createRelayServer({
    port: 0,
    host: "127.0.0.1",
    authToken: "relay-secret-token",
    pingIntervalMs: 0,
    onFrame: (info) => observedRelayFrames.push(info),
  });
  const relayAddr = await relay.start();

  const SENSITIVE_PROMPT = "TOP_SECRET_USER_PROMPT_99812_DO_NOT_LEAK";
  const SENSITIVE_REPLY = "PRIVATE_ENGINE_MEMORY_ANSWER_77441_CONFIDENTIAL";
  const SENSITIVE_HTTP = "SENSITIVE_HTTP_BODY_TOKEN_55123";

  const engineRelay = new EngineRelayClient({
    relayUrl: relayAddr.wsUrl,
    environmentId: "home-mac-env",
    relayToken: "relay-secret-token",
    pingIntervalMs: 0,
    onClientMessage: async (msg, { send }) => {
      if (msg.type === "prompt") {
        send({ type: "reply", echoPromptLen: msg.text.length, answer: SENSITIVE_REPLY });
      }
    },
    onHttpProxy: async (req) => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: req.path, secretData: SENSITIVE_HTTP }),
    }),
  });

  try {
    await engineRelay.start();

    // Check /health reports 1 active tunnel
    const healthRes = await fetch(`${relayAddr.url}/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.tunnels, 1);

    const remoteClient = new RemoteRelayClient({
      relayUrl: relayAddr.wsUrl,
      environmentId: "home-mac-env",
      pingIntervalMs: 0,
    });
    const session = await remoteClient.connect();
    assert.ok(session.sessionId);

    // Exchange encrypted application message
    const replyPromise = waitForEvent(remoteClient, "message", (m) => m.type === "reply");
    remoteClient.send({ type: "prompt", text: SENSITIVE_PROMPT });
    const reply = await replyPromise;
    assert.equal(reply.answer, SENSITIVE_REPLY);
    assert.equal(reply.echoPromptLen, SENSITIVE_PROMPT.length);

    // Exchange encrypted HTTP proxy request through the E2E channel
    const httpReply = await remoteClient.requestHttp({
      method: "GET",
      path: "/api/v1/private-check",
    });
    assert.equal(httpReply.status, 200);
    assert.deepEqual(JSON.parse(httpReply.body), {
      path: "/api/v1/private-check",
      secretData: SENSITIVE_HTTP,
    });

    // Assert EVERY SINGLE FRAME observed by the relay contained ZERO plaintext!
    assert.ok(observedRelayFrames.length >= 4, "Expected relay to observe encrypted frames");
    const cipherFrames = observedRelayFrames.filter((f) => f.parsed?.type === "cipher");
    assert.ok(cipherFrames.length >= 4, "Expected bidirectional cipher frames through relay");
    for (const frame of observedRelayFrames) {
      const raw = String(frame.rawText ?? "");
      assert.equal(raw.includes(SENSITIVE_PROMPT), false, "Relay saw plaintext prompt!");
      assert.equal(raw.includes(SENSITIVE_REPLY), false, "Relay saw plaintext engine reply!");
      assert.equal(raw.includes(SENSITIVE_HTTP), false, "Relay saw plaintext HTTP body!");
      assert.equal(raw.includes("private-check"), false, "Relay saw plaintext HTTP path!");
    }

    remoteClient.close();
  } finally {
    await engineRelay.stop();
    await relay.stop();
  }
});
