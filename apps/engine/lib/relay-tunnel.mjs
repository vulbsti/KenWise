import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomUUID,
} from "node:crypto";
import { EventEmitter } from "node:events";
import { connectWebSocket } from "./ws-codec.mjs";

const DIR_C2E = Buffer.from([0x43, 0x32, 0x45, 0x00]); // "C2E\0"
const DIR_E2C = Buffer.from([0x45, 0x32, 0x43, 0x00]); // "E2C\0"

function toWsBase(rawUrl) {
  const parsed = new URL(String(rawUrl));
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Unsupported relay URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function normalizeProxyPath(rawPath) {
  const p = String(rawPath ?? "/");
  if (!p.startsWith("/") || p.startsWith("//")) {
    throw new Error("Proxy path must start with a single '/'");
  }
  return p;
}

export class E2eChannel {
  constructor({ role, environmentId, sessionId = null } = {}) {
    if (role !== "client" && role !== "engine") {
      throw new Error(`E2eChannel role must be "client" or "engine", got "${role}"`);
    }
    if (!environmentId) {
      throw new Error("E2eChannel requires environmentId");
    }
    this.role = role;
    this.environmentId = String(environmentId);
    this.sessionId = sessionId ? String(sessionId) : null;

    const { publicKey, privateKey } = generateKeyPairSync("x25519");
    this._privateKey = privateKey;
    this._publicKeyDer = publicKey.export({ format: "der", type: "spki" });
    this.publicKeyBase64 = this._publicKeyDer.toString("base64url");

    this._ready = false;
    this._sendKey = null;
    this._recvKey = null;
    this._sendPrefix = role === "client" ? DIR_C2E : DIR_E2C;
    this._recvPrefix = role === "client" ? DIR_E2C : DIR_C2E;
    this._sendTag = role === "client" ? "c2e" : "e2c";
    this._recvTag = role === "client" ? "e2c" : "c2e";
    this._sendCounter = 1n;
    this._lastRecvCounter = 0n;
  }

  get isReady() {
    return this._ready;
  }

  completeHandshake({ sessionId = this.sessionId, peerPublicKey }) {
    if (!sessionId) throw new Error("sessionId is required to complete E2E handshake");
    if (!peerPublicKey) throw new Error("peerPublicKey is required to complete E2E handshake");
    this.sessionId = String(sessionId);

    const peerDer = Buffer.from(String(peerPublicKey), "base64url");
    const peerKeyObj = createPublicKey({ key: peerDer, format: "der", type: "spki" });
    if (peerKeyObj.asymmetricKeyType !== "x25519") {
      throw new Error("Peer public key must be X25519");
    }

    const sharedSecret = diffieHellman({ privateKey: this._privateKey, publicKey: peerKeyObj });
    const clientPub = this.role === "client" ? this.publicKeyBase64 : String(peerPublicKey);
    const enginePub = this.role === "engine" ? this.publicKeyBase64 : String(peerPublicKey);

    const salt = createHash("sha256")
      .update(`kenwise-relay-salt-v1|${this.environmentId}|${this.sessionId}`)
      .digest();
    const info = Buffer.from(
      `kenwise-relay-e2e-v1|env=${this.environmentId}|session=${this.sessionId}|c=${clientPub}|e=${enginePub}`,
      "utf8"
    );

    const derived = Buffer.from(hkdfSync("sha256", sharedSecret, salt, info, 64));
    const c2eKey = Buffer.from(derived.subarray(0, 32));
    const e2cKey = Buffer.from(derived.subarray(32, 64));

    this._sendKey = this.role === "client" ? c2eKey : e2cKey;
    this._recvKey = this.role === "client" ? e2cKey : c2eKey;
    this._ready = true;
    return this;
  }

  _aad(dirTag) {
    return Buffer.from(`${this.environmentId}|${this.sessionId}|${dirTag}`, "utf8");
  }

  encrypt(payload) {
    if (!this._ready) throw new Error("E2eChannel handshake not completed");
    const plaintext = Buffer.isBuffer(payload)
      ? payload
      : typeof payload === "string"
        ? Buffer.from(payload, "utf8")
        : Buffer.from(JSON.stringify(payload), "utf8");

    const counter = this._sendCounter;
    this._sendCounter += 1n;
    const nonce = Buffer.allocUnsafe(12);
    this._sendPrefix.copy(nonce, 0);
    nonce.writeBigUInt64BE(counter, 4);

    const cipher = createCipheriv("aes-256-gcm", this._sendKey, nonce);
    cipher.setAAD(this._aad(this._sendTag));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      nonce: nonce.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
      tag: tag.toString("base64url"),
    };
  }

  decrypt({ nonce, ciphertext, tag }) {
    if (!this._ready) throw new Error("E2eChannel handshake not completed");
    const nonceBuf = Buffer.from(String(nonce ?? ""), "base64url");
    const ctBuf = Buffer.from(String(ciphertext ?? ""), "base64url");
    const tagBuf = Buffer.from(String(tag ?? ""), "base64url");

    if (nonceBuf.length !== 12 || tagBuf.length !== 16) {
      throw new Error("Invalid encrypted frame parameters");
    }
    if (!nonceBuf.subarray(0, 4).equals(this._recvPrefix)) {
      throw new Error("Encrypted frame direction mismatch");
    }
    const counter = nonceBuf.readBigUInt64BE(4);
    if (counter <= this._lastRecvCounter) {
      throw new Error("Encrypted frame replay or out-of-order nonce detected");
    }

    const decipher = createDecipheriv("aes-256-gcm", this._recvKey, nonceBuf);
    decipher.setAAD(this._aad(this._recvTag));
    decipher.setAuthTag(tagBuf);
    const plaintext = Buffer.concat([decipher.update(ctBuf), decipher.final()]);

    // Advance replay window only after GCM authentication succeeds.
    this._lastRecvCounter = counter;
    return plaintext;
  }

  decryptJson(frame) {
    return JSON.parse(this.decrypt(frame).toString("utf8"));
  }
}

export class EngineRelayClient extends EventEmitter {
  constructor({
    relayUrl,
    environmentId,
    relayToken = "",
    localEngineUrl = null,
    onClientMessage = null,
    onHttpProxy = null,
    reconnectMinMs = 500,
    reconnectMaxMs = 15_000,
    pingIntervalMs = 20_000,
    connectTimeoutMs = 10_000,
    fetchImpl = fetch,
    log = () => {},
    logError = console.error,
  } = {}) {
    super();
    if (!relayUrl) throw new Error("EngineRelayClient requires relayUrl");
    if (!environmentId) throw new Error("EngineRelayClient requires environmentId");

    this.relayBase = toWsBase(relayUrl);
    this.environmentId = String(environmentId);
    this.relayToken = String(relayToken ?? "");
    this.localEngineUrl = localEngineUrl ? String(localEngineUrl).replace(/\/+$/, "") : null;
    this.onClientMessage = onClientMessage;
    this.onHttpProxy = onHttpProxy;
    this.reconnectMinMs = Math.max(100, Number(reconnectMinMs) || 500);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, Number(reconnectMaxMs) || 15_000);
    this.pingIntervalMs = Number(pingIntervalMs ?? 20_000);
    this.connectTimeoutMs = Number(connectTimeoutMs ?? 10_000);
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.logError = logError;

    this._identityChannel = new E2eChannel({ role: "engine", environmentId: this.environmentId });
    this._conn = null;
    this._sessions = new Map(); // sessionId -> { channel, localWs }
    this._stopped = false;
    this._retryMs = this.reconnectMinMs;
    this._retryTimer = null;
  }

  get isConnected() {
    return Boolean(this._conn?.isOpen);
  }

  get activeSessionCount() {
    return this._sessions.size;
  }

  async start({ waitForConnect = true } = {}) {
    this._stopped = false;
    if (waitForConnect) {
      await this._connectOnce();
      return { connected: true, environmentId: this.environmentId };
    }
    void this._connectLoop();
    return { connected: false, environmentId: this.environmentId };
  }

  async stop() {
    this._stopped = true;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    this._cleanupSessions();
    if (this._conn) {
      try { this._conn.close(1000, "Engine relay client stopping"); } catch {}
      this._conn = null;
    }
  }

  _cleanupSessions() {
    for (const [, session] of this._sessions) {
      if (session.localWs) {
        try { session.localWs.close(1001, "Relay tunnel closed"); } catch {}
      }
    }
    this._sessions.clear();
  }

  _scheduleReconnect() {
    if (this._stopped || this._retryTimer) return;
    const jitter = Math.round(this._retryMs * (0.8 + Math.random() * 0.4));
    this._retryMs = Math.min(this._retryMs * 2, this.reconnectMaxMs);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      void this._connectLoop();
    }, jitter);
    this._retryTimer.unref?.();
  }

  async _connectLoop() {
    if (this._stopped) return;
    try {
      await this._connectOnce();
    } catch (err) {
      if (!this._stopped) {
        this.logError(`[relay:${this.environmentId}] Connect failed: ${err.message}`);
        this._scheduleReconnect();
      }
    }
  }

  async _connectOnce() {
    const params = new URLSearchParams({
      envId: this.environmentId,
      pubKey: this._identityChannel.publicKeyBase64,
    });
    const url = `${this.relayBase}/relay/engine?${params.toString()}`;
    const headers = this.relayToken ? { Authorization: `Bearer ${this.relayToken}` } : {};

    const conn = await connectWebSocket(url, {
      headers,
      connectTimeoutMs: this.connectTimeoutMs,
      pingIntervalMs: this.pingIntervalMs,
    });

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        conn.close(1008, "Registration timeout");
        reject(new Error("Relay engine registration timed out"));
      }, this.connectTimeoutMs);
      timeout.unref?.();

      const onMsg = (msg) => {
        if (msg?.type === "registered") {
          clearTimeout(timeout);
          conn.off("json", onMsg);
          conn.off("close", onClose);
          resolve();
        }
      };
      const onClose = () => {
        clearTimeout(timeout);
        conn.off("json", onMsg);
        reject(new Error("Relay closed before registration completed"));
      };
      conn.on("json", onMsg);
      conn.once("close", onClose);
    });

    this._conn = conn;
    this._retryMs = this.reconnectMinMs;
    this.log(`[relay:${this.environmentId}] Tunnel registered with ${this.relayBase}`);
    this.emit("connected", { environmentId: this.environmentId });

    conn.on("json", (msg) => {
      void this._handleRelayFrame(msg);
    });
    conn.on("close", () => {
      if (this._conn === conn) {
        this._conn = null;
        this._cleanupSessions();
        this.emit("disconnected", { environmentId: this.environmentId });
        if (!this._stopped) this._scheduleReconnect();
      }
    });
    conn.on("error", () => {});
  }

  sendToSession(sessionId, payload) {
    const session = this._sessions.get(sessionId);
    if (!session || !this._conn?.isOpen) return false;
    const enc = session.channel.encrypt(payload);
    return this._conn.sendJson({
      type: "cipher",
      sessionId,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      tag: enc.tag,
    });
  }

  async _executeHttpProxy(reqPayload) {
    if (this.onHttpProxy) {
      return await this.onHttpProxy(reqPayload);
    }
    if (!this.localEngineUrl) {
      return { status: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "Local engine URL not configured" }) };
    }
    const cleanPath = normalizeProxyPath(reqPayload.path);
    const method = String(reqPayload.method || "GET").toUpperCase();
    const rawHeaders = reqPayload.headers && typeof reqPayload.headers === "object" ? reqPayload.headers : {};
    const forwardHeaders = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "content-length") continue;
      if (typeof v === "string") forwardHeaders[k] = v;
    }
    const body = reqPayload.bodyBase64
      ? Buffer.from(String(reqPayload.bodyBase64), "base64")
      : typeof reqPayload.body === "string"
        ? reqPayload.body
        : reqPayload.body !== undefined && reqPayload.body !== null
          ? JSON.stringify(reqPayload.body)
          : undefined;

    const res = await this.fetchImpl(`${this.localEngineUrl}${cleanPath}`, {
      method,
      headers: forwardHeaders,
      ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body } : {}),
    });
    const resBuf = Buffer.from(await res.arrayBuffer());
    const outHeaders = {};
    res.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === "transfer-encoding" || lower === "connection") return;
      outHeaders[key] = value;
    });
    return {
      status: res.status,
      headers: outHeaders,
      bodyBase64: resBuf.toString("base64"),
      body: resBuf.toString("utf8"),
    };
  }

  async _handleRelayFrame(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "session_open") {
      const { sessionId, clientPubKey } = msg;
      if (!sessionId || !clientPubKey) return;
      try {
        const channel = new E2eChannel({
          role: "engine",
          environmentId: this.environmentId,
          sessionId,
        });
        channel.completeHandshake({ sessionId, peerPublicKey: clientPubKey });
        this._sessions.set(sessionId, { channel, localWs: null });
        this._conn?.sendJson({
          type: "session_ready",
          sessionId,
          enginePubKey: channel.publicKeyBase64,
        });
        this.emit("session_open", { sessionId });
      } catch (err) {
        this._conn?.sendJson({ type: "session_close", sessionId, reason: err.message });
      }
      return;
    }

    if (msg.type === "session_close") {
      const session = this._sessions.get(msg.sessionId);
      if (session) {
        if (session.localWs) {
          try { session.localWs.close(1000, "Remote client closed"); } catch {}
        }
        this._sessions.delete(msg.sessionId);
        this.emit("session_close", { sessionId: msg.sessionId });
      }
      return;
    }

    if (msg.type === "http_proxy") {
      // Plaintext relay HTTP proxy (e.g. /.well-known/kenwise/environment or scoped /mcp/v1).
      try {
        const res = await this._executeHttpProxy(msg);
        this._conn?.sendJson({
          type: "http_proxy_response",
          requestId: msg.requestId,
          statusCode: res.status ?? 200,
          headers: res.headers ?? {},
          bodyBase64: res.bodyBase64 ?? Buffer.from(String(res.body ?? ""), "utf8").toString("base64"),
        });
      } catch (err) {
        this._conn?.sendJson({
          type: "http_proxy_response",
          requestId: msg.requestId,
          statusCode: 502,
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from(JSON.stringify({ error: err.message }), "utf8").toString("base64"),
        });
      }
      return;
    }

    if (msg.type === "cipher") {
      const session = this._sessions.get(msg.sessionId);
      if (!session) return;
      let inner;
      try {
        inner = session.channel.decryptJson(msg);
      } catch (err) {
        this.logError(`[relay:${this.environmentId}] Decrypt failed for session ${msg.sessionId}: ${err.message}`);
        this._sessions.delete(msg.sessionId);
        this._conn?.sendJson({ type: "session_close", sessionId: msg.sessionId, reason: "decrypt_failed" });
        return;
      }

      if (inner?.type === "http_proxy") {
        try {
          const res = await this._executeHttpProxy(inner);
          this.sendToSession(msg.sessionId, {
            type: "http_proxy_response",
            id: inner.id,
            status: res.status ?? 200,
            headers: res.headers ?? {},
            body: res.body,
            bodyBase64: res.bodyBase64,
          });
        } catch (err) {
          this.sendToSession(msg.sessionId, {
            type: "http_proxy_response",
            id: inner.id,
            status: 502,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ error: err.message }),
          });
        }
        return;
      }

      if (inner?.type === "ws_v1_open" && this.localEngineUrl && !this.onClientMessage) {
        try {
          const wsPath = normalizeProxyPath(inner.path || "/ws/v1");
          const localWsUrl = `${toWsBase(this.localEngineUrl)}${wsPath}`;
          const localWs = await connectWebSocket(localWsUrl, {
            headers: inner.headers && typeof inner.headers === "object" ? inner.headers : {},
            connectTimeoutMs: this.connectTimeoutMs,
          });
          session.localWs = localWs;
          localWs.on("json", (payload) => {
            this.sendToSession(msg.sessionId, { type: "ws_v1", payload });
          });
          localWs.on("close", ({ code, reason }) => {
            if (session.localWs === localWs) session.localWs = null;
            this.sendToSession(msg.sessionId, { type: "ws_v1_closed", code, reason });
          });
          this.sendToSession(msg.sessionId, { type: "ws_v1_opened", id: inner.id });
        } catch (err) {
          this.sendToSession(msg.sessionId, { type: "ws_v1_error", id: inner.id, error: err.message });
        }
        return;
      }

      if (inner?.type === "ws_v1" && session.localWs?.isOpen && !this.onClientMessage) {
        session.localWs.sendJson(inner.payload);
        return;
      }

      const helper = {
        sessionId: msg.sessionId,
        send: (replyObj) => this.sendToSession(msg.sessionId, replyObj),
      };
      if (this.onClientMessage) {
        try {
          await this.onClientMessage(inner, helper);
        } catch (err) {
          this.sendToSession(msg.sessionId, { type: "error", message: err.message });
        }
      } else {
        this.emit("message", inner, helper);
      }
    }
  }
}

export class RemoteRelayClient extends EventEmitter {
  constructor({
    relayUrl,
    environmentId,
    connectTimeoutMs = 10_000,
    handshakeTimeoutMs = 10_000,
    pingIntervalMs = 20_000,
  } = {}) {
    super();
    if (!relayUrl) throw new Error("RemoteRelayClient requires relayUrl");
    if (!environmentId) throw new Error("RemoteRelayClient requires environmentId");

    this.relayBase = toWsBase(relayUrl);
    this.environmentId = String(environmentId);
    this.connectTimeoutMs = Number(connectTimeoutMs ?? 10_000);
    this.handshakeTimeoutMs = Number(handshakeTimeoutMs ?? 10_000);
    this.pingIntervalMs = Number(pingIntervalMs ?? 20_000);

    this._channel = new E2eChannel({ role: "client", environmentId: this.environmentId });
    this._conn = null;
    this.sessionId = null;
    this._pendingHttp = new Map();
  }

  get isOpen() {
    return Boolean(this._conn?.isOpen && this._channel.isReady);
  }

  async connect() {
    const params = new URLSearchParams({
      envId: this.environmentId,
      pubKey: this._channel.publicKeyBase64,
    });
    const url = `${this.relayBase}/relay/client?${params.toString()}`;
    const conn = await connectWebSocket(url, {
      connectTimeoutMs: this.connectTimeoutMs,
      pingIntervalMs: this.pingIntervalMs,
    });

    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.close(1008, "Handshake timeout");
        reject(new Error("E2E relay handshake timed out"));
      }, this.handshakeTimeoutMs);
      timer.unref?.();

      const onMsg = (msg) => {
        if (msg?.type === "session_ready" && msg.sessionId && msg.enginePubKey) {
          clearTimeout(timer);
          conn.off("json", onMsg);
          conn.off("close", onClose);
          resolve(msg);
        } else if (msg?.type === "error" || msg?.type === "tunnel_closed") {
          clearTimeout(timer);
          conn.off("json", onMsg);
          conn.off("close", onClose);
          reject(new Error(msg.message || msg.reason || "Relay session failed"));
        }
      };
      const onClose = () => {
        clearTimeout(timer);
        conn.off("json", onMsg);
        reject(new Error("Relay connection closed during handshake"));
      };
      conn.on("json", onMsg);
      conn.once("close", onClose);
    });

    this._channel.completeHandshake({
      sessionId: ready.sessionId,
      peerPublicKey: ready.enginePubKey,
    });
    this.sessionId = ready.sessionId;
    this._conn = conn;

    conn.on("json", (msg) => {
      if (msg?.type === "cipher") {
        try {
          const plain = this._channel.decryptJson(msg);
          if (plain?.type === "http_proxy_response" && plain.id && this._pendingHttp.has(plain.id)) {
            const pending = this._pendingHttp.get(plain.id);
            this._pendingHttp.delete(plain.id);
            clearTimeout(pending.timer);
            pending.resolve(plain);
            return;
          }
          this.emit("message", plain);
        } catch (err) {
          this.emit("error", err);
          conn.close(1008, "Decryption failure");
        }
      } else if (msg?.type === "tunnel_closed" || msg?.type === "session_close") {
        conn.close(1001, msg.reason || "Tunnel closed");
      }
    });

    conn.on("close", (info) => {
      for (const [, pending] of this._pendingHttp) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Relay connection closed"));
      }
      this._pendingHttp.clear();
      this.emit("close", info);
    });
    conn.on("error", (err) => {
      if (this.listenerCount("error") > 0) this.emit("error", err);
    });

    return { sessionId: this.sessionId, environmentId: this.environmentId };
  }

  send(payload) {
    if (!this.isOpen) throw new Error("RemoteRelayClient is not connected");
    const enc = this._channel.encrypt(payload);
    return this._conn.sendJson({
      type: "cipher",
      sessionId: this.sessionId,
      nonce: enc.nonce,
      ciphertext: enc.ciphertext,
      tag: enc.tag,
    });
  }

  requestHttp({ method = "GET", path = "/", headers = {}, body = null, timeoutMs = 15_000 } = {}) {
    if (!this.isOpen) return Promise.reject(new Error("RemoteRelayClient is not connected"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingHttp.delete(id);
        reject(new Error(`Relay HTTP request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this._pendingHttp.set(id, { resolve, reject, timer });
      try {
        this.send({ type: "http_proxy", id, method, path, headers, body });
      } catch (err) {
        clearTimeout(timer);
        this._pendingHttp.delete(id);
        reject(err);
      }
    });
  }

  close(code = 1000, reason = "Client closing") {
    this._conn?.close(code, reason);
  }
}
