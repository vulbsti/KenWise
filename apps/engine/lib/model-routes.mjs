const SCHEMA = `
CREATE TABLE IF NOT EXISTS model_calls (
  call_id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  role TEXT NOT NULL,
  work_id TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  connection_id TEXT,
  outcome TEXT NOT NULL,
  status INTEGER,
  ms INTEGER,
  first_byte_ms INTEGER,
  input INTEGER,
  output INTEGER,
  cached INTEGER,
  cost_usd REAL
);
CREATE INDEX IF NOT EXISTS model_calls_route ON model_calls (provider, model, call_id);
CREATE INDEX IF NOT EXISTS model_calls_work ON model_calls (work_id);
`;

export const PLAN_PROVIDERS = new Set([
  "opencode-go", "github-copilot", "openai-codex", "kimi-coding", "zai-coding-cn",
  "qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual", "qwen-token-plan-individual-cn",
  "xiaomi-token-plan-ams", "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp"
]);
const STICKY_MAX = 1_000;
const SPEED_WINDOW = 30;
const INPUT_SHARE = 0.75;

export const modelKey = (id) => String(id ?? "").split("/").at(-1).toLowerCase().replace(/\./g, "-");

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const routeKey = (route) => `${route.model.provider}/${route.model.id}/${route.connection.id}`;
const price = (model) => (model.cost?.input ?? 0) * INPUT_SHARE + (model.cost?.output ?? 0) * (1 - INPUT_SHARE);

export class ModelRoutes {
  constructor({ connections }) {
    this.connections = connections;
    this.store = connections.store;
    this.memoryCalls = [];
    this.sticky = new Map();
    this.decider = null;
    if (this.store) this.store.db.exec(SCHEMA);
  }

  record({ role, workId = null, model, connectionId = null, outcome, status = null, ms = null, firstByteMs = null, tokens = null }) {
    try {
      const cost = tokens && model.cost ? ((tokens.input - (tokens.cached ?? 0)) * (model.cost.input ?? 0) + (tokens.cached ?? 0) * (model.cost.cacheRead ?? 0) + tokens.output * (model.cost.output ?? 0)) / 1e6 : null;
      const row = { at: new Date().toISOString(), role: String(role ?? "unknown"), work_id: workId, provider: model.provider, model: model.id, connection_id: connectionId, outcome, status, ms, first_byte_ms: firstByteMs, input: tokens?.input ?? null, output: tokens?.output ?? null, cached: tokens?.cached ?? null, cost_usd: cost };
      if (!this.store) { this.memoryCalls.push({ call_id: this.memoryCalls.length + 1, ...row }); return; }
      const columns = Object.keys(row);
      this.store.db.prepare(`INSERT INTO model_calls (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((name) => row[name]));
    } catch {  }
  }

  calls({ provider = null, model = null, workId = null, limit = 50 } = {}) {
    if (!this.store) {
      return this.memoryCalls.filter((row) => (!provider || row.provider === provider) && (!model || row.model === model) && (!workId || row.work_id === workId)).slice(-limit).reverse();
    }
    const where = [], args = [];
    if (provider) { where.push("provider = ?"); args.push(provider); }
    if (model) { where.push("model = ?"); args.push(model); }
    if (workId) { where.push("work_id = ?"); args.push(workId); }
    return this.store.db.prepare(`SELECT * FROM model_calls ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY call_id DESC LIMIT ?`).all(...args, limit);
  }

  speed(provider, modelId) {
    const recent = this.calls({ provider, model: modelId, limit: SPEED_WINDOW }).filter((row) => row.outcome === "ok");
    const perK = recent.filter((row) => row.output > 0 && row.ms > 0).map((row) => (row.ms - (row.first_byte_ms ?? 0)) / row.output * 1000);
    return { msPerKToken: median(perK), firstByteMs: median(recent.map((row) => row.first_byte_ms).filter((value) => value > 0)), calls: recent.length };
  }

  routes(model, { sameApi = false } = {}) {
    const key = modelKey(model.id);
    const found = [model];
    for (const provider of this.connections.models.getProviders()) {
      if (provider.id === model.provider || !this.connections.connectionsOf(provider.id).length) continue;
      for (const other of this.connections.models.getModels(provider.id)) {
        if (modelKey(other.id) === key && (!sameApi || other.api === model.api)) found.push(other);
      }
    }
    return found.map((record) => {
      const connection = this.connections.serving(record.provider);
      return connection && { model: record, connection, subscription: connection.method === "oauth" || PLAN_PROVIDERS.has(record.provider) || Boolean(this.connections.isOwn?.(record.provider)) };
    }).filter(Boolean);
  }

  isSubscription(providerId, connectionId = null) {
    if (PLAN_PROVIDERS.has(providerId) || this.connections.isOwn?.(providerId)) return true;
    const connection = connectionId ? this.connections.connectionsOf(providerId).find((candidate) => candidate.id === connectionId) : this.connections.serving(providerId);
    return connection?.method === "oauth";
  }

  ranked(model, options = {}) {
    const routes = this.routes(model, options).map((route) => ({ ...route, usable: this.connections.usable(route.connection), speed: this.speed(route.model.provider, route.model.id) }));
    const known = median(routes.map((route) => route.speed.msPerKToken).filter((value) => value != null)) ?? 1;
    for (const route of routes) {
      const time = route.speed.msPerKToken ?? known;
      route.rank = route.subscription ? time : time * (1 + price(route.model));
    }
    return routes.map((route, index) => ({ route, index })).sort((a, b) =>
      (b.route.usable - a.route.usable) || (b.route.subscription - a.route.subscription) || (a.route.rank - b.route.rank) || (a.index - b.index)
    ).map(({ route }) => route);
  }

  pick(model, code, { stick = null, subject = stick, ...options } = {}) {
    this.connections.ensureProvider(model.provider);
    if (stick && this.sticky.has(stick)) {
      const routes = this.routes(model, options);
      const kept = routes.find((route) => routeKey(route) === this.sticky.get(stick));
      const back = kept && !kept.subscription && routes.some((route) => route.subscription && this.connections.usable(route.connection));
      const capped = kept && !kept.subscription && this.decider && !this.decider.underCap() && !this.decider.allowedNow();
      if (kept && this.connections.usable(kept.connection) && !back && !capped) return kept;
    }
    const chosen = this._choose(model, code, { ...options, subject });
    if (stick) {
      this.sticky.delete(stick);
      this.sticky.set(stick, routeKey(chosen));
      if (this.sticky.size > STICKY_MAX) this.sticky.delete(this.sticky.keys().next().value);
    }
    return chosen;
  }

  unstick(stick) { this.sticky.delete(stick); }

  _choose(model, code, { subject = null, ...options }) {
    const ranked = this.ranked(model, options);
    const best = ranked[0];
    const limited = best && !best.subscription ? ranked.find((route) => route.subscription && !route.usable) : null;
    const capped = best?.usable && !best.subscription && this.decider && !this.decider.underCap() && !this.decider.allowedNow();
    if (best?.usable && !limited && !capped) return best;
    if (best?.usable && limited && !capped && this.decider?.allows(subject, limited.connection, best)) return { ...best, instead: limited.connection };
    if (capped) {
      const next = new Date(Date.now());
      const until = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1)).toISOString();
      throw Object.assign(new Error(`Paying for ${best.model.provider} would go past the monthly cap`), { code, wait: { reason: "cap", provider: best.model.provider, providerName: this.connections.providerName(best.model.provider), connectionId: null, until, since: null, capUsd: this.decider.setting().monthlyCapUsd } });
    }
    if (best?.usable && limited) {
      const error = this._wait(model, code, options);
      error.paid = best;
      error.limited = limited.connection;
      error.subject = subject;
      if (error.wait) error.wait = { ...error.wait, paid: { provider: best.model.provider, providerName: this.connections.providerName(best.model.provider), model: best.model.id } };
      throw error;
    }
    throw this._wait(model, code, options);
  }

  _wait(model, code, options) {
    const waits = [];
    for (const provider of new Set([model.provider, ...this.routes(model, options).map((route) => route.model.provider)])) {
      try { this.connections.forCall(provider, code); } catch (error) { waits.push(error); }
    }
    const resets = (error) => error.wait?.until ? Date.parse(error.wait.until) : Number.POSITIVE_INFINITY;
    return waits.sort((a, b) => resets(a) - resets(b))[0] ?? Object.assign(new Error(`${model.provider}/${model.id} cannot be reached`), { code });
  }
}
