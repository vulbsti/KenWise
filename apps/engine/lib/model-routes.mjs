import { clock } from "./local-time.mjs";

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
export const LIMIT_CHOICES = ["wait", "switch", "ask"];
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
const money = (value) => `$${Number(value ?? 0).toFixed(value >= 1 ? 2 : 3)}`;
const cleanSpec = (value) => {
  if (value === null || value === "") return null;
  const text = String(value ?? "").trim();
  return text ? text.slice(0, 160) : null;
};

export class ModelRoutes {
  constructor({ connections, env = process.env, onSwitch = null, now = () => Date.now() }) {
    this.connections = connections;
    this.store = connections.store;
    this.env = env;
    this.onSwitch = onSwitch;
    this.now = now;
    this.memoryCalls = [];
    this.memorySettings = new Map();
    this.sticky = new Map();
    this.decider = null; // Deterministic policy only; zero hidden LLM decider calls.
    if (this.store) this.store.db.exec(SCHEMA);
  }

  _setting(key, fallback = null) {
    return this.store ? (this.store.setting(key) ?? fallback) : (this.memorySettings.get(key) ?? fallback);
  }

  _saveSetting(key, value) {
    if (this.store) this.store.saveSetting(key, value);
    else this.memorySettings.set(key, value);
  }

  // --- Deterministic spend cap & rate-limit policy (zero LLM calls) ---

  limitSetting() {
    const saved = this._setting("limit", {}) ?? {};
    const choice = LIMIT_CHOICES.includes(saved.choice) ? saved.choice : "wait";
    return {
      choice,
      monthlyCapUsd: Number(saved.monthlyCapUsd) > 0 ? Number(saved.monthlyCapUsd) : null,
      brainModel: cleanSpec(saved.brainModel),
      workerModel: cleanSpec(saved.workerModel),
      allowed: saved.allowed ?? null,
    };
  }

  saveLimitPolicy({ choice, monthlyCapUsd, brainModel, workerModel } = {}) {
    const current = this.limitSetting();
    let nextChoice = current.choice;
    if (choice !== undefined) {
      const normalized = choice === "decide" ? "wait" : choice;
      if (!LIMIT_CHOICES.includes(normalized)) {
        throw Object.assign(new Error(`choice must be one of ${LIMIT_CHOICES.join(", ")}`), { statusCode: 400, code: "INVALID_LIMIT_CHOICE" });
      }
      nextChoice = normalized;
    }
    const next = {
      ...current,
      choice: nextChoice,
      ...(monthlyCapUsd !== undefined ? { monthlyCapUsd: Number(monthlyCapUsd) > 0 ? Number(monthlyCapUsd) : null } : {}),
      ...(brainModel !== undefined ? { brainModel: cleanSpec(brainModel) } : {}),
      ...(workerModel !== undefined ? { workerModel: cleanSpec(workerModel) } : {}),
    };
    this._saveSetting("limit", next);
    return this.limitView();
  }

  allowLimitOverride() {
    const out = this.connections.list().filter((connection) => !this.connections.usable(connection)).map((connection) => connection.id);
    this._saveSetting("limit", { ...this.limitSetting(), allowed: { at: new Date(this.now()).toISOString(), connections: out } });
    this.connections._changed();
    return this.limitView();
  }

  _allowedFor(connectionId) {
    return Boolean(this.limitSetting().allowed?.connections?.includes(connectionId));
  }

  allowedNow() {
    const allowed = this.limitSetting().allowed;
    if (!allowed?.connections?.length) return false;
    return this.connections.list().some((connection) => allowed.connections.includes(connection.id) && !this.connections.usable(connection));
  }

  spentThisMonth() {
    const start = new Date(this.now());
    const month = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)).toISOString();
    const rows = this.store
      ? this.store.db.prepare("SELECT provider, connection_id, SUM(cost_usd) AS cost FROM model_calls WHERE at >= ? AND cost_usd > 0 GROUP BY provider, connection_id").all(month)
      : this.memoryCalls
        .filter((row) => row.at >= month && row.cost_usd > 0)
        .map((row) => ({ provider: row.provider, connection_id: row.connection_id, cost: row.cost_usd }));
    return rows.filter((row) => !this.isSubscription(row.provider, row.connection_id)).reduce((sum, row) => sum + Number(row.cost ?? 0), 0);
  }

  underCap() {
    const { monthlyCapUsd } = this.limitSetting();
    return monthlyCapUsd === null || this.spentThisMonth() < monthlyCapUsd;
  }

  limitView() {
    const { choice, monthlyCapUsd, brainModel, workerModel, allowed } = this.limitSetting();
    const list = this.connections.list();
    const outNow = list.filter((c) => !this.connections.usable(c) && this.isSubscription(c.provider, c.id)).map((c) => this.connections.providerName(c.provider));
    const paidReady = list.some((c) => this.connections.usable(c) && !this.isSubscription(c.provider, c.id));
    return { choice, monthlyCapUsd, brainModel, workerModel, spentThisMonthUsd: Number(this.spentThisMonth().toFixed(4)), allowed, allowedNow: this.allowedNow(), outNow, paidReady };
  }

  // --- Deterministic model allowlist & selection ---

  off() { return [].concat(this._setting("models_off", []) ?? []); }

  setOff(name, off) {
    const key = modelKey(name);
    if (!key) throw Object.assign(new Error("Name the model"), { statusCode: 400, code: "MODEL_MISSING" });
    const next = this.off().filter((item) => item !== key);
    if (off) next.push(key);
    this._saveSetting("models_off", next);
    return { off: next };
  }

  allowed(record) {
    if (!record?.id) return false;
    const key = modelKey(record.id);
    const only = String(this.env.EV_MODELS ?? "").split(",").map((name) => modelKey(name.trim())).filter(Boolean);
    if (only.length && !only.includes(key)) return false;
    return !this.off().includes(key);
  }

  _withEnvUrl(record) {
    if (!record) return null;
    const url = this.env.EV_MODEL_URL?.replace(/\/$/, "");
    if (!url) return record;
    const api = this.env.EV_MODEL_API || record.api;
    return { ...record, api, baseUrl: url };
  }

  resolve(name) {
    const wanted = String(name ?? "").trim();
    if (!wanted) return null;
    if (wanted.includes("/")) {
      const slash = wanted.indexOf("/");
      const provider = wanted.slice(0, slash);
      const id = wanted.slice(slash + 1);
      const exact = this.connections.models.getModel(provider, id);
      if (exact && this.allowed(exact) && this.routes(exact).length) return this._withEnvUrl(exact);
    }
    const key = modelKey(wanted);
    const found = this.connections.models.getProviders()
      .filter((provider) => this.connections.connectionsOf(provider.id).length)
      .flatMap((provider) => this.connections.models.getModels(provider.id).filter((m) => this.allowed(m) && (modelKey(m.id) === key || String(m.name ?? "").toLowerCase() === wanted.toLowerCase())));
    found.sort((a, b) => Number(this.isSubscription(b.provider)) - Number(this.isSubscription(a.provider)) || price(a) - price(b));
    return this._withEnvUrl(found[0] ?? null);
  }

  fallback() {
    const preferred = this.limitSetting().brainModel;
    if (preferred) {
      const record = this.resolve(preferred);
      if (record && this.routes(record).some((r) => this.connections.usable(r.connection))) return record;
    }
    return this._withEnvUrl(this.connections.firstReadyModel({ allowed: (r) => this.allowed(r), planProviders: PLAN_PROVIDERS }));
  }

  forWork(task) {
    const choice = task?.input?.metadata?.model ?? null;
    for (const pick of [choice?.first, choice?.second].filter(Boolean)) {
      const record = this.resolve(pick.spec);
      if (record) {
        try { this.pick(record, "AGENT_MODEL_UNAVAILABLE", { sameApi: true }); return record; } catch {}
      }
    }
    const workerSpec = this.limitSetting().workerModel || this.env.EV_OPENCLAW_MODEL || this.env.EV_MODEL || null;
    if (workerSpec) {
      const record = this.resolve(workerSpec);
      if (record) return record;
    }
    return this.fallback();
  }

  forReview(task, worked = null) {
    if (this.env.EV_MODEL_REVIEWER) return this.env.EV_MODEL_REVIEWER;
    const second = task?.input?.metadata?.model?.second?.spec ?? null;
    if (second && (!worked || modelKey(second) !== modelKey(worked.id))) return second;
    return null;
  }

  reachableModels({ limit = 24 } = {}) {
    const seen = new Set();
    const out = [];
    const providers = [...new Set(this.connections.list().map((c) => c.provider))];
    providers.sort((a, b) => Number(this.isSubscription(b)) - Number(this.isSubscription(a)));
    for (const providerId of providers) {
      for (const record of this.connections.models.getModels(providerId)) {
        const key = modelKey(record.id);
        if (seen.has(key) || !this.allowed(record)) continue;
        seen.add(key);
        out.push({
          key,
          name: record.name ?? record.id,
          spec: `${record.provider}/${record.id}`,
          record,
          subscription: this.isSubscription(record.provider),
          own: Boolean(this.connections.isOwn?.(record.provider)),
          speed: this.speed(record.provider, record.id),
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  text() {
    const entries = this.reachableModels({ limit: 12 });
    if (!entries.length) return "";
    return entries.map((entry) => {
      const cost = entry.own
        ? `local/own server (${this.connections.providerName(entry.record.provider)})`
        : entry.subscription
          ? `${this.connections.providerName(entry.record.provider)} subscription`
          : entry.record.cost
            ? `${money(entry.record.cost.input)} in / ${money(entry.record.cost.output)} out per 1M tokens`
            : "connected";
      return `- ${entry.name} (name it as ${entry.spec}): ${cost}`;
    }).join("\n");
  }

  guideView() {
    const { brainModel, workerModel } = this.limitSetting();
    const thinking = this.fallback();
    return {
      models: this.reachableModels().map((entry) => ({
        key: entry.key,
        name: entry.name,
        spec: entry.spec,
        via: [...new Set(this.routes(entry.record).map((route) => this.connections.providerName(route.model.provider)))],
        subscription: entry.subscription,
        own: entry.own,
        speed: entry.speed,
      })),
      thinking: thinking ? { spec: `${thinking.provider}/${thinking.id}`, name: thinking.name ?? thinking.id } : null,
      brainModel,
      workerModel,
      off: this.off(),
    };
  }

  // --- Call telemetry & route selection ---

  record({ role, workId = null, model, connectionId = null, outcome, status = null, ms = null, firstByteMs = null, tokens = null }) {
    try {
      const cost = tokens && model.cost ? ((tokens.input - (tokens.cached ?? 0)) * (model.cost.input ?? 0) + (tokens.cached ?? 0) * (model.cost.cacheRead ?? 0) + tokens.output * (model.cost.output ?? 0)) / 1e6 : null;
      const row = { at: new Date(this.now()).toISOString(), role: String(role ?? "unknown"), work_id: workId, provider: model.provider, model: model.id, connection_id: connectionId, outcome, status, ms, first_byte_ms: firstByteMs, input: tokens?.input ?? null, output: tokens?.output ?? null, cached: tokens?.cached ?? null, cost_usd: cost };
      if (!this.store) { this.memoryCalls.push({ call_id: this.memoryCalls.length + 1, ...row }); return; }
      const columns = Object.keys(row);
      this.store.db.prepare(`INSERT INTO model_calls (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((name) => row[name]));
    } catch {}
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

  pick(model, code, { stick = null, subject = stick, conversationId = null, ...options } = {}) {
    this.connections.ensureProvider(model.provider);
    if (stick && this.sticky.has(stick)) {
      const routes = this.routes(model, options);
      const kept = routes.find((route) => routeKey(route) === this.sticky.get(stick));
      const back = kept && !kept.subscription && routes.some((route) => route.subscription && this.connections.usable(route.connection));
      const capped = kept && !kept.subscription && !this.underCap() && !this.allowedNow();
      if (kept && this.connections.usable(kept.connection) && !back && !capped) return kept;
    }
    const chosen = this._choose(model, code, { ...options, subject, conversationId });
    if (stick) {
      this.sticky.delete(stick);
      this.sticky.set(stick, routeKey(chosen));
      if (this.sticky.size > STICKY_MAX) this.sticky.delete(this.sticky.keys().next().value);
    }
    return chosen;
  }

  unstick(stick) { this.sticky.delete(stick); }

  _policyAllowsSwitch(limited) {
    if (this._allowedFor(limited.id)) return true;
    if (!this.underCap()) return false;
    const { choice } = this.limitSetting();
    if (choice === "switch") return true;
    if (choice === "wait") return limited.status === "needs-sign-in";
    return false;
  }

  _notifySwitch(subject, limited, paid, conversationId) {
    if (!this.onSwitch) return;
    const until = limited.status === "limited" ? `until about ${clock(limited.until, this.now())}` : "until it is signed in again";
    const { monthlyCapUsd } = this.limitSetting();
    const content = `Your ${this.connections.providerName(limited.provider)} account is unavailable ${until}, so KenWise switched to ${this.connections.providerName(paid.model.provider)} (${money(this.spentThisMonth())} spent this month${monthlyCapUsd ? ` of ${money(monthlyCapUsd)} cap` : ""}).`;
    try { this.onSwitch({ conversationId: conversationId ?? "default", key: `switch:${subject ?? "default"}|${limited.id}|${limited.since}`, content }); } catch {}
  }

  _choose(model, code, { subject = null, conversationId = null, ...options }) {
    const ranked = this.ranked(model, options);
    const best = ranked[0];
    const limited = best && !best.subscription ? ranked.find((route) => route.subscription && !route.usable) : null;
    const capped = best?.usable && !best.subscription && !this.underCap() && !this.allowedNow();
    if (best?.usable && !limited && !capped) return best;
    if (best?.usable && limited && !capped && this._policyAllowsSwitch(limited.connection)) {
      this._notifySwitch(subject, limited.connection, best, conversationId);
      return { ...best, instead: limited.connection };
    }
    if (capped) {
      const next = new Date(this.now());
      const until = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1)).toISOString();
      throw Object.assign(new Error(`Paying for ${best.model.provider} would go past the monthly cap`), {
        code,
        wait: { reason: "cap", provider: best.model.provider, providerName: this.connections.providerName(best.model.provider), connectionId: null, until, since: null, capUsd: this.limitSetting().monthlyCapUsd }
      });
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
