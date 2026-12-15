import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB DoS cap
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export const WS_OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

export function computeAcceptKey(secWebSocketKey) {
  return createHash("sha1")
    .update(`${String(secWebSocketKey).trim()}${WS_GUID}`)
    .digest("base64");
}

export function rejectUpgrade(socket, statusCode = 400, message = "Bad Request") {
  if (!socket || socket.destroyed) return;
  const reason = String(message || "Error").replace(/[\r\n]+/g, " ").slice(0, 200);
  const body = JSON.stringify({ error: reason });
  const response = [
    `HTTP/1.1 ${statusCode} ${http.STATUS_CODES[statusCode] || "Error"}`,
    "Content-Type: application/json; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
  try {
    socket.end(response);
  } catch {
    try { socket.destroy(); } catch {}
  }
}

export function encodeFrame(opcode, payloadBuf, { mask = false, fin = true } = {}) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf ?? "");
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  if (mask) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, offset);
    offset += 2;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), offset);
    offset += 8;
  }

  if (mask) {
    const maskKey = randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i] ^ maskKey[i & 3];
    }
  } else if (len > 0) {
    payload.copy(frame, offset);
  }

  return frame;
}

export class WsConnection extends EventEmitter {
  constructor(socket, {
    isClient = false,
    maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
    pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
    maxMissedPongs = DEFAULT_MAX_MISSED_PONGS,
    head = null,
    protocol = null,
  } = {}) {
    super();
    this.socket = socket;
    this.isClient = Boolean(isClient);
    this.maxPayloadBytes = Math.max(1024, Number(maxPayloadBytes) || DEFAULT_MAX_PAYLOAD_BYTES);
    this.pingIntervalMs = Number(pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.maxMissedPongs = Math.max(1, Number(maxMissedPongs) || DEFAULT_MAX_MISSED_PONGS);
    this.protocol = protocol;

    this._open = true;
    this._closing = false;
    this._closed = false;
    this._closeSent = false;
    this._closeCode = 1006;
    this._closeReason = "";
    this._closeTimer = null;
    this._pingTimer = null;
    this._missedPongs = 0;

    this._chunks = [];
    this._bufferedBytes = 0;
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;

    this._readingStarted = false;
    this._pendingHead = head && head.length ? Buffer.from(head) : null;

    socket.setNoDelay?.(true);
    socket.pause?.();

    this._onDataBound = (chunk) => this._onData(chunk);
    this._onErrorBound = (err) => this._onSocketError(err);
    this._onCloseBound = () => this._finalizeClose();
    this._onEndBound = () => {
      if (!this._closeSent && !this._closed) {
        this._finalizeClose(this._closeCode, this._closeReason);
      }
    };

    socket.on("error", this._onErrorBound);
    socket.on("close", this._onCloseBound);
    socket.on("end", this._onEndBound);

    // Defer reading until the caller has attached listeners synchronously after accept/connect.
    this.on("newListener", (eventName) => {
      if (!this._readingStarted && (eventName === "message" || eventName === "json" || eventName === "ping" || eventName === "pong")) {
        process.nextTick(() => this._startReading());
      }
    });
    const startTimer = setImmediate(() => this._startReading());
    startTimer.unref?.();

    if (this.pingIntervalMs > 0) {
      this._pingTimer = setInterval(() => {
        if (!this.isOpen) return;
        if (this._missedPongs >= this.maxMissedPongs) {
          this._closeCode = 1001;
          this._closeReason = "Ping timeout";
          this.terminate();
          return;
        }
        this._missedPongs += 1;
        this.ping();
      }, this.pingIntervalMs);
      this._pingTimer.unref?.();
    }
  }

  get isOpen() {
    return this._open && !this._closing && !this._closed && !this.socket.destroyed;
  }

  get readyState() {
    if (this._closed) return "closed";
    if (this._closing) return "closing";
    return "open";
  }

  get bufferedAmount() {
    return this.socket?.writableLength ?? 0;
  }

  _startReading() {
    if (this._readingStarted || this._closed) return;
    this._readingStarted = true;
    this.socket.on("data", this._onDataBound);
    if (this._pendingHead) {
      const head = this._pendingHead;
      this._pendingHead = null;
      this._onData(head);
    }
    if (!this._closed && !this.socket.destroyed) {
      this.socket.resume?.();
    }
  }

  _writeFrame(opcode, payload, options) {
    if (this._closed || this.socket.destroyed || !this.socket.writable) return false;
    const frame = encodeFrame(opcode, payload, { mask: this.isClient, ...options });
    try {
      return this.socket.write(frame);
    } catch (err) {
      this._onSocketError(err);
      return false;
    }
  }

  sendText(str) {
    if (!this.isOpen) return false;
    return this._writeFrame(WS_OPCODE.TEXT, Buffer.from(String(str ?? ""), "utf8"));
  }

  sendBinary(buf) {
    if (!this.isOpen) return false;
    const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    return this._writeFrame(WS_OPCODE.BINARY, payload);
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping(payload = Buffer.alloc(0)) {
    if (!this.isOpen) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    return this._writeFrame(WS_OPCODE.PING, buf.subarray(0, 125));
  }

  pong(payload = Buffer.alloc(0)) {
    if (this._closed || this.socket.destroyed) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    return this._writeFrame(WS_OPCODE.PONG, buf.subarray(0, 125));
  }

  waitForDrain() {
    if (!this.isOpen || this.socket.writableLength === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.socket.off("drain", done);
        this.socket.off("close", done);
        this.socket.off("error", done);
        resolve();
      };
      this.socket.once("drain", done);
      this.socket.once("close", done);
      this.socket.once("error", done);
    });
  }

  close(code = 1000, reason = "") {
    if (this._closed || this._closing) return;
    this._closing = true;
    this._open = false;
    const numericCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
    const reasonBuf = Buffer.from(String(reason ?? ""), "utf8").subarray(0, 123);
    this._closeCode = numericCode;
    this._closeReason = reasonBuf.toString("utf8");

    if (!this._closeSent && !this.socket.destroyed && this.socket.writable) {
      this._closeSent = true;
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(numericCode, 0);
      reasonBuf.copy(body, 2);
      this._writeFrame(WS_OPCODE.CLOSE, body);
      try { this.socket.end(); } catch {}
    }

    this._closeTimer = setTimeout(() => {
      if (!this._closed) this.terminate();
    }, 1_500);
    this._closeTimer.unref?.();
  }

  terminate() {
    this._open = false;
    this._closing = true;
    try { this.socket.destroy(); } catch {}
    this._finalizeClose(this._closeCode, this._closeReason);
  }

  _protocolFail(code, reason) {
    const err = Object.assign(new Error(reason), { wsCode: code });
    this.close(code, reason);
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
  }

  _onSocketError(err) {
    if (this._closed) return;
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
    this.terminate();
  }

  _finalizeClose(code = this._closeCode, reason = this._closeReason) {
    if (this._closed) return;
    this._closed = true;
    this._open = false;
    this._closing = false;
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this.socket.off("data", this._onDataBound);
    this.socket.off("error", this._onErrorBound);
    this.socket.off("close", this._onCloseBound);
    this.socket.off("end", this._onEndBound);
    this._chunks = [];
    this._bufferedBytes = 0;
    this._fragChunks = [];
    this._fragBytes = 0;
    this.emit("close", { code, reason });
  }

  _consumeBytes(count) {
    if (count === 0) return Buffer.alloc(0);
    if (this._chunks.length === 1) {
      const only = this._chunks[0];
      if (only.length === count) {
        this._chunks.length = 0;
        this._bufferedBytes = 0;
        return only;
      }
      const out = only.subarray(0, count);
      this._chunks[0] = only.subarray(count);
      this._bufferedBytes -= count;
      return out;
    }
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    while (copied < count) {
      const head = this._chunks[0];
      const need = count - copied;
      if (head.length <= need) {
        head.copy(out, copied);
        copied += head.length;
        this._chunks.shift();
      } else {
        head.copy(out, copied, 0, need);
        this._chunks[0] = head.subarray(need);
        copied += need;
      }
    }
    this._bufferedBytes -= count;
    return out;
  }

  _peekBytes(count) {
    if (this._bufferedBytes < count) return null;
    if (this._chunks[0].length >= count) {
      return this._chunks[0].subarray(0, count);
    }
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    for (let i = 0; copied < count && i < this._chunks.length; i++) {
      const chunk = this._chunks[i];
      const take = Math.min(chunk.length, count - copied);
      chunk.copy(out, copied, 0, take);
      copied += take;
    }
    return out;
  }

  _onData(chunk) {
    if (this._closed || !chunk || !chunk.length) return;
    this._chunks.push(chunk);
    this._bufferedBytes += chunk.length;

    while (!this._closed && !this._closing && this._bufferedBytes >= 2) {
      const header = this._peekBytes(2);
      const b0 = header[0];
      const b1 = header[1];

      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this._protocolFail(1002, "Unsupported RSV bits");
        return;
      }

      if (!this.isClient && !masked) {
        this._protocolFail(1002, "Client frames must be masked");
        return;
      }
      if (this.isClient && masked) {
        this._protocolFail(1002, "Server frames must not be masked");
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || len7 > 125)) {
        this._protocolFail(1002, "Invalid control frame");
        return;
      }

      let extLenBytes = 0;
      if (len7 === 126) extLenBytes = 2;
      else if (len7 === 127) extLenBytes = 8;

      const maskBytes = masked ? 4 : 0;
      const totalHeaderBytes = 2 + extLenBytes + maskBytes;
      if (this._bufferedBytes < totalHeaderBytes) return;

      const fullHeader = this._peekBytes(totalHeaderBytes);
      let payloadLen = len7;
      if (len7 === 126) {
        payloadLen = fullHeader.readUInt16BE(2);
      } else if (len7 === 127) {
        const bigLen = fullHeader.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this._protocolFail(1009, `Payload exceeds maximum size of ${this.maxPayloadBytes} bytes`);
          return;
        }
        payloadLen = Number(bigLen);
      }

      if (payloadLen > this.maxPayloadBytes) {
        this._protocolFail(1009, `Payload exceeds maximum size of ${this.maxPayloadBytes} bytes`);
        return;
      }

      if (this._bufferedBytes < totalHeaderBytes + payloadLen) return;

      const hdr = this._consumeBytes(totalHeaderBytes);
      const payload = this._consumeBytes(payloadLen);

      if (masked) {
        const maskOffset = 2 + extLenBytes;
        const m0 = hdr[maskOffset];
        const m1 = hdr[maskOffset + 1];
        const m2 = hdr[maskOffset + 2];
        const m3 = hdr[maskOffset + 3];
        for (let i = 0; i < payload.length; i++) {
          const k = i & 3;
          payload[i] ^= k === 0 ? m0 : k === 1 ? m1 : k === 2 ? m2 : m3;
        }
      }

      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === WS_OPCODE.PING) {
      this.emit("ping", payload);
      if (!this._closing && !this._closed) {
        this.pong(payload);
      }
      return;
    }

    if (opcode === WS_OPCODE.PONG) {
      this._missedPongs = 0;
      this.emit("pong", payload);
      return;
    }

    if (opcode === WS_OPCODE.CLOSE) {
      let code = 1005;
      let reason = "";
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString("utf8");
      } else if (payload.length === 1) {
        this._protocolFail(1002, "Invalid close frame payload");
        return;
      }
      this._closeCode = code;
      this._closeReason = reason;
      if (!this._closeSent && !this.socket.destroyed && this.socket.writable) {
        this._closeSent = true;
        this._writeFrame(WS_OPCODE.CLOSE, payload.length >= 2 ? payload.subarray(0, 125) : Buffer.alloc(0));
      }
      this._closing = true;
      this._open = false;
      try { this.socket.end(); } catch {}
      this._finalizeClose(code, reason);
      return;
    }

    if (opcode === WS_OPCODE.TEXT || opcode === WS_OPCODE.BINARY) {
      if (this._fragOpcode !== null) {
        this._protocolFail(1002, "Unexpected new data frame while fragmented message is active");
        return;
      }
      if (fin) {
        this._dispatchMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragBytes = payload.length;
      }
      return;
    }

    if (opcode === WS_OPCODE.CONTINUATION) {
      if (this._fragOpcode === null) {
        this._protocolFail(1002, "Unexpected continuation frame");
        return;
      }
      this._fragBytes += payload.length;
      if (this._fragBytes > this.maxPayloadBytes) {
        this._protocolFail(1009, `Fragmented message exceeds maximum size of ${this.maxPayloadBytes} bytes`);
        return;
      }
      this._fragChunks.push(payload);
      if (fin) {
        const assembled = Buffer.concat(this._fragChunks, this._fragBytes);
        const op = this._fragOpcode;
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._dispatchMessage(op, assembled);
      }
      return;
    }

    this._protocolFail(1002, `Unsupported opcode ${opcode}`);
  }

  _dispatchMessage(opcode, payload) {
    if (opcode === WS_OPCODE.TEXT) {
      const text = payload.toString("utf8");
      this.emit("message", text, { isBinary: false });
      if (this.listenerCount("json") > 0) {
        try {
          const parsed = JSON.parse(text);
          this.emit("json", parsed, text);
        } catch {}
      }
      return;
    }
    this.emit("message", payload, { isBinary: true });
  }
}

export function acceptWebSocket(req, socket, head, {
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  maxMissedPongs = DEFAULT_MAX_MISSED_PONGS,
  protocol = null,
} = {}) {
  const upgrade = String(req?.headers?.upgrade ?? "").toLowerCase();
  const key = String(req?.headers?.["sec-websocket-key"] ?? "").trim();
  const version = String(req?.headers?.["sec-websocket-version"] ?? "").trim();

  if (upgrade !== "websocket" || !key || (version && version !== "13")) {
    rejectUpgrade(socket, 400, "Invalid WebSocket upgrade request");
    throw new Error("Invalid WebSocket upgrade request");
  }

  const acceptKey = computeAcceptKey(key);
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${acceptKey}`,
  ];
  if (protocol) {
    lines.push(`Sec-WebSocket-Protocol: ${String(protocol).replace(/[\r\n]+/g, "")}`);
  }
  lines.push("", "");

  socket.write(lines.join("\r\n"));
  return new WsConnection(socket, {
    isClient: false,
    maxPayloadBytes,
    pingIntervalMs,
    maxMissedPongs,
    head,
    protocol,
  });
}

export function connectWebSocket(rawUrl, {
  headers = {},
  protocols = [],
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  maxMissedPongs = DEFAULT_MAX_MISSED_PONGS,
  rejectUnauthorized = undefined,
} = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(String(rawUrl));
    } catch {
      reject(new Error(`Invalid WebSocket URL: ${rawUrl}`));
      return;
    }

    const isSecure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const isPlain = parsed.protocol === "ws:" || parsed.protocol === "http:";
    if (!isSecure && !isPlain) {
      reject(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`));
      return;
    }

    const key = randomBytes(16).toString("base64");
    const expectedAccept = computeAcceptKey(key);
    const reqHeaders = {
      ...headers,
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": key,
    };
    const protoList = Array.isArray(protocols) ? protocols.filter(Boolean) : protocols ? [String(protocols)] : [];
    if (protoList.length) {
      reqHeaders["Sec-WebSocket-Protocol"] = protoList.join(", ");
    }

    const transport = isSecure ? https : http;
    const reqOptions = {
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: reqHeaders,
      ...(isSecure && rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    };

    let settled = false;
    const req = transport.request(reqOptions);

    const timer = connectTimeoutMs > 0
      ? setTimeout(() => {
        if (settled) return;
        settled = true;
        req.destroy(new Error(`WebSocket connect timed out after ${connectTimeoutMs}ms`));
        reject(Object.assign(new Error(`WebSocket connect timed out after ${connectTimeoutMs}ms`), { code: "WS_CONNECT_TIMEOUT" }));
      }, connectTimeoutMs)
      : null;
    timer?.unref?.();

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    };

    req.on("error", (err) => {
      finishReject(err);
    });

    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => {
        if (chunks.length < 16) chunks.push(c);
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8").slice(0, 1024);
        const err = Object.assign(
          new Error(`WebSocket upgrade failed with HTTP ${res.statusCode}${body ? `: ${body}` : ""}`),
          { statusCode: res.statusCode, body }
        );
        finishReject(err);
      });
    });

    req.on("upgrade", (res, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch {}
        return;
      }
      settled = true;
      if (timer) clearTimeout(timer);

      const actualAccept = String(res.headers["sec-websocket-accept"] ?? "").trim();
      if (actualAccept !== expectedAccept) {
        try { socket.destroy(); } catch {}
        reject(new Error("Invalid Sec-WebSocket-Accept header from server"));
        return;
      }

      const negotiatedProtocol = res.headers["sec-websocket-protocol"] ?? null;
      const conn = new WsConnection(socket, {
        isClient: true,
        maxPayloadBytes,
        pingIntervalMs,
        maxMissedPongs,
        head,
        protocol: negotiatedProtocol,
      });
      resolve(conn);
    });

    req.end();
  });
}
