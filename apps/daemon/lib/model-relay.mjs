import { randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { retryAfterMs } from "./connections.mjs";
import { ModelRoutes } from "./model-routes.mjs";
import { TailBuffer } from "./worker-usage.mjs";

const DROPPED = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "authorization", "x-api-key", "proxy-authorization", "accept-encoding"]);
const LIMIT_AFTER_429S = 3;
const LONGEST_RETRY_MS = 30_000;

export const FORWARDER = `import net from "node:net";
const [socket, port] = process.argv.slice(2);
net.createServer((inside) => {
  const relay = net.connect(socket);
  inside.on("error", () => relay.destroy());
  relay.on("error", () => inside.destroy());
  inside.pipe(relay).pipe(inside);
}).listen(Number(port), "127.0.0.1");
`;

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class ModelRelay {
  constructor({ connections, routes = new ModelRoutes({ connections }), fetchImpl = fetch, onRouteChange = null }) {
    this.connections = connections;
    this.routes = routes;
    this.onRouteChange = onRouteChange;
    this.fetch = fetchImpl;
    this.grants = new Map();
    this.refusals = new Map();
    this.server = createServer((request, response) => {
      this._handle(request, response).catch((error) => {
        if (!response.headersSent) this._error(response, 502, `EV's model relay failed: ${error.message}`);
        else response.destroy(error);
      });
    });
  }

  async start({ host = "127.0.0.1", port = 0 } = {}) {
    await new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(port, host, resolve); });
    this.url = `http://${host}:${this.server.address().port}`;
    return this;
  }

  async grant({ taskId, model, socket = false }) {
    const token = `ev-task-${randomBytes(24).toString("hex")}`;
    const grant = { taskId, model, token };
    if (socket) {
      grant.socket = join(tmpdir(), `ev-relay-${randomBytes(6).toString("hex")}.sock`);
      grant.listener = createServer((request, response) => this.server.emit("request", request, response));
      await new Promise((resolve, reject) => { grant.listener.once("error", reject); grant.listener.listen(grant.socket, resolve); });
    }
    this.grants.set(token, grant);
    return { token, baseUrl: `${this.url}/relay`, socket: grant.socket ?? null };
  }

  revoke(token) {
    const grant = this.grants.get(token);
    if (!grant) return;
    this.grants.delete(token);
    this.routes.unstick(token);
    if (grant.listener) { grant.listener.close(); grant.listener.closeAllConnections?.(); rmSync(grant.socket, { force: true }); }
  }

  async stop() {
    for (const token of [...this.grants.keys()]) this.revoke(token);
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }

  _error(response, status, message, headers = {}) {
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(JSON.stringify({ error: { type: "ev_relay", message } }));
  }

  async _handle(request, response) {
    const url = new URL(request.url, "http://relay");
    if (!url.pathname.startsWith("/relay/")) return this._error(response, 404, "Not a relay path");
    const presented = String(request.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || String(request.headers["x-api-key"] ?? "");
    const grant = [...this.grants.values()].find((candidate) => same(candidate.token, presented));
    if (!grant) return this._error(response, 401, "This task token is not valid (the task ended, or it was never EV's)");
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : await bodyOf(request);
    let sent = await this._send(grant, request, url, body);
    if (sent.error) return this._error(response, ...sent.error);
    if (sent.answer.status === 429 || sent.answer.status === 401 || sent.answer.status === 403) {
      const now = this.connections.connectionsOf(sent.account.provider).find((connection) => connection.id === sent.account.id);
      const again = now && this.connections.usable(now) ? null : await this._send(grant, request, url, body);
      if (again && !again.error) { await sent.answer.body?.cancel().catch(() => {}); sent.record(); sent = again; }
    }
    const { answer, record, tail } = sent;
    const back = Object.fromEntries([...answer.headers].filter(([name]) => !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)));
    response.writeHead(answer.status, back);
    if (!answer.body) { record(); return response.end(); }
    response.on("close", record);
    const stream = Readable.fromWeb(answer.body);
    stream.on("data", (chunk) => tail.push(chunk));
    request.on("close", () => { if (!response.writableFinished) stream.destroy(); });
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  }

  async _send(grant, request, url, body) {
    let route;
    const subject = `work:${grant.taskId}`;
    try { route = this.routes.pick(grant.model, "AGENT_MODEL_UNAVAILABLE", { sameApi: true, stick: grant.token, subject }); }
    catch (error) {
      if (error.paid && this.routes.decider?.open(subject, error.limited)) {
        await this.routes.decider.decide({ subject, limited: error.limited, paid: error.paid });
        return this._send(grant, request, url, body);
      }
      const wait = error.wait ?? {};
      const seconds = wait.until ? Math.max(1, Math.ceil((Date.parse(wait.until) - Date.now()) / 1_000)) : 60;
      return { error: [wait.reason === "limited" ? 429 : 503, error.message, { "Retry-After": String(seconds) }] };
    }
    const { model, connection: account } = route;
    if (route.instead) this.routes.decider?.switched({ subject, limited: route.instead, paid: route });
    this._noticeRoute(grant, route);
    let resolved;
    try { resolved = await this.connections.models.getAuth(model); }
    catch (error) { this.connections.needsSignIn(account, error.message); return { error: [401, `The ${model.provider} account needs a new sign-in`] }; }
    if (!resolved) return { error: [503, `No account is connected for ${model.provider}`] };
    const { apiKey, headers = {}, baseUrl } = resolved.auth;
    const upstream = `${(baseUrl ?? model.baseUrl).replace(/\/$/, "")}${url.pathname.slice("/relay".length)}${url.search}`;
    const forward = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !DROPPED.has(name)));
    if (apiKey) Object.assign(forward, model.api === "anthropic-messages" && account.method !== "oauth" ? { "x-api-key": apiKey } : { authorization: `Bearer ${apiKey}` });
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      for (const existing of Object.keys(forward)) if (existing.toLowerCase() === lower) delete forward[existing];
      if (value !== null && value !== undefined) forward[name] = value;
    }
    const started = Date.now();
    const answer = await this.fetch(upstream, { method: request.method, headers: forward, body: body && model.id !== grant.model.id ? renamed(body, model.id) : body });
    const firstByteMs = Date.now() - started;
    this._observe(account, answer);
    let recorded = false;
    const tail = new TailBuffer(64 * 1024);
    const record = () => {
      if (recorded) return;
      recorded = true;
      this.routes.record({ role: "agent", workId: grant.taskId, model, connectionId: account.id, outcome: answer.ok ? "ok" : answer.status === 429 ? "limited" : "rejected", status: answer.status, ms: Date.now() - started, firstByteMs, tokens: answer.ok ? tokensIn(tail.text()) : null });
    };
    return { answer, account, record, tail };
  }

  _noticeRoute(grant, route) {
    const key = `${route.model.provider}/${route.model.id}/${route.connection.id}`;
    const from = grant.route;
    grant.route = { key, provider: route.model.provider, model: route.model.id, connectionId: route.connection.id };
    if (!from || from.key === key) return;
    try { this.onRouteChange?.({ taskId: grant.taskId, from, to: grant.route, why: this.connections.connectionsOf(from.provider).find((connection) => connection.id === from.connectionId) ?? { status: "removed" } }); } catch {  }
  }

  _observe(account, answer) {
    if (answer.status === 401 || answer.status === 403) return this.connections.needsSignIn(account, `The provider refused the account (HTTP ${answer.status})`);
    if (answer.status === 429) {
      const wait = retryAfterMs(answer.headers.get("retry-after"));
      const count = (this.refusals.get(account.id) ?? 0) + 1;
      this.refusals.set(account.id, count);
      if (wait > LONGEST_RETRY_MS || count >= LIMIT_AFTER_429S) { this.refusals.delete(account.id); this.connections.limited(account, wait); }
      return;
    }
    if (answer.ok) { this.refusals.delete(account.id); this.connections.ready(account); }
  }
}

export function tokensIn(text) {
  const last = (names) => {
    let found = null;
    for (const name of names) for (const match of text.matchAll(new RegExp(`"${name}"\\s*:\\s*(\\d+)`, "g"))) found = Math.max(found ?? 0, Number(match[1]));
    return found;
  };
  const input = last(["input_tokens", "prompt_tokens"]);
  const output = last(["output_tokens", "completion_tokens"]);
  const cached = last(["cache_read_input_tokens", "cached_tokens"]) ?? 0;
  if (input === null && output === null) return null;
  const apart = /"cache_read_input_tokens"/.test(text);
  return { input: (input ?? 0) + (apart ? cached : 0), output: output ?? 0, cached };
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function renamed(raw, id) {
  try {
    const value = JSON.parse(raw.toString("utf8"));
    if (value && typeof value === "object" && "model" in value) return JSON.stringify({ ...value, model: id });
  } catch {}
  return raw;
}
