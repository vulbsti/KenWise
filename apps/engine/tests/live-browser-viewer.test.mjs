import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentRegistry } from "../lib/agent-registry.mjs";
import { AssistantSupervisor } from "../lib/assistant-supervisor.mjs";
import { AssistantWorkerService } from "../lib/assistant-worker-service.mjs";
import { LiveBrowserViewer, validateNavigationUrl } from "../lib/live-browser-viewer.mjs";
import { openClawCommand, openClawTaskConfig } from "../lib/openclaw-worker-adapter.mjs";
import { openStore } from "../lib/store.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerFrame(opcode, payloadBuf) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len <= 65535) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function createMockCdpServer({ supportScreencast = true } = {}) {
  const received = [];
  const sockets = new Set();
  let closedSocketCount = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      const port = server.address().port;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        {
          id: "page-1",
          type: "page",
          title: "KenWise Mock Page",
          url: "https://example.com/start",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
        },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(String(key) + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    sockets.add(socket);
    let buf = Buffer.alloc(0);

    const sendJson = (obj) => {
      if (!socket.destroyed) {
        socket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
      }
    };

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < offset + 2) return;
          len = buf.readUInt16BE(offset);
          offset += 2;
        } else if (len === 127) {
          if (buf.length < offset + 8) return;
          len = Number(buf.readBigUInt64BE(offset));
          offset += 8;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;

        let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
          payload = unmasked;
        }
        buf = buf.subarray(offset + maskLen + len);

        if (opcode === 0x8) {
          socket.destroy();
          return;
        }
        if (opcode !== 0x1) continue;

        const msg = JSON.parse(payload.toString("utf8"));
        received.push(msg);

        if (msg.method === "Page.startScreencast") {
          if (!supportScreencast) {
            sendJson({ id: msg.id, error: { code: -32601, message: "Screencast unsupported" } });
            continue;
          }
          sendJson({ id: msg.id, result: {} });
          setTimeout(() => {
            sendJson({
              method: "Page.screencastFrame",
              params: {
                data: Buffer.from("fake-jpeg-screencast").toString("base64"),
                sessionId: 42,
                metadata: { deviceWidth: 1280, deviceHeight: 800 },
              },
            });
          }, 15);
          continue;
        }

        if (msg.method === "Page.captureScreenshot") {
          sendJson({ id: msg.id, result: { data: Buffer.from("fake-jpeg-screenshot").toString("base64") } });
          continue;
        }

        if (msg.method === "Page.getLayoutMetrics") {
          sendJson({ id: msg.id, result: { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } } });
          continue;
        }

        if (msg.method === "Page.getNavigationHistory") {
          sendJson({
            id: msg.id,
            result: {
              currentIndex: 1,
              entries: [
                { id: 10, url: "https://example.com/prev", title: "Prev" },
                { id: 11, url: "https://example.com/start", title: "KenWise Mock Page" },
                { id: 12, url: "https://example.com/next", title: "Next" },
              ],
            },
          });
          continue;
        }

        sendJson({ id: msg.id, result: {} });
      }
    });

    socket.on("close", () => {
      if (sockets.delete(socket)) closedSocketCount += 1;
    });
  });

  return {
    received,
    activeSockets: () => sockets.size,
    closedSocketCount: () => closedSocketCount,
    async listen() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server.address().port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function httpRequest({ port, method = "GET", path, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("Timed out waiting for condition");
}

test("persistent specialist receives browser-profile userDataDir while disposable worker does not", async () => {
  const root = await mkdtemp(join(tmpdir(), "kw-specialist-browser-"));
  const store = openStore({ path: join(root, "ev.sqlite") });
  try {
    const supervisor = await AssistantSupervisor.open({ store, artifactRoot: join(root, "artifacts") });
    const agents = new AgentRegistry({ store, agentsRoot: join(root, "agents") });
    const specialist = agents.create({
      agentId: "researcher",
      name: "Researcher",
      archetype: "openclaw_specialist",
      description: "Persistent browser researcher",
    });
    const disposable = agents.create({
      agentId: "temp-worker",
      name: "Temp Worker",
      archetype: "openclaw_disposable",
    });

    const service = new AssistantWorkerService({
      supervisor,
      workerRoot: join(root, "worker"),
      agents,
      openClawSandbox: { image: "ev-openclaw" },
    });

    const specialistAdapter = service.adapterFactory({
      task: { taskId: "t-spec", input: { metadata: { agentId: specialist.agentId } } },
      workspacePath: join(root, "ws-spec"),
      sessionDir: join(root, "sess-spec"),
    });
    const disposableAdapter = service.adapterFactory({
      task: { taskId: "t-disp", input: { metadata: { agentId: disposable.agentId } } },
      workspacePath: join(root, "ws-disp"),
      sessionDir: join(root, "sess-disp"),
    });
    const anonymousAdapter = service.adapterFactory({
      task: { taskId: "t-anon", input: { metadata: {} } },
      workspacePath: join(root, "ws-anon"),
      sessionDir: join(root, "sess-anon"),
    });

    const expectedProfileDir = join(specialist.dir, "browser-profile");
    assert.equal(specialistAdapter.browserProfileDir, expectedProfileDir);
    assert.equal(specialistAdapter.sandbox.specialistDir, specialist.dir);
    assert.equal(specialistAdapter.sandbox.browserProfileDir, expectedProfileDir);
    assert.equal(disposableAdapter.browserProfileDir, null);
    assert.equal(anonymousAdapter.browserProfileDir, null);

    const relay = { baseUrl: "http://127.0.0.1:4319/relay", token: "tok" };
    const specConfig = openClawTaskConfig({
      taskId: "t-spec",
      workspacePath: "/tmp/ws-spec",
      relay,
      cdpPort: 28101,
      browserProfileDir: specialistAdapter.browserProfileDir,
    });
    const dispConfig = openClawTaskConfig({
      taskId: "t-disp",
      workspacePath: "/tmp/ws-disp",
      relay,
      cdpPort: 28102,
      browserProfileDir: disposableAdapter.browserProfileDir,
    });

    assert.equal(specConfig.browser.userDataDir, expectedProfileDir);
    assert.equal(specConfig.browser.remoteDebuggingPort, 28101);
    assert.equal(dispConfig.browser.userDataDir, undefined);
    assert.equal(dispConfig.browser.remoteDebuggingPort, 28102);

    // Ensure private directory mode (0o700) when adapter prepares specialist browser-profile
    const { ensurePrivateDirectorySync } = await import("../lib/file-permissions.mjs");
    ensurePrivateDirectorySync(expectedProfileDir);
    const mode = (await stat(expectedProfileDir)).mode & 0o777;
    assert.equal(mode, 0o700);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("openClawCommand binds CDP port strictly to 127.0.0.1 loopback and never 0.0.0.0", () => {
  const withPort = openClawCommand({
    executable: "openclaw",
    args: ["agent"],
    sandbox: {
      image: "ev-openclaw",
      mountRoot: "/ev/workspaces/g1",
      specialistDir: "/ev/agents/researcher",
      browserProfileDir: "/ev/agents/researcher/browser-profile",
      cdpPort: 29456,
    },
    workspacePath: "/ev/workspaces/g1/tasks/t1",
    sessionDir: "/ev/sessions/t1",
    homeDir: "/ev/homes/t1",
    runId: "run-1234567890ab",
    taskId: "t1",
    cli: "docker",
  });

  const portMappings = withPort.args.flatMap((arg, i) => (withPort.args[i - 1] === "-p" ? [arg] : []));
  assert.deepEqual(portMappings, ["127.0.0.1:29456:29456"]);
  assert.ok(!withPort.args.some((arg) => arg.includes("0.0.0.0")), "must never bind to 0.0.0.0");

  // specialistDir already covers <specialistDir>/browser-profile, so no duplicate mount
  const mounts = withPort.args.flatMap((arg, i) => (withPort.args[i - 1] === "-v" ? [arg] : []));
  assert.ok(mounts.includes("/ev/agents/researcher:/ev/agents/researcher"));
  assert.ok(!mounts.includes("/ev/agents/researcher/browser-profile:/ev/agents/researcher/browser-profile"));

  // Without cdpPort, no -p flag is emitted (preserves security-boundary invariants)
  const withoutPort = openClawCommand({
    executable: "openclaw",
    args: ["agent"],
    sandbox: { image: "ev-openclaw", mountRoot: "/ev/workspaces/g1" },
    workspacePath: "/ev/workspaces/g1/tasks/t1",
    sessionDir: "/ev/sessions/t1",
    homeDir: "/ev/homes/t1",
    runId: "run-1234567890ab",
    taskId: "t1",
    cli: "docker",
  });
  assert.ok(!withoutPort.args.includes("-p"));

  assert.throws(() => openClawCommand({
    executable: "openclaw",
    args: ["agent"],
    sandbox: { image: "ev-openclaw", mountRoot: "/ev/workspaces/g1", cdpPort: 99999 },
    workspacePath: "/ev/workspaces/g1/tasks/t1",
    sessionDir: "/ev/sessions/t1",
    homeDir: "/ev/homes/t1",
    runId: "run-1234567890ab",
    taskId: "t1",
    cli: "docker",
  }), { code: "INVALID_CDP_PORT" });
});

test("LiveBrowserViewer streams frames over SSE, forwards CDP inputs, rejects unsafe URLs, and cleans up sockets", async () => {
  const mockCdp = createMockCdpServer({ supportScreencast: true });
  const cdpPort = await mockCdp.listen();
  const viewer = new LiveBrowserViewer({ minFrameIntervalMs: 50, pollIntervalMs: 100 });

  // Security boundary: reject non-loopback hosts and unsafe navigation schemes
  assert.throws(() => viewer.registerTask("bad-host", { cdpPort, cdpHost: "0.0.0.0" }), { code: "INVALID_CDP_HOST" });
  assert.throws(() => viewer.registerTask("bad-host-2", { cdpPort, cdpHost: "192.168.1.5" }), { code: "INVALID_CDP_HOST" });
  for (const badUrl of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,<h1>hi</h1>", "chrome://settings"]) {
    assert.throws(() => validateNavigationUrl(badUrl), { code: "INVALID_NAVIGATION_URL" }, badUrl);
  }

  const info = viewer.registerTask("task-live-1", { cdpPort, targetLabel: "Research Task" });
  assert.equal(info.active, true);
  assert.equal(info.cdpPort, cdpPort);
  assert.equal(info.liveViewPath, "/api/assistant/tasks/task-live-1/browser-view");

  const apiServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const m = url.pathname.match(/^\/api\/assistant\/tasks\/([^/]+)\/browser-(view|stream|input|status)$/);
    if (!m) { res.writeHead(404); res.end(); return; }
    void viewer.handleHttpRequest(req, res, { taskId: decodeURIComponent(m[1]), action: m[2] });
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiPort = apiServer.address().port;

  try {
    // 1. HTML viewer page is self-contained dark UI pointing to stream & input endpoints
    const viewRes = await httpRequest({ port: apiPort, path: "/api/assistant/tasks/task-live-1/browser-view" });
    assert.equal(viewRes.status, 200);
    assert.match(viewRes.headers["content-type"], /text\/html/);
    assert.match(viewRes.text, /Interactive Takeover/);
    assert.match(viewRes.text, /\/api\/assistant\/tasks\/task-live-1\/browser-stream/);
    assert.match(viewRes.text, /\/api\/assistant\/tasks\/task-live-1\/browser-input/);
    assert.doesNotMatch(viewRes.text, /https?:\/\/cdn\./i);

    // 2. SSE stream receives live JPEG frame from Page.startScreencast and acks it
    const sseFrame = await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: apiPort, path: "/api/assistant/tasks/task-live-1/browser-stream" }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"], /text\/event-stream/);
        let text = "";
        res.on("data", (chunk) => {
          text += chunk.toString("utf8");
          const blocks = text.split("\n\n");
          for (const block of blocks) {
            if (block.startsWith("data: ") && block.includes('"image"')) {
              const parsed = JSON.parse(block.slice("data: ".length));
              resolve({ parsed, req, res });
              return;
            }
          }
        });
      });
      req.on("error", reject);
    });

    assert.equal(sseFrame.parsed.image, Buffer.from("fake-jpeg-screencast").toString("base64"));
    assert.equal(sseFrame.parsed.url, "https://example.com/start");
    assert.equal(sseFrame.parsed.width, 1280);
    assert.equal(sseFrame.parsed.height, 800);
    await waitFor(() => mockCdp.received.some((m) => m.method === "Page.screencastFrameAck" && m.params?.sessionId === 42));

    // 3. Forward click, move, wheel, type, key, navigate, back, forward, reload via HTTP input route
    for (const payload of [
      { type: "click", x: 120, y: 240, button: "left" },
      { type: "move", x: 150, y: 260 },
      { type: "wheel", x: 150, y: 260, deltaX: 0, deltaY: 120 },
      { type: "type", text: "hello world" },
      { type: "key", key: "Enter" },
      { type: "navigate", url: "https://example.com/docs" },
      { type: "back" },
      { type: "forward" },
      { type: "reload" },
    ]) {
      const res = await httpRequest({ port: apiPort, method: "POST", path: "/api/assistant/tasks/task-live-1/browser-input", body: payload });
      assert.equal(res.status, 200, JSON.stringify({ payload, text: res.text }));
    }

    assert.ok(mockCdp.received.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mousePressed" && m.params.x === 120 && m.params.y === 240));
    assert.ok(mockCdp.received.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased" && m.params.x === 120 && m.params.y === 240));
    assert.ok(mockCdp.received.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseMoved" && m.params.x === 150));
    assert.ok(mockCdp.received.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseWheel" && m.params.deltaY === 120));
    assert.ok(mockCdp.received.some((m) => m.method === "Input.insertText" && m.params.text === "hello world"));
    assert.ok(mockCdp.received.some((m) => m.method === "Input.dispatchKeyEvent" && m.params.type === "keyDown" && m.params.key === "Enter"));
    assert.ok(mockCdp.received.some((m) => m.method === "Input.dispatchKeyEvent" && m.params.type === "keyUp" && m.params.key === "Enter"));
    assert.ok(mockCdp.received.some((m) => m.method === "Page.navigate" && m.params.url === "https://example.com/docs"));
    assert.ok(mockCdp.received.some((m) => m.method === "Page.navigateToHistoryEntry" && m.params.entryId === 10));
    assert.ok(mockCdp.received.some((m) => m.method === "Page.navigateToHistoryEntry" && m.params.entryId === 12));
    assert.ok(mockCdp.received.some((m) => m.method === "Page.reload"));

    // 4. Reject file:// and javascript: navigation via HTTP input route without touching CDP
    const navCountBefore = mockCdp.received.filter((m) => m.method === "Page.navigate").length;
    for (const evil of ["file:///etc/passwd", "javascript:alert(1)"]) {
      const bad = await httpRequest({ port: apiPort, method: "POST", path: "/api/assistant/tasks/task-live-1/browser-input", body: { type: "navigate", url: evil } });
      assert.equal(bad.status, 400);
      assert.equal(JSON.parse(bad.text).code, "INVALID_NAVIGATION_URL");
    }
    assert.equal(mockCdp.received.filter((m) => m.method === "Page.navigate").length, navCountBefore);

    // 5. Closing the last SSE client stops screencast & closes CDP socket cleanly
    sseFrame.req.destroy();
    await waitFor(() => mockCdp.activeSockets() === 0);
    assert.ok(mockCdp.received.some((m) => m.method === "Page.stopScreencast"));

    // 6. Re-open a CDP session via sendInput and verify unregisterTask closes its socket cleanly
    await viewer.sendInput("task-live-1", { type: "reload" });
    assert.equal(mockCdp.activeSockets(), 1);
    viewer.unregisterTask("task-live-1");
    await waitFor(() => mockCdp.activeSockets() === 0);
    assert.equal(viewer.getTaskInfo("task-live-1").active, false);
  } finally {
    viewer.closeAll();
    await new Promise((resolve) => apiServer.close(resolve));
    await mockCdp.close();
  }
});

test("LiveBrowserViewer falls back cleanly to captureScreenshot polling when screencast is unsupported", async () => {
  const mockCdp = createMockCdpServer({ supportScreencast: false });
  const cdpPort = await mockCdp.listen();
  const viewer = new LiveBrowserViewer({ minFrameIntervalMs: 50, pollIntervalMs: 60 });
  viewer.registerTask("task-fallback", { cdpPort });

  const apiServer = http.createServer((req, res) => {
    void viewer.handleHttpRequest(req, res, { taskId: "task-fallback", action: "stream" });
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiPort = apiServer.address().port;

  try {
    const receivedFrame = await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: apiPort, path: "/" }, (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk.toString("utf8");
          for (const block of text.split("\n\n")) {
            if (block.startsWith("data: ") && block.includes('"image"')) {
              resolve({ parsed: JSON.parse(block.slice("data: ".length)), req });
              return;
            }
          }
        });
      });
      req.on("error", reject);
    });

    assert.equal(receivedFrame.parsed.image, Buffer.from("fake-jpeg-screenshot").toString("base64"));
    assert.ok(mockCdp.received.some((m) => m.method === "Page.captureScreenshot"));
    receivedFrame.req.destroy();
    await waitFor(() => mockCdp.activeSockets() === 0);
  } finally {
    viewer.closeAll();
    await new Promise((resolve) => apiServer.close(resolve));
    await mockCdp.close();
  }
});

test("AssistantWorkerService registers liveBrowserViewer, preserves browserUrl, and unregisters on finish", async () => {
  const root = await mkdtemp(join(tmpdir(), "kw-worker-live-browser-"));
  const store = openStore({ path: join(root, "ev.sqlite") });
  const viewer = new LiveBrowserViewer();
  try {
    const supervisor = await AssistantSupervisor.open({ store, artifactRoot: join(root, "artifacts") });
    let releaseWorker;
    let seenWhileRunning = null;

    const service = new AssistantWorkerService({
      supervisor,
      workerRoot: join(root, "worker"),
      liveBrowserViewer: viewer,
      reviewer: async () => ({ verdict: "accept", summary: "ok" }),
      adapterFactory: async () => ({
        async start({ onEvents, onBrowserReady }) {
          onBrowserReady?.({ cdpPort: 27777, cdpHost: "127.0.0.1" });
          const completion = new Promise((resolve) => {
            releaseWorker = () => resolve({
              status: "completed",
              text: JSON.stringify({ goal: "Browse", outcome: "completed", answer: "Visited dashboard", evidence: [], deliverables: [], checks: [], limitations: [] }),
              events: [],
            });
          });
          setTimeout(() => {
            onEvents?.([
              {
                type: "message",
                message: {
                  role: "assistant",
                  content: [{ type: "toolCall", id: "b1", name: "browser", arguments: { action: "navigate", url: "https://example.com/dashboard" } }],
                },
              },
            ]);
          }, 15);
          return { cdpPort: 27777, completion };
        },
        async stop() { releaseWorker?.(); },
      }),
    });

    await service.submitTask({
      taskId: "browse-1",
      capability: "openclaw-general-v1",
      context: "# Context",
      prompt: "Check dashboard",
      metadata: { title: "Check Dashboard", reviewTier: "none" },
    });

    await waitFor(() => {
      const state = service.browserLiveState("browse-1");
      if (state.active && state.browserUrl === "https://example.com/dashboard") {
        seenWhileRunning = state;
        return true;
      }
      return false;
    });

    assert.equal(seenWhileRunning.liveViewUrl, "/api/assistant/tasks/browse-1/browser-view");
    assert.equal(seenWhileRunning.browserUrl, "https://example.com/dashboard");
    assert.equal(viewer.getTaskInfo("browse-1").active, true);
    assert.equal(viewer.getTaskInfo("browse-1").cdpPort, 27777);

    // Verify `now` event persisted liveViewUrl & browserUrl for live status consumers
    const nowEvents = store.db.prepare("SELECT data_json FROM events WHERE work_id = ? AND type = 'now' ORDER BY seq DESC").all("browse-1")
      .map((row) => JSON.parse(row.data_json));
    assert.ok(nowEvents.some((n) => n.liveViewUrl === "/api/assistant/tasks/browse-1/browser-view" && n.browserUrl === "https://example.com/dashboard"));

    releaseWorker();
    const done = await service.waitForTask("browse-1");
    assert.equal(done.status, "completed");
    assert.equal(viewer.getTaskInfo("browse-1").active, false);
    assert.equal(service.browserLiveState("browse-1").liveViewUrl, null);
  } finally {
    viewer.closeAll();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
