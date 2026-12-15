import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_INPUT_BODY_BYTES = 64 * 1024;
const HEARTBEAT_MS = 15_000;

const SPECIAL_KEY_CODES = Object.freeze({
  Backspace: { keyCode: 8, code: "Backspace" },
  Tab: { keyCode: 9, code: "Tab" },
  Enter: { keyCode: 13, code: "Enter", text: "\r" },
  Escape: { keyCode: 27, code: "Escape" },
  " ": { keyCode: 32, code: "Space", text: " " },
  Space: { keyCode: 32, code: "Space", key: " ", text: " " },
  PageUp: { keyCode: 33, code: "PageUp" },
  PageDown: { keyCode: 34, code: "PageDown" },
  End: { keyCode: 35, code: "End" },
  Home: { keyCode: 36, code: "Home" },
  ArrowLeft: { keyCode: 37, code: "ArrowLeft" },
  ArrowUp: { keyCode: 38, code: "ArrowUp" },
  ArrowRight: { keyCode: 39, code: "ArrowRight" },
  ArrowDown: { keyCode: 40, code: "ArrowDown" },
  Delete: { keyCode: 46, code: "Delete" },
});

function codedError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function validateNavigationUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 4096) {
    throw codedError("INVALID_NAVIGATION_URL", "A valid http(s) URL is required", 400);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw codedError("INVALID_NAVIGATION_URL", "Invalid URL", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw codedError("INVALID_NAVIGATION_URL", `Only http:// and https:// URLs are allowed (got ${parsed.protocol})`, 400);
  }
  return parsed.href;
}

function validateCdpHost(host) {
  if (host !== "127.0.0.1") {
    throw codedError("INVALID_CDP_HOST", `CDP connections are restricted to 127.0.0.1 loopback (got ${host})`, 400);
  }
  return host;
}

function validateCdpPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw codedError("INVALID_CDP_PORT", `Invalid CDP port: ${port}`, 400);
  }
  return port;
}

function validateTargetWsUrl(wsUrl, expectedPort) {
  let parsed;
  try {
    parsed = new URL(String(wsUrl ?? ""));
  } catch {
    throw codedError("INVALID_CDP_TARGET", "Invalid CDP WebSocket URL", 502);
  }
  if (parsed.protocol !== "ws:") {
    throw codedError("INVALID_CDP_TARGET", `CDP WebSocket must use ws:// (got ${parsed.protocol})`, 502);
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw codedError("INVALID_CDP_TARGET", `Refusing non-loopback CDP WebSocket host: ${parsed.hostname}`, 502);
  }
  const port = Number(parsed.port || 80);
  if (port !== expectedPort) {
    throw codedError("INVALID_CDP_TARGET", `Refusing CDP WebSocket port mismatch (expected ${expectedPort}, got ${port})`, 502);
  }
  return {
    host: "127.0.0.1",
    port: expectedPort,
    path: `${parsed.pathname}${parsed.search}`,
  };
}

function encodeClientFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen = 4;
  else if (len > 65535) headerLen = 10;

  const mask = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  const payloadOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    frame[payloadOffset + i] = data[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Minimal self-contained RFC 6455 WebSocket client strictly over loopback HTTP Upgrade.
 */
class CdpWebSocket {
  constructor(socket, head = Buffer.alloc(0)) {
    this.socket = socket;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    this.onMessage = null;
    this.onClose = null;
    this.onError = null;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      this.onError?.(err);
      this._finishClose();
    });
    socket.on("close", () => this._finishClose());
    socket.on("end", () => this._finishClose());

    if (head && head.length) {
      this._onData(head);
    }
  }

  static connect({ host = "127.0.0.1", port, path = "/", timeoutMs = 5_000 }) {
    validateCdpHost(host);
    validateCdpPort(port);
    return new Promise((resolve, reject) => {
      const key = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1").update(key + WS_GUID).digest("base64");
      let settled = false;

      const req = http.request({
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
        },
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(codedError("CDP_CONNECT_TIMEOUT", "Timed out connecting to browser CDP WebSocket", 504));
      }, timeoutMs);
      timer.unref?.();

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      req.on("upgrade", (res, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        clearTimeout(timer);
        const accept = String(res.headers["sec-websocket-accept"] ?? "").trim();
        if (accept !== expectedAccept) {
          settled = true;
          socket.destroy();
          reject(codedError("CDP_HANDSHAKE_FAILED", "Invalid Sec-WebSocket-Accept from CDP endpoint", 502));
          return;
        }
        settled = true;
        socket.setNoDelay?.(true);
        resolve(new CdpWebSocket(socket, head));
      });

      req.on("response", (res) => {
        res.resume();
        fail(codedError("CDP_UPGRADE_REJECTED", `CDP endpoint rejected WebSocket upgrade with HTTP ${res.statusCode}`, 502));
      });

      req.on("error", (err) => fail(err));
      req.end();
    });
  }

  _onData(chunk) {
    if (this.closed || !chunk?.length) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < offset + 2) return;
        len = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009);
          return;
        }
        len = Number(bigLen);
        offset += 8;
      }

      if (len > MAX_FRAME_BYTES) {
        this.close(1009);
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;

      let payload;
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const raw = this.buffer.subarray(offset + 4, offset + 4 + len);
        payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i & 3];
      } else {
        payload = this.buffer.subarray(offset, offset + len);
      }
      this.buffer = this.buffer.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        try { this.socket.write(encodeClientFrame(0xA, payload)); } catch {}
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._emitPayload(opcode, payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [Buffer.from(payload)];
          this.fragmentBytes = payload.length;
        }
      } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_FRAME_BYTES) {
          this.close(1009);
          return;
        }
        this.fragments.push(Buffer.from(payload));
        if (fin) {
          const joined = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentBytes = 0;
          this.fragmentOpcode = null;
          this._emitPayload(op, joined);
        }
      }
    }
  }

  _emitPayload(opcode, payload) {
    if (opcode === 0x1) {
      try { this.onMessage?.(payload.toString("utf8")); } catch {}
    }
  }

  sendText(text) {
    if (this.closed) throw codedError("CDP_CLOSED", "CDP WebSocket is closed", 503);
    this.socket.write(encodeClientFrame(0x1, Buffer.from(text, "utf8")));
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    try {
      const payload = Buffer.allocUnsafe(2);
      payload.writeUInt16BE(code, 0);
      this.socket.write(encodeClientFrame(0x8, payload));
    } catch {}
    try { this.socket.destroy(); } catch {}
    this.onClose?.();
  }

  _finishClose() {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Set();
    this.closeHandlers = new Set();
    this.closed = false;

    ws.onMessage = (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (typeof msg.id === "number") {
        const req = this.pending.get(msg.id);
        if (!req) return;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.error) {
          req.reject(codedError("CDP_COMMAND_FAILED", msg.error.message || "CDP command failed", 502));
        } else {
          req.resolve(msg.result ?? {});
        }
      } else if (typeof msg.method === "string") {
        for (const handler of this.eventHandlers) {
          try { handler(msg.method, msg.params ?? {}); } catch {}
        }
      }
    };

    ws.onClose = () => this._handleClosed();
    ws.onError = () => this._handleClosed();
  }

  static async connect(target, { timeoutMs = 5_000 } = {}) {
    const ws = await CdpWebSocket.connect({ ...target, timeoutMs });
    return new CdpClient(ws);
  }

  onEvent(handler) {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  onClose(handler) {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  send(method, params = {}, timeoutMs = 10_000) {
    if (this.closed) return Promise.reject(codedError("CDP_CLOSED", "CDP connection is closed", 503));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(codedError("CDP_TIMEOUT", `CDP ${method} timed out`, 504));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.sendText(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.ws.close();
    this._handleClosed();
  }

  _handleClosed() {
    if (this.closed) return;
    this.closed = true;
    const err = codedError("CDP_CLOSED", "CDP connection closed", 503);
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
    for (const handler of this.closeHandlers) {
      try { handler(); } catch {}
    }
    this.closeHandlers.clear();
  }
}

function httpGetJsonLoopback({ port, path, timeoutMs = 2_000 }) {
  validateCdpPort(port);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers: { Accept: "application/json" },
    }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) {
          req.destroy();
          if (!settled) {
            settled = true;
            reject(codedError("CDP_DISCOVERY_TOO_LARGE", "CDP target list response too large", 502));
          }
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (res.statusCode && res.statusCode >= 400) {
          return reject(codedError("CDP_DISCOVERY_FAILED", `CDP discovery returned HTTP ${res.statusCode}`, 502));
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(codedError("CDP_DISCOVERY_INVALID", "CDP discovery returned invalid JSON", 502));
        }
      });
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(codedError("CDP_DISCOVERY_TIMEOUT", "CDP discovery timed out", 504));
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

async function readJsonBody(req, limit = MAX_INPUT_BODY_BYTES) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw codedError("PAYLOAD_TOO_LARGE", "Browser input payload too large", 413);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw codedError("INVALID_JSON", "Invalid JSON body", 400);
  }
}

function writeJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function assertFiniteCoordinate(value, name) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 10_000) {
    throw codedError("INVALID_BROWSER_INPUT", `${name} must be a finite number between 0 and 10000`, 400);
  }
  return Math.round(num);
}

function assertFiniteDelta(value, name) {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || Math.abs(num) > 20_000) {
    throw codedError("INVALID_BROWSER_INPUT", `${name} must be a finite delta`, 400);
  }
  return num;
}

export class LiveBrowserViewer {
  constructor({
    maxViewersPerTask = 4,
    maxTotalViewers = 16,
    minFrameIntervalMs = 200,
    pollIntervalMs = 500,
    retryIntervalMs = 1_000,
    discoveryTimeoutMs = 2_000,
    cdpConnectTimeoutMs = 5_000,
    defaultWidth = 1280,
    defaultHeight = 800,
    jpegQuality = 70,
    liveViewPathPrefix = "/api/assistant/tasks",
  } = {}) {
    this.maxViewersPerTask = Math.max(1, Number(maxViewersPerTask) || 4);
    this.maxTotalViewers = Math.max(1, Number(maxTotalViewers) || 16);
    this.minFrameIntervalMs = Math.max(50, Number(minFrameIntervalMs) || 200);
    this.pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 500);
    this.retryIntervalMs = Math.max(200, Number(retryIntervalMs) || 1_000);
    this.discoveryTimeoutMs = Math.max(200, Number(discoveryTimeoutMs) || 2_000);
    this.cdpConnectTimeoutMs = Math.max(500, Number(cdpConnectTimeoutMs) || 5_000);
    this.defaultWidth = defaultWidth;
    this.defaultHeight = defaultHeight;
    this.jpegQuality = Math.max(20, Math.min(95, Number(jpegQuality) || 70));
    this.liveViewPathPrefix = liveViewPathPrefix.replace(/\/+$/, "");
    this.tasks = new Map();
  }

  _liveViewPath(taskId) {
    return `${this.liveViewPathPrefix}/${encodeURIComponent(taskId)}/browser-view`;
  }

  _totalViewers() {
    let total = 0;
    for (const entry of this.tasks.values()) total += entry.clients.size;
    return total;
  }

  registerTask(taskId, { cdpPort, cdpHost = "127.0.0.1", targetLabel = null } = {}) {
    if (typeof taskId !== "string" || !taskId.trim()) {
      throw codedError("INVALID_TASK_ID", "taskId is required", 400);
    }
    const host = validateCdpHost(cdpHost);
    const port = validateCdpPort(cdpPort);

    const existing = this.tasks.get(taskId);
    if (existing) {
      if (existing.cdpPort === port && existing.cdpHost === host) {
        if (targetLabel) existing.targetLabel = targetLabel;
        return this.getTaskInfo(taskId);
      }
      this.unregisterTask(taskId);
    }

    this.tasks.set(taskId, {
      taskId,
      cdpPort: port,
      cdpHost: host,
      targetLabel: targetLabel ? String(targetLabel).slice(0, 200) : null,
      registeredAt: new Date().toISOString(),
      clients: new Set(),
      cdp: null,
      connecting: null,
      target: null,
      screencastActive: false,
      pollTimer: null,
      retryTimer: null,
      polling: false,
      lastFrame: null,
      lastFrameAt: 0,
      viewport: { width: this.defaultWidth, height: this.defaultHeight },
    });

    return this.getTaskInfo(taskId);
  }

  unregisterTask(taskId) {
    const entry = this.tasks.get(taskId);
    if (!entry) return false;
    this.tasks.delete(taskId);

    this._stopStreaming(entry);
    for (const client of [...entry.clients]) {
      try {
        client.write(`event: status\ndata: ${JSON.stringify({ state: "ended", message: "Browser session ended" })}\n\n`);
      } catch {}
      client.close();
    }
    entry.clients.clear();
    return true;
  }

  closeAll() {
    for (const taskId of [...this.tasks.keys()]) {
      this.unregisterTask(taskId);
    }
  }

  getTaskInfo(taskId) {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      return {
        taskId,
        cdpPort: null,
        active: false,
        viewers: 0,
        url: null,
        title: null,
        targetLabel: null,
        liveViewPath: this._liveViewPath(taskId),
      };
    }
    return {
      taskId: entry.taskId,
      cdpPort: entry.cdpPort,
      cdpHost: entry.cdpHost,
      active: true,
      viewers: entry.clients.size,
      url: entry.target?.url ?? entry.lastFrame?.url ?? null,
      title: entry.target?.title ?? entry.lastFrame?.title ?? null,
      targetLabel: entry.targetLabel,
      liveViewPath: this._liveViewPath(entry.taskId),
    };
  }

  _requireEntry(taskId) {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      throw codedError("BROWSER_NOT_ACTIVE", `No active browser session for task ${taskId}`, 404);
    }
    return entry;
  }

  async discoverTarget(taskId) {
    const entry = this._requireEntry(taskId);
    const list = await httpGetJsonLoopback({
      port: entry.cdpPort,
      path: "/json/list",
      timeoutMs: this.discoveryTimeoutMs,
    });
    if (!Array.isArray(list)) return null;
    const pages = list.filter((item) => item?.type === "page" && typeof item.webSocketDebuggerUrl === "string");
    if (!pages.length) return null;
    const preferred = pages.find((item) => item.url && !item.url.startsWith("about:") && !item.url.startsWith("chrome-extension://")) ?? pages[0];
    const wsTarget = validateTargetWsUrl(preferred.webSocketDebuggerUrl, entry.cdpPort);
    entry.target = {
      id: preferred.id ?? null,
      url: typeof preferred.url === "string" ? preferred.url : "",
      title: typeof preferred.title === "string" ? preferred.title : "",
      webSocketDebuggerUrl: preferred.webSocketDebuggerUrl,
      wsTarget,
    };
    return {
      id: entry.target.id,
      url: entry.target.url,
      title: entry.target.title,
      webSocketDebuggerUrl: entry.target.webSocketDebuggerUrl,
    };
  }

  async _ensureCdp(entry) {
    if (entry.cdp && !entry.cdp.closed) return entry.cdp;
    if (entry.connecting) return entry.connecting;

    entry.connecting = (async () => {
      const target = await this.discoverTarget(entry.taskId);
      if (!target || !entry.target?.wsTarget) return null;
      const client = await CdpClient.connect(entry.target.wsTarget, { timeoutMs: this.cdpConnectTimeoutMs });
      if (!this.tasks.has(entry.taskId)) {
        client.close();
        return null;
      }
      entry.cdp = client;
      client.onClose(() => {
        if (entry.cdp === client) {
          entry.cdp = null;
          entry.screencastActive = false;
          this._clearTimers(entry);
          if (this.tasks.has(entry.taskId) && entry.clients.size > 0) {
            this._broadcastStatus(entry, "waiting", "Reconnecting to browser…");
            this._scheduleRetry(entry);
          }
        }
      });
      client.onEvent((method, params) => this._handleCdpEvent(entry, method, params));
      await client.send("Page.enable", {}, 3_000).catch(() => {});
      return client;
    })().finally(() => {
      entry.connecting = null;
    });

    return entry.connecting;
  }

  _handleCdpEvent(entry, method, params) {
    if (method === "Page.frameNavigated" && !params?.frame?.parentId && typeof params?.frame?.url === "string") {
      if (entry.target) entry.target.url = params.frame.url;
    } else if (method === "Page.navigatedWithinDocument" && typeof params?.url === "string") {
      if (entry.target) entry.target.url = params.url;
    } else if (method === "Page.screencastFrame" && typeof params?.data === "string") {
      if (entry.cdp && !entry.cdp.closed && params.sessionId !== undefined) {
        entry.cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }, 3_000).catch(() => {});
      }
      const now = Date.now();
      if (now - entry.lastFrameAt < this.minFrameIntervalMs) return;
      const width = Number(params.metadata?.deviceWidth) || entry.viewport.width;
      const height = Number(params.metadata?.deviceHeight) || entry.viewport.height;
      entry.viewport = { width, height };
      this._emitFrame(entry, {
        image: params.data,
        url: entry.target?.url ?? "",
        title: entry.target?.title ?? "",
        width,
        height,
      });
    }
  }

  _emitFrame(entry, frame) {
    entry.lastFrame = frame;
    entry.lastFrameAt = Date.now();
    const payload = `data: ${JSON.stringify(frame)}\n\n`;
    for (const client of [...entry.clients]) {
      try { client.write(payload); } catch { client.close(); }
    }
  }

  _broadcastStatus(entry, state, message = "") {
    const payload = `event: status\ndata: ${JSON.stringify({ state, message })}\n\n`;
    for (const client of [...entry.clients]) {
      try { client.write(payload); } catch { client.close(); }
    }
  }

  async captureFrame(taskId) {
    const entry = this._requireEntry(taskId);
    const cdp = await this._ensureCdp(entry);
    if (!cdp) throw codedError("BROWSER_TARGET_UNAVAILABLE", "No active browser page target found", 503);

    const shot = await cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: this.jpegQuality,
    });
    if (!shot?.data) throw codedError("SCREENSHOT_FAILED", "Browser did not return screenshot data", 502);

    const metrics = await cdp.send("Page.getLayoutMetrics", {}, 2_000).catch(() => null);
    const width = Math.round(metrics?.cssLayoutViewport?.clientWidth || metrics?.layoutViewport?.clientWidth || entry.viewport.width);
    const height = Math.round(metrics?.cssLayoutViewport?.clientHeight || metrics?.layoutViewport?.clientHeight || entry.viewport.height);
    entry.viewport = { width, height };

    const nav = await cdp.send("Page.getNavigationHistory", {}, 2_000).catch(() => null);
    const current = nav?.entries?.[nav.currentIndex];
    if (current) {
      if (entry.target) {
        if (typeof current.url === "string") entry.target.url = current.url;
        if (typeof current.title === "string") entry.target.title = current.title;
      }
    }

    const frame = {
      image: shot.data,
      url: current?.url ?? entry.target?.url ?? "",
      title: current?.title ?? entry.target?.title ?? "",
      width,
      height,
    };
    entry.lastFrame = frame;
    entry.lastFrameAt = Date.now();
    return frame;
  }

  _clearTimers(entry) {
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
  }

  _stopStreaming(entry) {
    this._clearTimers(entry);
    const cdp = entry.cdp;
    const wasScreencasting = entry.screencastActive;
    entry.screencastActive = false;
    entry.cdp = null;
    if (cdp && !cdp.closed) {
      if (wasScreencasting) {
        cdp.send("Page.stopScreencast", {}, 1_000).catch(() => {}).finally(() => cdp.close());
      } else {
        cdp.close();
      }
    }
  }

  _scheduleRetry(entry) {
    if (entry.retryTimer || !this.tasks.has(entry.taskId) || entry.clients.size === 0) return;
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (this.tasks.has(entry.taskId) && entry.clients.size > 0) {
        void this._startStreaming(entry);
      }
    }, this.retryIntervalMs);
    entry.retryTimer.unref?.();
  }

  _startScreenshotPoll(entry) {
    if (entry.pollTimer) return;
    const tick = async () => {
      if (entry.polling || !this.tasks.has(entry.taskId) || entry.clients.size === 0) return;
      entry.polling = true;
      try {
        const frame = await this.captureFrame(entry.taskId);
        if (entry.clients.size > 0) this._emitFrame(entry, frame);
      } catch {
        // Disconnect handler or next retry will recover cleanly
      } finally {
        entry.polling = false;
      }
    };
    void tick();
    entry.pollTimer = setInterval(() => { void tick(); }, Math.max(this.minFrameIntervalMs, this.pollIntervalMs));
    entry.pollTimer.unref?.();
  }

  async _startStreaming(entry) {
    if (!this.tasks.has(entry.taskId) || entry.clients.size === 0) return;
    if (entry.screencastActive || entry.pollTimer) return;

    try {
      const cdp = await this._ensureCdp(entry);
      if (!cdp || entry.clients.size === 0 || !this.tasks.has(entry.taskId)) {
        if (entry.clients.size > 0 && this.tasks.has(entry.taskId)) {
          this._broadcastStatus(entry, "waiting", "Waiting for browser…");
          this._scheduleRetry(entry);
        } else {
          this._stopStreaming(entry);
        }
        return;
      }

      try {
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: this.jpegQuality,
          maxWidth: this.defaultWidth,
          maxHeight: this.defaultHeight,
          everyNthFrame: 1,
        }, 3_000);
        entry.screencastActive = true;
        this._broadcastStatus(entry, "live", "Live");
      } catch {
        // Screencast unsupported; fall back cleanly to periodic captureScreenshot polling.
        this._broadcastStatus(entry, "live", "Live (snapshot)");
        this._startScreenshotPoll(entry);
      }
    } catch {
      if (entry.clients.size > 0 && this.tasks.has(entry.taskId)) {
        this._broadcastStatus(entry, "waiting", "Waiting for browser…");
        this._scheduleRetry(entry);
      }
    }
  }

  startStream(taskId, res, req = null) {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      writeJson(res, 404, { error: `No active browser session for task ${taskId}`, code: "BROWSER_NOT_ACTIVE" });
      return null;
    }
    if (entry.clients.size >= this.maxViewersPerTask || this._totalViewers() >= this.maxTotalViewers) {
      writeJson(res, 429, { error: "Too many active live browser viewers", code: "TOO_MANY_VIEWERS" });
      return null;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let closed = false;
    const heartbeat = setInterval(() => {
      if (!closed) {
        try { res.write(": keepalive\n\n"); } catch { client.close(); }
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    const client = {
      write: (chunk) => {
        if (!closed) res.write(chunk);
      },
      close: () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        entry.clients.delete(client);
        try { res.end(); } catch {}
        if (entry.clients.size === 0) {
          this._stopStreaming(entry);
        }
      },
    };

    entry.clients.add(client);
    res.on("close", () => client.close());
    req?.on("close", () => client.close());

    if (entry.lastFrame) {
      client.write(`data: ${JSON.stringify(entry.lastFrame)}\n\n`);
      client.write(`event: status\ndata: ${JSON.stringify({ state: "live", message: "Live" })}\n\n`);
    } else {
      client.write(`event: status\ndata: ${JSON.stringify({ state: "waiting", message: "Waiting for browser…" })}\n\n`);
    }

    void this._startStreaming(entry);
    return client;
  }

  async sendInput(taskId, event) {
    const entry = this._requireEntry(taskId);
    if (!event || typeof event !== "object" || typeof event.type !== "string") {
      throw codedError("INVALID_BROWSER_INPUT", "Input event must be an object with a string type", 400);
    }

    // Validate all parameters before opening/touching CDP.
    const type = event.type;
    let validated = null;

    if (type === "click") {
      const x = assertFiniteCoordinate(event.x, "x");
      const y = assertFiniteCoordinate(event.y, "y");
      const button = event.button ?? "left";
      if (!["left", "right", "middle"].includes(button)) {
        throw codedError("INVALID_BROWSER_INPUT", `Invalid mouse button: ${button}`, 400);
      }
      const clickCount = Math.max(1, Math.min(3, Number(event.clickCount) || 1));
      validated = { x, y, button, clickCount };
    } else if (type === "move") {
      validated = { x: assertFiniteCoordinate(event.x, "x"), y: assertFiniteCoordinate(event.y, "y") };
    } else if (type === "wheel") {
      validated = {
        x: assertFiniteCoordinate(event.x, "x"),
        y: assertFiniteCoordinate(event.y, "y"),
        deltaX: assertFiniteDelta(event.deltaX, "deltaX"),
        deltaY: assertFiniteDelta(event.deltaY, "deltaY"),
      };
    } else if (type === "type") {
      if (typeof event.text !== "string" || !event.text.length || event.text.length > 4096) {
        throw codedError("INVALID_BROWSER_INPUT", "type event requires text (1-4096 chars)", 400);
      }
      validated = { text: event.text };
    } else if (type === "key") {
      if (typeof event.key !== "string" || !event.key.length || event.key.length > 64) {
        throw codedError("INVALID_BROWSER_INPUT", "key event requires a non-empty key name", 400);
      }
      const spec = SPECIAL_KEY_CODES[event.key];
      const key = spec?.key ?? event.key;
      const code = typeof event.code === "string" && event.code ? event.code : (spec?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key));
      const keyCode = Number.isInteger(event.keyCode) ? event.keyCode : (spec?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0));
      const text = spec?.text ?? (key.length === 1 ? key : undefined);
      validated = { key, code, keyCode, text };
    } else if (type === "navigate") {
      validated = { url: validateNavigationUrl(event.url) };
    } else if (type === "back" || type === "forward" || type === "reload") {
      validated = { ignoreCache: Boolean(event.ignoreCache) };
    } else {
      throw codedError("INVALID_BROWSER_INPUT", `Unsupported browser input type: ${type}`, 400);
    }

    const cdp = await this._ensureCdp(entry);
    if (!cdp) throw codedError("BROWSER_TARGET_UNAVAILABLE", "No active browser page target found", 503);

    if (type === "click") {
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: validated.x,
        y: validated.y,
        button: validated.button,
        clickCount: validated.clickCount,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: validated.x,
        y: validated.y,
        button: validated.button,
        clickCount: validated.clickCount,
      });
    } else if (type === "move") {
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: validated.x,
        y: validated.y,
      });
    } else if (type === "wheel") {
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: validated.x,
        y: validated.y,
        deltaX: validated.deltaX,
        deltaY: validated.deltaY,
      });
    } else if (type === "type") {
      await cdp.send("Input.insertText", { text: validated.text });
    } else if (type === "key") {
      const base = {
        key: validated.key,
        code: validated.code,
        ...(validated.keyCode ? { windowsVirtualKeyCode: validated.keyCode, nativeVirtualKeyCode: validated.keyCode } : {}),
      };
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        ...base,
        ...(validated.text !== undefined ? { text: validated.text, unmodifiedText: validated.text } : {}),
      });
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        ...base,
      });
    } else if (type === "navigate") {
      await cdp.send("Page.navigate", { url: validated.url });
      if (entry.target) entry.target.url = validated.url;
    } else if (type === "back" || type === "forward") {
      const history = await cdp.send("Page.getNavigationHistory");
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const targetIndex = type === "back" ? (history?.currentIndex ?? 0) - 1 : (history?.currentIndex ?? 0) + 1;
      if (targetIndex >= 0 && targetIndex < entries.length) {
        await cdp.send("Page.navigateToHistoryEntry", { entryId: entries[targetIndex].id });
      }
    } else if (type === "reload") {
      await cdp.send("Page.reload", { ignoreCache: validated.ignoreCache });
    }

    return { ok: true, type };
  }

  renderViewerHtml(taskId, { title = "Live Agent Browser" } = {}) {
    const encodedId = encodeURIComponent(taskId);
    const streamPath = `${this.liveViewPathPrefix}/${encodedId}/browser-stream`;
    const inputPath = `${this.liveViewPathPrefix}/${encodedId}/browser-input`;
    const safeTitle = escapeHtml(title);

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0d1016;
      --surface: #151923;
      --surface-2: #1c2230;
      --border: #283044;
      --text: #e6ebf5;
      --muted: #8c96ad;
      --accent: #4f8cff;
      --accent-soft: rgba(79, 140, 255, 0.16);
      --live: #2ecc71;
      --warn: #f5b041;
      --err: #e74c3c;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 8px 10px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .btn {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 9px;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      transition: background 0.12s, border-color 0.12s;
    }
    .btn:hover { background: #242c3e; }
    .btn:active { transform: translateY(0.5px); }
    .btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: #a8c7ff;
    }
    .url-form {
      display: flex;
      flex: 1;
      min-width: 120px;
      gap: 6px;
    }
    .url-input {
      flex: 1;
      min-width: 0;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 9px;
      font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      outline: none;
    }
    .url-input:focus { border-color: var(--accent); }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
      font-size: 11px;
      white-space: nowrap;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--warn);
    }
    .badge.live { color: var(--text); }
    .badge.live .dot { background: var(--live); box-shadow: 0 0 6px var(--live); }
    .badge.ended .dot { background: var(--err); }
    .stage {
      flex: 1;
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 8px;
      overflow: hidden;
      outline: none;
      user-select: none;
    }
    .stage.takeover-on img.live-frame {
      cursor: pointer;
      box-shadow: 0 0 0 1px var(--accent), 0 8px 28px rgba(0, 0, 0, 0.55);
    }
    img.live-frame {
      max-width: 100%;
      max-height: 100%;
      width: auto;
      height: auto;
      display: none;
      border-radius: 4px;
      background: #000;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
    }
    .placeholder {
      text-align: center;
      color: var(--muted);
      max-width: 340px;
      line-height: 1.5;
    }
    .toast {
      position: absolute;
      bottom: 12px;
      left: 50%;
      transform: translateX(-50%);
      background: rgba(21, 25, 35, 0.94);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 6px 12px;
      border-radius: 6px;
      font-size: 12px;
      display: none;
      pointer-events: none;
    }
  </style>
</head>
<body>
  <header class="toolbar">
    <button type="button" class="btn" id="btn-back" title="Back">&#8592;</button>
    <button type="button" class="btn" id="btn-forward" title="Forward">&#8594;</button>
    <button type="button" class="btn" id="btn-reload" title="Reload">&#8635;</button>
    <form class="url-form" id="url-form">
      <input class="url-input" id="url-input" type="text" placeholder="https://…" autocomplete="off" spellcheck="false" />
      <button type="submit" class="btn">Go</button>
    </form>
    <span class="badge" id="status-badge"><span class="dot"></span><span id="status-text">Waiting for browser…</span></span>
    <button type="button" class="btn active" id="btn-takeover" aria-pressed="true">Interactive Takeover</button>
  </header>

  <main class="stage takeover-on" id="stage" tabindex="0">
    <img class="live-frame" id="frame" alt="Live agent browser viewport" draggable="false" />
    <div class="placeholder" id="placeholder">Waiting for the agent browser to render a page…</div>
    <div class="toast" id="toast"></div>
  </main>

  <script>
    (function () {
      const STREAM_URL = ${JSON.stringify(streamPath)};
      const INPUT_URL = ${JSON.stringify(inputPath)};

      const frameEl = document.getElementById("frame");
      const stageEl = document.getElementById("stage");
      const placeholderEl = document.getElementById("placeholder");
      const urlForm = document.getElementById("url-form");
      const urlInput = document.getElementById("url-input");
      const statusBadge = document.getElementById("status-badge");
      const statusText = document.getElementById("status-text");
      const takeoverBtn = document.getElementById("btn-takeover");
      const toastEl = document.getElementById("toast");

      let takeover = true;
      let frameWidth = 1280;
      let frameHeight = 800;
      let toastTimer = null;

      function showToast(msg) {
        toastEl.textContent = msg;
        toastEl.style.display = "block";
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.style.display = "none"; }, 2600);
      }

      function setStatus(state, label) {
        statusBadge.className = "badge " + (state || "");
        statusText.textContent = label || "Waiting for browser…";
      }

      async function sendInput(payload) {
        try {
          const res = await fetch(INPUT_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: "same-origin",
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showToast(err.error || "Action failed (" + res.status + ")");
          }
        } catch (err) {
          showToast("Connection error sending input");
        }
      }

      function mapPoint(clientX, clientY) {
        const rect = frameEl.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const rx = (clientX - rect.left) / rect.width;
        const ry = (clientY - rect.top) / rect.height;
        if (rx < 0 || rx > 1 || ry < 0 || ry > 1) return null;
        return {
          x: Math.round(rx * frameWidth),
          y: Math.round(ry * frameHeight),
        };
      }

      takeoverBtn.addEventListener("click", () => {
        takeover = !takeover;
        takeoverBtn.classList.toggle("active", takeover);
        takeoverBtn.setAttribute("aria-pressed", String(takeover));
        stageEl.classList.toggle("takeover-on", takeover);
        showToast(takeover ? "Interactive Takeover enabled" : "View-only mode");
      });

      document.getElementById("btn-back").addEventListener("click", () => void sendInput({ type: "back" }));
      document.getElementById("btn-forward").addEventListener("click", () => void sendInput({ type: "forward" }));
      document.getElementById("btn-reload").addEventListener("click", () => void sendInput({ type: "reload" }));

      urlForm.addEventListener("submit", (e) => {
        e.preventDefault();
        let target = urlInput.value.trim();
        if (!target) return;
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) target = "https://" + target;
        void sendInput({ type: "navigate", url: target });
        stageEl.focus();
      });

      frameEl.addEventListener("mousedown", (e) => {
        if (!takeover) return;
        e.preventDefault();
        stageEl.focus();
        const pt = mapPoint(e.clientX, e.clientY);
        if (!pt) return;
        const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
        void sendInput({ type: "click", x: pt.x, y: pt.y, button });
      });

      frameEl.addEventListener("contextmenu", (e) => {
        if (takeover) e.preventDefault();
      });

      let lastWheel = 0;
      frameEl.addEventListener("wheel", (e) => {
        if (!takeover) return;
        e.preventDefault();
        const now = Date.now();
        if (now - lastWheel < 50) return;
        lastWheel = now;
        const pt = mapPoint(e.clientX, e.clientY);
        if (!pt) return;
        void sendInput({ type: "wheel", x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY });
      }, { passive: false });

      stageEl.addEventListener("keydown", (e) => {
        if (!takeover || document.activeElement === urlInput) return;
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        e.preventDefault();
        if (e.key.length === 1) {
          void sendInput({ type: "type", text: e.key });
        } else {
          void sendInput({ type: "key", key: e.key, code: e.code, keyCode: e.keyCode || undefined });
        }
      });

      const es = new EventSource(STREAM_URL);
      es.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.width) frameWidth = data.width;
          if (data.height) frameHeight = data.height;
          if (data.image) {
            frameEl.src = "data:image/jpeg;base64," + data.image;
            frameEl.style.display = "block";
            placeholderEl.style.display = "none";
          }
          if (data.url && document.activeElement !== urlInput) {
            urlInput.value = data.url;
          }
          if (data.title) {
            document.title = data.title + " — Live Agent Browser";
          }
          setStatus("live", "Live");
        } catch {}
      };
      es.addEventListener("status", (event) => {
        try {
          const data = JSON.parse(event.data);
          setStatus(data.state, data.message || (data.state === "live" ? "Live" : "Waiting for browser…"));
          if (data.state === "ended") {
            placeholderEl.textContent = "Browser session ended.";
            es.close();
          }
        } catch {}
      });
      es.onerror = () => {
        setStatus("waiting", "Waiting for browser…");
      };
    })();
  </script>
</body>
</html>`;
  }

  async handleHttpRequest(req, res, { taskId, action, title = null, body = undefined } = {}) {
    try {
      if (action === "view") {
        const info = this.getTaskInfo(taskId);
        const html = this.renderViewerHtml(taskId, { title: title || info.targetLabel || "Live Agent Browser" });
        const buf = Buffer.from(html, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": buf.length,
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
        });
        res.end(buf);
        return;
      }

      if (action === "stream") {
        this.startStream(taskId, res, req);
        return;
      }

      if (action === "status") {
        writeJson(res, 200, this.getTaskInfo(taskId));
        return;
      }

      if (action === "input") {
        const payload = body !== undefined ? body : await readJsonBody(req);
        const result = await this.sendInput(taskId, payload);
        writeJson(res, 200, result);
        return;
      }

      writeJson(res, 404, { error: `Unknown live browser action: ${action}`, code: "UNKNOWN_ACTION" });
    } catch (error) {
      writeJson(res, error?.statusCode ?? 400, {
        error: error?.message ?? "Live browser viewer error",
        code: error?.code ?? "LIVE_BROWSER_ERROR",
      });
    }
  }
}

export default LiveBrowserViewer;
