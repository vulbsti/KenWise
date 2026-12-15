#!/usr/bin/env node
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptWebSocket, rejectUpgrade } from "./lib/ws-codec.mjs";

const SAFE_ENV_ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const MAX_HTTP_PROXY_BODY = 2 * 1024 * 1024;
const HTTP_PROXY_TIMEOUT_MS = 15_000;

function tokenEqual(expected, given) {
  if (typeof expected !== "string" || typeof given !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractBearer(req) {
  return /^Bearer\s+(\S+)$/i.exec(String(req?.headers?.authorization ?? ""))?.[1] ?? null;
}

function jsonResponse(res, statusCode, body) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit = MAX_HTTP_PROXY_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createRelayServer({
  port = 0,
  host = "127.0.0.1",
  authToken = null,
  allowHttpProxy = true,
  pingIntervalMs = 25_000,
  maxPayloadBytes = 4 * 1024 * 1024,
  onFrame = null,
} = {}) {
  const startedAt = Date.now();
  const events = new EventEmitter();
  const tunnels = new Map(); // envId -> { envId, conn, pubKey, connectedAt, sessions: Set<sessionId> }
  const sessions = new Map(); // sessionId -> { sessionId, envId, clientConn, clientPubKey }
  const pendingHttp = new Map(); // requestId -> { resolve, reject, timer }

  function observeFrame(direction, envId, sessionId, rawText, parsed) {
    const info = { direction, envId, sessionId: sessionId ?? null, rawText, parsed };
    if (typeof onFrame === "function") {
      try { onFrame(info); } catch {}
    }
    if (events.listenerCount("frame") > 0) {
      events.emit("frame", info);
    }
  }

  const server = createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      return jsonResponse(res, 400, { error: "Invalid URL" });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return jsonResponse(res, 200, {
        ok: true,
        tunnels: tunnels.size,
        sessions: sessions.size,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      });
    }

    if (allowHttpProxy && url.pathname.startsWith("/relay/http/")) {
      const rest = url.pathname.slice("/relay/http/".length);
      const slashIdx = rest.indexOf("/");
      const envId = decodeURIComponent(slashIdx >= 0 ? rest.slice(0, slashIdx) : rest);
      const targetPath = (slashIdx >= 0 ? rest.slice(slashIdx) : "/") + url.search;

      if (!SAFE_ENV_ID_RE.test(envId)) {
        return jsonResponse(res, 400, { error: "Invalid environmentId" });
      }
      const tunnel = tunnels.get(envId);
      if (!tunnel || !tunnel.conn.isOpen) {
        return jsonResponse(res, 503, { error: "Environment tunnel offline" });
      }

      try {
        const bodyBuf = await readBody(req);
        const requestId = randomUUID();
        const forwardedHeaders = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") forwardedHeaders[k] = v;
        }
        const reply = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingHttp.delete(requestId);
            reject(Object.assign(new Error("Relay HTTP proxy timed out"), { statusCode: 504 }));
          }, HTTP_PROXY_TIMEOUT_MS);
          timer.unref?.();
          pendingHttp.set(requestId, { resolve, reject, timer });
          tunnel.conn.sendJson({
            type: "http_proxy",
            requestId,
            method: req.method,
            path: targetPath,
            headers: forwardedHeaders,
            ...(bodyBuf.length ? { bodyBase64: bodyBuf.toString("base64") } : {}),
          });
        });

        const outHeaders = { ...(reply.headers ?? {}) };
        delete outHeaders["transfer-encoding"];
        delete outHeaders["content-length"];
        const outBuf = reply.bodyBase64 ? Buffer.from(reply.bodyBase64, "base64") : Buffer.alloc(0);
        outHeaders["content-length"] = String(outBuf.length);
        res.writeHead(Number(reply.statusCode) || 200, outHeaders);
        return res.end(outBuf);
      } catch (err) {
        return jsonResponse(res, err?.statusCode || 502, { error: err?.message || "Relay proxy failed" });
      }
    }

    return jsonResponse(res, 404, { error: "Not found" });
  });

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      rejectUpgrade(socket, 400, "Invalid URL");
      return;
    }

    if (url.pathname === "/relay/engine") {
      handleEngineUpgrade(req, socket, head, url);
      return;
    }
    if (url.pathname === "/relay/client") {
      handleClientUpgrade(req, socket, head, url);
      return;
    }
    rejectUpgrade(socket, 404, "Relay WebSocket route not found");
  });

  function handleEngineUpgrade(req, socket, head, url) {
    const envId = String(url.searchParams.get("envId") ?? "").trim();
    const pubKey = String(url.searchParams.get("pubKey") ?? "").trim();
    const token = extractBearer(req) || url.searchParams.get("token") || "";

    if (!SAFE_ENV_ID_RE.test(envId)) {
      rejectUpgrade(socket, 400, "Valid envId is required");
      return;
    }
    if (authToken && !tokenEqual(String(authToken), String(token))) {
      rejectUpgrade(socket, 401, "Invalid relay token");
      return;
    }

    let conn;
    try {
      conn = acceptWebSocket(req, socket, head, { maxPayloadBytes, pingIntervalMs });
    } catch {
      return;
    }

    const previous = tunnels.get(envId);
    const tunnel = {
      envId,
      conn,
      pubKey: pubKey || null,
      connectedAt: new Date().toISOString(),
      sessions: new Set(),
    };
    tunnels.set(envId, tunnel);
    if (previous && previous.conn !== conn) {
      for (const sid of previous.sessions) {
        const s = sessions.get(sid);
        if (s) {
          sessions.delete(sid);
          try { s.clientConn.close(1001, "Engine tunnel replaced"); } catch {}
        }
      }
      try { previous.conn.close(1000, "Replaced by newer tunnel"); } catch {}
    }

    conn.sendJson({ type: "registered", envId, serverTime: new Date().toISOString() });

    conn.on("json", (msg, rawText) => {
      observeFrame("engine->relay", envId, msg?.sessionId, rawText, msg);
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "ping") {
        conn.sendJson({ type: "pong", serverTime: new Date().toISOString() });
        return;
      }

      if (msg.type === "http_proxy_response" && msg.requestId) {
        const pending = pendingHttp.get(msg.requestId);
        if (pending) {
          pendingHttp.delete(msg.requestId);
          clearTimeout(pending.timer);
          pending.resolve(msg);
        }
        return;
      }

      if (msg.type === "session_ready" && msg.sessionId && msg.enginePubKey) {
        const session = sessions.get(msg.sessionId);
        if (session && session.envId === envId && session.clientConn.isOpen) {
          session.clientConn.sendJson({
            type: "session_ready",
            sessionId: session.sessionId,
            envId,
            enginePubKey: msg.enginePubKey,
          });
        }
        return;
      }

      if (msg.type === "session_close" && msg.sessionId) {
        const session = sessions.get(msg.sessionId);
        if (session && session.envId === envId) {
          sessions.delete(msg.sessionId);
          tunnel.sessions.delete(msg.sessionId);
          try {
            session.clientConn.sendJson({ type: "session_close", sessionId: msg.sessionId, reason: msg.reason || "closed" });
            session.clientConn.close(1000, msg.reason || "Session closed");
          } catch {}
        }
        return;
      }

      if (msg.type === "cipher" && msg.sessionId) {
        // Strictly opaque forwarding: relay only forwards ciphertext, nonce, and GCM tag.
        const session = sessions.get(msg.sessionId);
        if (session && session.envId === envId && session.clientConn.isOpen) {
          const opaque = {
            type: "cipher",
            sessionId: msg.sessionId,
            nonce: msg.nonce,
            ciphertext: msg.ciphertext,
            tag: msg.tag,
          };
          observeFrame("relay->client", envId, msg.sessionId, JSON.stringify(opaque), opaque);
          session.clientConn.sendJson(opaque);
        }
      }
    });

    const cleanupTunnel = () => {
      if (tunnels.get(envId) !== tunnel) return;
      tunnels.delete(envId);
      for (const sid of tunnel.sessions) {
        const session = sessions.get(sid);
        if (session) {
          sessions.delete(sid);
          try {
            if (session.clientConn.isOpen) {
              session.clientConn.sendJson({ type: "tunnel_closed", envId, reason: "engine_disconnected" });
              session.clientConn.close(1001, "Engine disconnected");
            }
          } catch {}
        }
      }
      tunnel.sessions.clear();
    };

    conn.on("close", cleanupTunnel);
    conn.on("error", cleanupTunnel);
  }

  function handleClientUpgrade(req, socket, head, url) {
    const envId = String(url.searchParams.get("envId") ?? "").trim();
    const clientPubKey = String(url.searchParams.get("pubKey") ?? "").trim();

    if (!SAFE_ENV_ID_RE.test(envId)) {
      rejectUpgrade(socket, 400, "Valid envId is required");
      return;
    }
    if (!clientPubKey) {
      rejectUpgrade(socket, 400, "Client X25519 pubKey is required");
      return;
    }

    const tunnel = tunnels.get(envId);
    if (!tunnel || !tunnel.conn.isOpen) {
      rejectUpgrade(socket, 503, "Environment tunnel is offline");
      return;
    }

    let clientConn;
    try {
      clientConn = acceptWebSocket(req, socket, head, { maxPayloadBytes, pingIntervalMs });
    } catch {
      return;
    }

    const sessionId = randomUUID();
    const session = { sessionId, envId, clientConn, clientPubKey };
    sessions.set(sessionId, session);
    tunnel.sessions.add(sessionId);

    // Notify engine to derive per-session ephemeral X25519 keypair and respond with session_ready.
    tunnel.conn.sendJson({
      type: "session_open",
      sessionId,
      envId,
      clientPubKey,
    });

    clientConn.on("json", (msg, rawText) => {
      observeFrame("client->relay", envId, sessionId, rawText, msg);
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "ping") {
        clientConn.sendJson({ type: "pong", serverTime: new Date().toISOString() });
        return;
      }

      if (msg.type === "cipher") {
        const activeTunnel = tunnels.get(envId);
        if (!activeTunnel || !activeTunnel.conn.isOpen) {
          clientConn.close(1001, "Engine tunnel offline");
          return;
        }
        // Pin sessionId to this socket's authenticated session to prevent cross-session spoofing.
        const opaque = {
          type: "cipher",
          sessionId,
          nonce: msg.nonce,
          ciphertext: msg.ciphertext,
          tag: msg.tag,
        };
        observeFrame("relay->engine", envId, sessionId, JSON.stringify(opaque), opaque);
        activeTunnel.conn.sendJson(opaque);
      }
    });

    const cleanupClient = () => {
      if (!sessions.delete(sessionId)) return;
      tunnel.sessions.delete(sessionId);
      if (tunnel.conn.isOpen) {
        tunnel.conn.sendJson({ type: "session_close", sessionId });
      }
    };

    clientConn.on("close", cleanupClient);
    clientConn.on("error", cleanupClient);
  }

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    return {
      host,
      port: actualPort,
      url: `http://${host}:${actualPort}`,
      wsUrl: `ws://${host}:${actualPort}`,
    };
  }

  async function stop() {
    for (const [, pending] of pendingHttp) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Relay server stopping"));
    }
    pendingHttp.clear();
    for (const [, s] of sessions) {
      try { s.clientConn.close(1001, "Relay stopping"); } catch {}
    }
    sessions.clear();
    for (const [, t] of tunnels) {
      try { t.conn.close(1001, "Relay stopping"); } catch {}
    }
    tunnels.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  function stats() {
    return {
      tunnels: tunnels.size,
      sessions: sessions.size,
    };
  }

  return { server, start, stop, stats, events };
}

async function main() {
  const host = process.env.KENWISE_RELAY_HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.KENWISE_RELAY_PORT || 8787);
  const authToken = process.env.KENWISE_RELAY_TOKEN?.trim() || null;

  const relay = createRelayServer({ host, port, authToken });
  const info = await relay.start();
  console.log(`KenWise E2E Relay listening on ${info.wsUrl} (health: ${info.url}/health)`);

  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      await relay.stop();
      process.exit(0);
    });
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  void main();
}
