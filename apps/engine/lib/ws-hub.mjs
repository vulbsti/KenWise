import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { acceptWebSocket, rejectUpgrade } from "./ws-codec.mjs";

const PROTOCOL_VERSION = "1.0.0";
const DEFAULT_TICKET_TTL_MS = 30_000;
const DEFAULT_RING_BUFFER_SIZE = 2000;
const SAFE_CONVERSATION_RE = /^(\*|[A-Za-z0-9._:-]{1,128})$/;
const SAFE_NODE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const TICKET_RE = /^kwt_([A-Za-z0-9_-]{6,64})\.([A-Za-z0-9_-]{16,128})$/;
const NODE_TOKEN_RE = /^kwn_([A-Za-z0-9._:-]{1,64})\.[A-Za-z0-9_-]+$/;

function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function constantTimeHexEqual(aHex, bHex) {
  const a = Buffer.from(String(aHex), "utf8");
  const b = Buffer.from(String(bHex), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractBearer(req) {
  return /^Bearer\s+(\S+)$/i.exec(String(req?.headers?.authorization ?? ""))?.[1] ?? null;
}

function parseNodeIdFromToken(token) {
  const match = NODE_TOKEN_RE.exec(String(token ?? "").trim());
  return match ? match[1] : null;
}

function parseNonNegativeInt(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (!/^\d+$/.test(String(raw))) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export class WebSocketTicketStore {
  constructor({ ttlMs = DEFAULT_TICKET_TTL_MS, maxTickets = 2000, clock = () => Date.now() } = {}) {
    this.defaultTtlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_TICKET_TTL_MS);
    this.maxTickets = Math.max(16, Number(maxTickets) || 2000);
    this.clock = clock;
    this._tickets = new Map();
  }

  get size() {
    this.prune();
    return this._tickets.size;
  }

  prune() {
    const now = this.clock();
    for (const [id, entry] of this._tickets) {
      if (entry.expiresAt <= now) this._tickets.delete(id);
    }
  }

  issue({
    subject = "client",
    kind = "client",
    conversationId = null,
    nodeId = null,
    scopes = [],
    ttlMs = this.defaultTtlMs,
  } = {}) {
    if (kind !== "client" && kind !== "node") {
      throw new Error(`Invalid ticket kind "${kind}" (expected "client" or "node")`);
    }
    if (kind === "node" && (!nodeId || !SAFE_NODE_ID_RE.test(String(nodeId)))) {
      throw new Error("A valid nodeId is required for node tickets");
    }
    this.prune();
    while (this._tickets.size >= this.maxTickets) {
      const oldestKey = this._tickets.keys().next().value;
      if (oldestKey === undefined) break;
      this._tickets.delete(oldestKey);
    }

    const ttl = Math.max(1_000, Math.min(5 * 60_000, Number(ttlMs) || this.defaultTtlMs));
    const id = randomBytes(9).toString("base64url");
    const secret = randomBytes(24).toString("base64url");
    const ticket = `kwt_${id}.${secret}`;
    const issuedAt = this.clock();
    const expiresAt = issuedAt + ttl;

    this._tickets.set(id, {
      id,
      hash: sha256Hex(ticket),
      subject: String(subject || kind),
      kind,
      conversationId: conversationId ? String(conversationId) : null,
      nodeId: nodeId ? String(nodeId) : null,
      scopes: Array.isArray(scopes) ? scopes.map(String) : [],
      issuedAt,
      expiresAt,
    });

    return {
      ticket,
      kind,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlMs: ttl,
    };
  }

  consume(rawTicket) {
    const match = TICKET_RE.exec(String(rawTicket ?? "").trim());
    if (!match) return null;
    const id = match[1];
    const entry = this._tickets.get(id);
    if (!entry) return null;

    const now = this.clock();
    if (entry.expiresAt <= now) {
      this._tickets.delete(id);
      return null;
    }

    const givenHash = sha256Hex(String(rawTicket).trim());
    if (!constantTimeHexEqual(entry.hash, givenHash)) {
      return null;
    }

    // Atomic single-use deletion on verified match.
    this._tickets.delete(id);
    return {
      subject: entry.subject,
      kind: entry.kind,
      conversationId: entry.conversationId,
      nodeId: entry.nodeId,
      scopes: entry.scopes,
      issuedAt: new Date(entry.issuedAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
    };
  }
}

export function environmentDiscoveryPayload({
  environmentId = "kenwise-local",
  name = "KenWise Engine",
  place = "local",
  version = "0.1.0",
  relayUrl = null,
  protocolVersion = PROTOCOL_VERSION,
} = {}) {
  const cleanRelay = relayUrl ? String(relayUrl).trim() : null;
  return {
    environmentId: String(environmentId),
    name: String(name),
    place: String(place),
    version: String(version),
    protocolVersion: String(protocolVersion),
    wsPath: "/ws/v1",
    nodeWsPath: "/ws/node/v1",
    relayUrl: cleanRelay,
    transports: {
      ws: "/ws/v1",
      nodeWs: "/ws/node/v1",
      sse: "/api/assistant/stream",
      mcp: "/mcp/v1",
      ticket: "/api/auth/websocket-ticket",
    },
    capabilities: [
      "ws_v1",
      "node_ws_v1",
      "rpc",
      "seq_replay",
      ...(cleanRelay ? ["e2e_relay"] : []),
    ],
    serverTime: new Date().toISOString(),
  };
}

export class KenWiseWsHub {
  constructor({
    environmentId = "kenwise-local",
    tickets = new WebSocketTicketStore(),
    authenticateClient = null,
    authenticateNode = null,
    nodeManager = null,
    approvals = null,
    getSnapshot = null,
    replaySince = null,
    rpcHandlers = {},
    onNodeHeartbeat = null,
    onNodeTaskResult = null,
    onNodeApproval = null,
    checkOrigin = null,
    ringBufferSize = DEFAULT_RING_BUFFER_SIZE,
    pingIntervalMs = 25_000,
    maxMissedPongs = 2,
    maxPayloadBytes = 4 * 1024 * 1024,
    protocolVersion = PROTOCOL_VERSION,
  } = {}) {
    this.environmentId = String(environmentId);
    this.tickets = tickets;
    this.authenticateClient = authenticateClient;
    this.authenticateNode = authenticateNode;
    this.nodeManager = nodeManager;
    this.approvals = approvals;
    this.getSnapshot = getSnapshot;
    this.replaySince = replaySince;
    this.onNodeHeartbeat = onNodeHeartbeat;
    this.onNodeTaskResult = onNodeTaskResult;
    this.onNodeApproval = onNodeApproval;
    this.checkOrigin = checkOrigin;
    this.ringBufferSize = Math.max(16, Number(ringBufferSize) || DEFAULT_RING_BUFFER_SIZE);
    this.pingIntervalMs = Number(pingIntervalMs ?? 25_000);
    this.maxMissedPongs = Math.max(1, Number(maxMissedPongs) || 2);
    this.maxPayloadBytes = Math.max(1024, Number(maxPayloadBytes) || 4 * 1024 * 1024);
    this.protocolVersion = String(protocolVersion);

    this._seq = 0;
    this._ring = [];
    this._clients = new Set();
    this._nodes = new Map(); // nodeId -> WsConnection
    this._rpcHandlers = new Map();
    if (rpcHandlers && typeof rpcHandlers === "object") {
      this.registerRpcHandlers(rpcHandlers);
    }
  }

  get latestSeq() {
    return this._seq;
  }

  registerRpc(method, handler) {
    if (typeof handler !== "function") {
      throw new Error(`RPC handler for "${method}" must be a function`);
    }
    this._rpcHandlers.set(String(method), handler);
    return this;
  }

  registerRpcHandlers(handlers) {
    for (const [method, fn] of Object.entries(handlers ?? {})) {
      if (typeof fn === "function") this._rpcHandlers.set(method, fn);
    }
    return this;
  }

  stats() {
    return {
      clients: this._clients.size,
      nodes: this._nodes.size,
      latestSeq: this._seq,
      bufferedEvents: this._ring.length,
    };
  }

  activeConversations() {
    const ids = new Set();
    for (const client of this._clients) {
      if (client.conversationId) ids.add(client.conversationId);
    }
    return ids;
  }

  isNodeConnected(nodeId) {
    return Boolean(this._nodes.get(nodeId)?.isOpen);
  }

  attach(httpServer) {
    const onUpgrade = (req, socket, head) => {
      void this.handleUpgrade(req, socket, head).then((handled) => {
        if (!handled) rejectUpgrade(socket, 404, "WebSocket route not found");
      }).catch((err) => {
        rejectUpgrade(socket, err?.statusCode || 500, err?.message || "WebSocket upgrade error");
      });
    };
    httpServer.on("upgrade", onUpgrade);
    return () => {
      httpServer.off("upgrade", onUpgrade);
    };
  }

  async handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      rejectUpgrade(socket, 400, "Invalid request URL");
      return true;
    }

    if (url.pathname === "/ws/v1") {
      await this._handleClientUpgrade(req, socket, head, url);
      return true;
    }
    if (url.pathname === "/ws/node/v1") {
      await this._handleNodeUpgrade(req, socket, head, url);
      return true;
    }
    return false;
  }

  _matchesConversation(clientConv, eventConv) {
    return !eventConv || eventConv === "*" || clientConv === "*" || clientConv === eventConv;
  }

  broadcastEvent(type, data, { conversationId = "*" } = {}) {
    this._seq += 1;
    const envelope = {
      seq: this._seq,
      type: String(type),
      conversationId: String(conversationId || "*"),
      at: new Date().toISOString(),
      data,
    };
    this._ring.push(envelope);
    if (this._ring.length > this.ringBufferSize) {
      this._ring.splice(0, this._ring.length - this.ringBufferSize);
    }

    for (const client of this._clients) {
      if (!client.conn.isOpen) continue;
      if (!this._matchesConversation(client.conversationId, envelope.conversationId)) continue;
      if (client.initializing) {
        client.pendingLive.push(envelope);
      } else {
        client.conn.sendJson(envelope);
      }
    }
    return envelope;
  }

  broadcastDelta(deltaEvent, { conversationId = null } = {}) {
    const conv = conversationId ?? deltaEvent?.conversationId ?? "*";
    return this.broadcastEvent("assistant_delta", deltaEvent, { conversationId: conv });
  }

  broadcastToolStatus(toolEvent, { conversationId = null } = {}) {
    const conv = conversationId ?? toolEvent?.conversationId ?? "*";
    return this.broadcastEvent("tool_status", toolEvent, { conversationId: conv });
  }

  broadcastActionCard(card, { conversationId = "*" } = {}) {
    const conv = conversationId ?? card?.conversationId ?? "*";
    return this.broadcastEvent("action_card", { card }, { conversationId: conv });
  }

  broadcastChange(data, { conversationId = "default" } = {}) {
    return this.broadcastEvent("change", data, { conversationId });
  }

  async _collectReplay(afterSeq, conversationId, ctx) {
    const bySeq = new Map();

    if (this.replaySince) {
      const persisted = await this.replaySince(afterSeq, conversationId, ctx);
      if (Array.isArray(persisted)) {
        for (const item of persisted) {
          if (!item || typeof item.seq !== "number" || item.seq <= afterSeq) continue;
          const evConv = item.conversationId ?? "*";
          if (!this._matchesConversation(conversationId, evConv)) continue;
          bySeq.set(item.seq, {
            seq: item.seq,
            type: item.type || "event",
            conversationId: evConv,
            at: item.at || new Date().toISOString(),
            data: item.data,
          });
        }
      }
    }

    for (const ev of this._ring) {
      if (ev.seq <= afterSeq) continue;
      if (!this._matchesConversation(conversationId, ev.conversationId)) continue;
      bySeq.set(ev.seq, ev);
    }

    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  async _handleClientUpgrade(req, socket, head, url) {
    if (this.checkOrigin) {
      const rejection = this.checkOrigin(req);
      if (rejection) {
        rejectUpgrade(socket, 403, rejection);
        return;
      }
    }

    let auth = null;
    const rawTicket = url.searchParams.get("ticket");
    if (rawTicket !== null) {
      const consumed = this.tickets.consume(rawTicket);
      if (!consumed || consumed.kind !== "client") {
        rejectUpgrade(socket, 401, "Invalid or expired WebSocket ticket");
        return;
      }
      auth = consumed;
    } else if (this.authenticateClient) {
      auth = await this.authenticateClient(req, url);
    }

    if (!auth) {
      rejectUpgrade(socket, 401, "Authentication required for /ws/v1");
      return;
    }

    const conversationId = String(url.searchParams.get("conversationId") || auth.conversationId || "default");
    if (!SAFE_CONVERSATION_RE.test(conversationId)) {
      rejectUpgrade(socket, 400, "Invalid conversationId");
      return;
    }

    const afterSeqParam = url.searchParams.get("afterSeq");
    const afterSeq = parseNonNegativeInt(afterSeqParam);
    if (afterSeqParam !== null && afterSeq === null) {
      rejectUpgrade(socket, 400, "afterSeq must be a non-negative integer");
      return;
    }

    let conn;
    try {
      conn = acceptWebSocket(req, socket, head, {
        maxPayloadBytes: this.maxPayloadBytes,
        pingIntervalMs: this.pingIntervalMs,
        maxMissedPongs: this.maxMissedPongs,
      });
    } catch {
      return;
    }

    const client = {
      conn,
      auth,
      conversationId,
      initializing: true,
      pendingLive: [],
    };
    this._clients.add(client);

    const ctx = {
      auth,
      conversationId: () => client.conversationId,
      conn,
      environmentId: this.environmentId,
    };

    conn.on("close", () => {
      this._clients.delete(client);
    });
    conn.on("error", () => {
      this._clients.delete(client);
    });

    conn.on("json", (msg) => {
      void this._handleClientMessage(client, msg, ctx);
    });

    // 1. Hello frame
    conn.sendJson({
      type: "hello",
      protocolVersion: this.protocolVersion,
      environmentId: this.environmentId,
      conversationId: client.conversationId,
      serverTime: new Date().toISOString(),
      latestSeq: this._seq,
    });

    // 2. Replay missed events (if afterSeq specified) & initial snapshot
    try {
      let lastDeliveredSeq = afterSeq ?? 0;
      if (afterSeq !== null) {
        const missed = await this._collectReplay(afterSeq, client.conversationId, ctx);
        for (const ev of missed) {
          if (!conn.isOpen) return;
          conn.sendJson(ev);
          if (ev.seq > lastDeliveredSeq) lastDeliveredSeq = ev.seq;
        }
      }

      if (this.getSnapshot && conn.isOpen) {
        const snap = await this.getSnapshot(client.conversationId, ctx);
        if (conn.isOpen && snap !== undefined && snap !== null) {
          const snapSeq = typeof snap.seq === "number" ? snap.seq : this._seq;
          const snapData = Object.prototype.hasOwnProperty.call(snap, "data") ? snap.data : snap;
          conn.sendJson({
            type: "snapshot",
            seq: Math.max(snapSeq, this._seq),
            conversationId: client.conversationId,
            data: snapData,
          });
        }
      }

      // 3. Flush any live events buffered during async replay/snapshot without duplicates
      client.initializing = false;
      const queued = client.pendingLive;
      client.pendingLive = [];
      for (const ev of queued) {
        if (!conn.isOpen) break;
        if (afterSeq !== null && ev.seq <= lastDeliveredSeq) continue;
        conn.sendJson(ev);
      }
    } catch (err) {
      client.initializing = false;
      client.pendingLive = [];
      if (conn.isOpen) {
        conn.sendJson({
          type: "error",
          code: err?.code || "INIT_ERROR",
          message: err?.message || "Failed to initialize stream",
        });
      }
    }
  }

  async _handleClientMessage(client, msg, ctx) {
    if (!msg || typeof msg !== "object") return;
    const { conn } = client;

    if (msg.type === "ping") {
      conn.sendJson({ type: "pong", id: msg.id ?? null, serverTime: new Date().toISOString() });
      return;
    }

    if (msg.type === "resume") {
      const nextConv = msg.conversationId ? String(msg.conversationId) : client.conversationId;
      if (!SAFE_CONVERSATION_RE.test(nextConv)) {
        conn.sendJson({ type: "error", code: "INVALID_CONVERSATION", message: "Invalid conversationId" });
        return;
      }
      client.conversationId = nextConv;
      const afterSeq = parseNonNegativeInt(msg.afterSeq);
      let replayedCount = 0;
      if (afterSeq !== null) {
        const missed = await this._collectReplay(afterSeq, client.conversationId, ctx);
        for (const ev of missed) {
          if (!conn.isOpen) return;
          conn.sendJson(ev);
          replayedCount += 1;
        }
      }
      if (conn.isOpen) {
        conn.sendJson({
          type: "resumed",
          conversationId: client.conversationId,
          afterSeq,
          replayedCount,
          latestSeq: this._seq,
        });
      }
      return;
    }

    if (msg.type === "subscribe") {
      const nextConv = String(msg.conversationId || "default");
      if (!SAFE_CONVERSATION_RE.test(nextConv)) {
        conn.sendJson({ type: "error", code: "INVALID_CONVERSATION", message: "Invalid conversationId" });
        return;
      }
      client.conversationId = nextConv;
      if (this.getSnapshot && conn.isOpen) {
        const snap = await this.getSnapshot(client.conversationId, ctx);
        if (conn.isOpen && snap !== undefined && snap !== null) {
          const snapSeq = typeof snap.seq === "number" ? snap.seq : this._seq;
          const snapData = Object.prototype.hasOwnProperty.call(snap, "data") ? snap.data : snap;
          conn.sendJson({
            type: "snapshot",
            seq: Math.max(snapSeq, this._seq),
            conversationId: client.conversationId,
            data: snapData,
          });
        }
      }
      return;
    }

    if (msg.type === "rpc") {
      const id = msg.id ?? null;
      const method = String(msg.method ?? "");
      const handler = this._rpcHandlers.get(method);
      if (!handler) {
        conn.sendJson({
          type: "rpc_result",
          id,
          ok: false,
          error: { code: "METHOD_NOT_FOUND", message: `Unknown RPC method: ${method}` },
        });
        return;
      }
      try {
        const result = await handler(msg.params ?? {}, {
          ...ctx,
          conversationId: client.conversationId,
        });
        if (conn.isOpen) {
          conn.sendJson({ type: "rpc_result", id, ok: true, result });
        }
      } catch (err) {
        if (conn.isOpen) {
          conn.sendJson({
            type: "rpc_result",
            id,
            ok: false,
            error: {
              code: err?.code || "RPC_ERROR",
              message: err?.message || "RPC execution failed",
            },
          });
        }
      }
    }
  }

  pushTaskToNode(nodeId, task) {
    const conn = this._nodes.get(nodeId);
    if (!conn || !conn.isOpen) return false;
    return conn.sendJson({ type: "task_dispatch", task });
  }

  _pushUniqueTasks(conn, tasks) {
    const seen = new Set();
    for (const task of tasks) {
      if (!task?.taskId || seen.has(task.taskId)) continue;
      seen.add(task.taskId);
      if (conn.isOpen) {
        conn.sendJson({ type: "task_dispatch", task });
      }
    }
  }

  async _handleNodeUpgrade(req, socket, head, url) {
    let nodeId = url.searchParams.get("nodeId");
    let authenticated = false;

    const rawTicket = url.searchParams.get("ticket");
    if (rawTicket !== null) {
      const consumed = this.tickets.consume(rawTicket);
      if (!consumed || consumed.kind !== "node") {
        rejectUpgrade(socket, 401, "Invalid or expired node ticket");
        return;
      }
      if (nodeId && consumed.nodeId && nodeId !== consumed.nodeId) {
        rejectUpgrade(socket, 403, "Ticket nodeId mismatch");
        return;
      }
      nodeId = consumed.nodeId || nodeId;
      authenticated = Boolean(nodeId);
    } else {
      const token = extractBearer(req);
      if (token) {
        const tokenNodeId = parseNodeIdFromToken(token);
        if (nodeId && tokenNodeId && nodeId !== tokenNodeId) {
          rejectUpgrade(socket, 403, "Node token does not match nodeId");
          return;
        }
        nodeId = nodeId || tokenNodeId;
        if (nodeId && this.nodeManager?.verifyNodeToken(nodeId, token)) {
          authenticated = true;
        } else if (this.authenticateNode) {
          const ok = await this.authenticateNode(req, { nodeId, token, url });
          if (ok) {
            if (typeof ok === "object" && ok.nodeId) nodeId = ok.nodeId;
            authenticated = true;
          }
        }
      }
    }

    if (!authenticated || !nodeId || !SAFE_NODE_ID_RE.test(nodeId)) {
      rejectUpgrade(socket, 401, "Node authentication required for /ws/node/v1");
      return;
    }

    let conn;
    try {
      conn = acceptWebSocket(req, socket, head, {
        maxPayloadBytes: this.maxPayloadBytes,
        pingIntervalMs: this.pingIntervalMs,
        maxMissedPongs: this.maxMissedPongs,
      });
    } catch {
      return;
    }

    // Replace any previous connection for this node before closing it so its close handler won't mark us offline.
    const previous = this._nodes.get(nodeId);
    this._nodes.set(nodeId, conn);
    if (previous && previous !== conn) {
      try { previous.close(1000, "Replaced by newer connection"); } catch {}
    }

    conn.on("close", () => {
      if (this._nodes.get(nodeId) === conn) {
        this._nodes.delete(nodeId);
        try {
          this.nodeManager?.markOffline(nodeId, { reason: "ws_disconnect" });
        } catch {}
      }
    });
    conn.on("error", () => {
      if (this._nodes.get(nodeId) === conn) {
        this._nodes.delete(nodeId);
        try {
          this.nodeManager?.markOffline(nodeId, { reason: "ws_disconnect" });
        } catch {}
      }
    });

    conn.on("json", (msg) => {
      void this._handleNodeMessage(nodeId, conn, msg);
    });

    conn.sendJson({
      type: "hello",
      protocolVersion: this.protocolVersion,
      environmentId: this.environmentId,
      nodeId,
      serverTime: new Date().toISOString(),
    });

    // Immediately register online state via heartbeat and push any resumed/dispatched/running tasks.
    if (this.nodeManager) {
      try {
        const beat = this.nodeManager.heartbeat(nodeId, {
          protocolVersion: url.searchParams.get("protocolVersion") || null,
          hostname: url.searchParams.get("hostname") || null,
          platform: url.searchParams.get("platform") || null,
        });
        const running = this.nodeManager.listTasks(nodeId, { status: "running" });
        this._pushUniqueTasks(conn, [
          ...(beat.resumedTasks ?? []),
          ...(beat.dispatchedTasks ?? []),
          ...running,
        ]);
      } catch {}
    }
  }

  async _handleNodeMessage(nodeId, conn, msg) {
    if (!msg || typeof msg !== "object") return;
    const id = msg.id ?? null;

    if (msg.type === "ping") {
      conn.sendJson({ type: "pong", id, serverTime: new Date().toISOString() });
      return;
    }

    if (msg.type === "heartbeat") {
      try {
        let beat = null;
        if (this.nodeManager) {
          beat = this.nodeManager.heartbeat(nodeId, {
            protocolVersion: msg.protocolVersion ?? null,
            hostname: msg.hostname ?? null,
            platform: msg.platform ?? null,
            capabilities: Array.isArray(msg.capabilities) ? msg.capabilities : null,
            grantedFolders: Array.isArray(msg.grantedFolders) ? msg.grantedFolders : null,
          });
        }
        if (this.onNodeHeartbeat) {
          await this.onNodeHeartbeat(nodeId, msg, beat);
        }
        if (conn.isOpen) {
          conn.sendJson({
            type: "heartbeat_ack",
            id,
            ok: true,
            node: beat?.node ?? null,
            serverTime: new Date().toISOString(),
          });
          if (beat) {
            this._pushUniqueTasks(conn, [
              ...(beat.resumedTasks ?? []),
              ...(beat.dispatchedTasks ?? []),
            ]);
          }
        }
      } catch (err) {
        if (conn.isOpen) {
          conn.sendJson({
            type: "heartbeat_ack",
            id,
            ok: false,
            error: { code: err?.code || "HEARTBEAT_ERROR", message: err?.message || "Heartbeat failed" },
          });
        }
      }
      return;
    }

    if (msg.type === "task_result") {
      try {
        let result;
        if (this.onNodeTaskResult) {
          result = await this.onNodeTaskResult(nodeId, msg);
        } else if (this.nodeManager) {
          result = this.nodeManager.completeTask(nodeId, msg.taskId, {
            status: msg.status ?? "completed",
            summary: msg.summary ?? null,
            output: msg.output ?? null,
            error: msg.error ?? null,
          });
        }
        if (conn.isOpen) {
          conn.sendJson({ type: "task_result_ack", id, taskId: msg.taskId, ok: true, result });
        }
      } catch (err) {
        if (conn.isOpen) {
          conn.sendJson({
            type: "task_result_ack",
            id,
            taskId: msg.taskId,
            ok: false,
            error: { code: err?.code || "TASK_RESULT_ERROR", message: err?.message || "Failed to record task result" },
          });
        }
      }
      return;
    }

    if (msg.type === "approval_propose") {
      try {
        const body = msg.approval && typeof msg.approval === "object" ? msg.approval : msg;
        let approval;
        if (this.onNodeApproval) {
          approval = await this.onNodeApproval(nodeId, body);
        } else if (this.approvals) {
          approval = this.approvals.propose({
            approvalId: body.approvalId,
            runId: body.runId ?? null,
            agentId: body.agentId ?? `node:${nodeId}`,
            tier: "tier1_confirm",
            kind: body.kind === "external_action" ? "external_action" : "node_file_patch",
            title: body.title,
            summary: body.summary,
            targetPath: body.targetPath ?? null,
            previewDiff: body.previewDiff ?? null,
            payload: { ...(body.payload ?? {}), nodeId },
            expiresAt: body.expiresAt ?? null,
          });
        } else {
          throw Object.assign(new Error("Approval handler not configured"), { code: "APPROVALS_UNAVAILABLE" });
        }
        if (conn.isOpen) {
          conn.sendJson({ type: "approval_propose_ack", id, ok: true, approval });
        }
      } catch (err) {
        if (conn.isOpen) {
          conn.sendJson({
            type: "approval_propose_ack",
            id,
            ok: false,
            error: { code: err?.code || "APPROVAL_ERROR", message: err?.message || "Failed to propose approval" },
          });
        }
      }
    }
  }

  closeAll(code = 1001, reason = "Server shutting down") {
    for (const client of [...this._clients]) {
      try { client.conn.close(code, reason); } catch {}
    }
    this._clients.clear();
    for (const [nodeId, conn] of [...this._nodes]) {
      this._nodes.delete(nodeId);
      try { conn.close(code, reason); } catch {}
    }
  }
}
