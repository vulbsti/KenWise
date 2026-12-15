import type {
  ActionCardRecord,
  AssistantDeltaEvent,
  ToolStatusEvent,
} from "../types/api";
import {
  KenWiseStreamClient,
  type StreamCallbacks,
  type StreamChangePayload,
  type StreamSnapshotPayload,
} from "./sse";

export type { StreamCallbacks, StreamChangePayload, StreamSnapshotPayload };

export interface KenWiseTransportOptions {
  baseUrl?: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  maxWsFailuresBeforeFallback?: number;
  rpcTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: number;
}

interface WsTicketResponse {
  ticket?: string;
  expiresAt?: string;
}

interface WsEnvelope {
  type?: string;
  seq?: number;
  id?: string;
  ok?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
  data?: unknown;
  latestSeq?: number;
}

const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;

export class KenWiseTransportClient {
  private readonly conversationId: string;
  private readonly callbacks: StreamCallbacks;
  private readonly baseUrl: string | null;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxWsFailuresBeforeFallback: number;
  private readonly defaultRpcTimeoutMs: number;

  private ws: WebSocket | null = null;
  private sseFallback: KenWiseStreamClient | null = null;
  private mode: "idle" | "ws" | "sse" = "idle";
  private closed = false;
  private lastSeq = 0;
  private retryMs = MIN_BACKOFF_MS;
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private pongTimer: number | null = null;
  private consecutiveWsFailures = 0;
  private openedOnceOnCurrentSocket = false;
  private rpcSeq = 0;
  private pendingRpc = new Map<string, PendingRpc>();

  constructor(
    conversationId: string,
    callbacks: StreamCallbacks,
    options: KenWiseTransportOptions = {}
  ) {
    this.conversationId = conversationId;
    this.callbacks = callbacks;
    this.baseUrl = options.baseUrl ? options.baseUrl.replace(/\/+$/, "") : null;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.maxWsFailuresBeforeFallback = options.maxWsFailuresBeforeFallback ?? 2;
    this.defaultRpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  }

  getTransportMode(): "idle" | "ws" | "sse" {
    return this.mode;
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  start(): void {
    this.closed = false;
    this.consecutiveWsFailures = 0;
    this.retryMs = MIN_BACKOFF_MS;
    void this.connectWs();
  }

  stop(): void {
    this.closed = true;
    this.clearTimers();
    this.rejectAllPendingRpc(new Error("Transport stopped"));
    if (this.ws) {
      try {
        this.ws.close(1000, "Client closing");
      } catch {}
      this.ws = null;
    }
    if (this.sseFallback) {
      this.sseFallback.stop();
      this.sseFallback = null;
    }
    this.mode = "idle";
  }

  callRpc<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultRpcTimeoutMs
  ): Promise<T> {
    if (this.mode !== "ws" || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WebSocket transport is not connected"));
    }
    const id = `rpc-${++this.rpcSeq}-${Date.now().toString(36)}`;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRpc.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.ws?.send(JSON.stringify({ type: "rpc", id, method, params }));
      } catch (err) {
        window.clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private rejectAllPendingRpc(err: Error): void {
    for (const [, pending] of this.pendingRpc) {
      window.clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRpc.clear();
  }

  private switchToSseFallback(): void {
    if (this.closed || this.sseFallback) return;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Falling back to SSE");
      } catch {}
      this.ws = null;
    }
    this.rejectAllPendingRpc(new Error("Switched to SSE fallback"));
    this.mode = "sse";
    this.sseFallback = new KenWiseStreamClient(this.conversationId, this.callbacks);
    this.sseFallback.start();
  }

  private buildHttpUrl(path: string): string {
    return this.baseUrl ? `${this.baseUrl}${path}` : path;
  }

  private buildWsUrl(ticket: string): string {
    const origin = this.baseUrl ?? window.location.origin;
    const url = new URL("/ws/v1", origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("ticket", ticket);
    url.searchParams.set("conversationId", this.conversationId);
    if (this.lastSeq > 0) {
      url.searchParams.set("afterSeq", String(this.lastSeq));
    }
    return url.toString();
  }

  private async fetchTicket(): Promise<{ ticket: string | null; unsupported: boolean }> {
    const res = await fetch(this.buildHttpUrl("/api/auth/websocket-ticket"), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: this.conversationId }),
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { ticket: null, unsupported: true };
    }
    if (!res.ok) {
      throw new Error(`Ticket request failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as WsTicketResponse;
    if (!body?.ticket) {
      throw new Error("Ticket response missing ticket field");
    }
    return { ticket: body.ticket, unsupported: false };
  }

  private async connectWs(): Promise<void> {
    if (this.closed || this.sseFallback) return;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    if (typeof WebSocket === "undefined") {
      this.switchToSseFallback();
      return;
    }

    this.mode = "ws";
    this.callbacks.onStatus("connecting");

    let ticket: string | null = null;
    try {
      const result = await this.fetchTicket();
      if (this.closed) return;
      if (result.unsupported) {
        this.switchToSseFallback();
        return;
      }
      ticket = result.ticket;
    } catch {
      if (this.closed) return;
      this.handleWsFailure();
      return;
    }

    if (!ticket || this.closed) return;

    this.openedOnceOnCurrentSocket = false;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.buildWsUrl(ticket));
    } catch {
      this.handleWsFailure();
      return;
    }
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.closed) return;
      this.openedOnceOnCurrentSocket = true;
      this.consecutiveWsFailures = 0;
      this.retryMs = MIN_BACKOFF_MS;
      this.callbacks.onStatus("live");
      this.startHeartbeat(socket);
    });

    socket.addEventListener("message", (event) => {
      if (this.ws !== socket || this.closed) return;
      if (typeof event.data !== "string") return;
      this.handleFrame(event.data);
    });

    socket.addEventListener("error", () => {
      // Close event handles cleanup & reconnect/fallback decisions.
    });

    socket.addEventListener("close", () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearTimers();
      this.rejectAllPendingRpc(new Error("WebSocket disconnected"));
      if (this.closed) return;
      this.callbacks.onStatus("lost");
      if (!this.openedOnceOnCurrentSocket) {
        this.handleWsFailure();
      } else {
        this.scheduleReconnect();
      }
    });
  }

  private startHeartbeat(socket: WebSocket): void {
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify({ type: "ping", id: `hb-${Date.now()}` }));
      } catch {
        return;
      }
      if (this.pongTimer !== null) window.clearTimeout(this.pongTimer);
      this.pongTimer = window.setTimeout(() => {
        if (this.ws === socket) {
          try {
            socket.close(4000, "Heartbeat timeout");
          } catch {}
        }
      }, this.heartbeatTimeoutMs);
    }, this.heartbeatIntervalMs);
  }

  private handleWsFailure(): void {
    this.consecutiveWsFailures += 1;
    if (this.consecutiveWsFailures >= this.maxWsFailuresBeforeFallback) {
      this.switchToSseFallback();
      return;
    }
    this.callbacks.onStatus("lost");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.sseFallback || this.retryTimer !== null) return;
    const jittered = Math.round(this.retryMs * (0.8 + Math.random() * 0.4));
    this.retryMs = Math.min(this.retryMs * 2, MAX_BACKOFF_MS);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.connectWs();
    }, jittered);
  }

  private trackSeq(seq: unknown): void {
    if (typeof seq === "number" && Number.isFinite(seq) && seq > this.lastSeq) {
      this.lastSeq = seq;
    }
  }

  private handleFrame(raw: string): void {
    let msg: WsEnvelope;
    try {
      msg = JSON.parse(raw) as WsEnvelope;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "pong") {
      if (this.pongTimer !== null) {
        window.clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      return;
    }

    if (msg.type === "hello") {
      this.callbacks.onStatus("live");
      return;
    }

    if (msg.type === "rpc_result" && typeof msg.id === "string") {
      const pending = this.pendingRpc.get(msg.id);
      if (!pending) return;
      this.pendingRpc.delete(msg.id);
      window.clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err = new Error(msg.error?.message || "RPC failed");
        pending.reject(err);
      }
      return;
    }

    this.trackSeq(msg.seq);

    if (msg.type === "snapshot" && msg.data && typeof msg.data === "object") {
      this.callbacks.onSnapshot(msg.data as StreamSnapshotPayload);
      return;
    }

    if (msg.type === "change" && msg.data && typeof msg.data === "object") {
      this.callbacks.onChange(msg.data as StreamChangePayload);
      return;
    }

    if (msg.type === "assistant_delta" && msg.data && typeof msg.data === "object") {
      this.callbacks.onDelta(msg.data as AssistantDeltaEvent);
      return;
    }

    if (msg.type === "tool_status" && msg.data && typeof msg.data === "object") {
      this.callbacks.onToolStatus(msg.data as ToolStatusEvent);
      return;
    }

    if (msg.type === "action_card" && msg.data && typeof msg.data === "object") {
      const payload = msg.data as { card?: ActionCardRecord } | ActionCardRecord;
      const card = "card" in payload && payload.card ? payload.card : (payload as ActionCardRecord);
      if (card?.cardId) this.callbacks.onActionCard(card);
    }
  }
}
