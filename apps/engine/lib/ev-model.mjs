import { createHash } from "node:crypto";
import { Connections, retryAfterMs as readRetryAfter } from "./connections.mjs";
import { ModelRoutes } from "./model-routes.mjs";
import { cliBrainTurn } from "./cli-brain-adapter.mjs";

const DEFAULT_MODEL = "opencode-go/gpt-6-luna";
const RETRY_DELAYS_MS = [1_000, 4_000];
const SILENCE_MS = 90_000;
const APIS = ["anthropic-messages", "openai-completions", "openai-responses"];
const LONGEST_RETRY_MS = 30_000;
let connections = new Connections();
let routes = new ModelRoutes({ connections });
export function useConnections(next) { connections = next; routes = new ModelRoutes({ connections: next }); }
export const currentRoutes = () => routes;

const configError = (message) => Object.assign(new Error(message), { code: "MODEL_NOT_CONFIGURED" });

const ROLES = { "main-agent": "EV", "quality-gate": "REVIEWER", memory: "LEARNER" };

export function modelFor(role, env = process.env) {
  const name = (ROLES[role] ?? String(role ?? "")).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return (name && (env[`KENWISE_MODEL_${name}`] || env[`EV_MODEL_${name}`])) || env.KENWISE_MODEL || env.EV_MODEL || DEFAULT_MODEL;
}

export function modelSettings(env = process.env, spec = env.KENWISE_MODEL || env.EV_MODEL || DEFAULT_MODEL) {
  const slash = spec.indexOf("/");
  const provider = slash < 0 ? "opencode-go" : spec.slice(0, slash);
  const id = slash < 0 ? spec : spec.slice(slash + 1);
  const known = connections.models.getModel(provider, id);
  const url = (env.KENWISE_MODEL_URL || env.EV_MODEL_URL)?.replace(/\/$/, "");
  if (!url) {
    if (known) return known;
    throw configError(connections.models.getProvider(provider) ? `${provider} has no model "${id}"` : `pi-ai does not know the provider "${provider}"; set KENWISE_MODEL_URL and KENWISE_MODEL_API to reach ${spec}`);
  }
  const api = env.KENWISE_MODEL_API || env.EV_MODEL_API || known?.api;
  if (!APIS.includes(api)) throw configError(`EV_MODEL_API must be one of ${APIS.join(", ")}${api ? `, not "${api}"` : ` for ${spec}`}`);
  if (known && api === known.api) return { ...known, baseUrl: url };
  return { id, name: id, provider, api, baseUrl: url, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 32_000 };
}

function providerFor(model) {
  connections.ensureProvider(model.provider);
  return connections.models;
}

export function sessionHeader(seed) {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export const userMessage = (text, timestamp = Date.now()) => ({ role: "user", content: text, timestamp });

export const assistantMessage = (text, timestamp = Date.now()) => ({
  role: "assistant",
  content: [{ type: "text", text: String(text ?? "") }],
  api: "history",
  provider: "history",
  model: "history",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
  timestamp
});

export const toolResult = (call, text, isError = false) => ({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: String(text) }], isError, timestamp: Date.now() });

function logCall(entry) {
  console.log(`[model] ${JSON.stringify({ at: new Date().toISOString(), ...entry })}`);
}

const transient = (status) => status === 408 || status === 409 || status === 429 || status >= 500;
const pause = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});
const chars = (messages) => messages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : JSON.stringify(message.content ?? "").length), 0);

function listening(fetchImpl, heard, quiet, seen) {
  return async (url, init) => {
    const response = await (fetchImpl ?? fetch)(url, init);
    heard();
    seen(response);
    if (!response.body) return response;
    const reader = response.body.getReader();
    let controller;
    const stop = () => { try { controller.error(quiet.reason); } catch {} reader.cancel(quiet.reason).catch(() => {}); };
    const body = new ReadableStream({
      start(c) { controller = c; if (quiet.aborted) stop(); else quiet.addEventListener("abort", stop, { once: true }); },
      async pull(c) {
        const { done, value } = await reader.read();
        heard();
        try { if (done) { quiet.removeEventListener("abort", stop); c.close(); } else c.enqueue(value); } catch {  }
      },
      cancel(reason) { quiet.removeEventListener("abort", stop); return reader.cancel(reason); }
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

let fallbackModel = null;
let brainFallbackPicker = null;
export function useFallbackModel(pick) { fallbackModel = pick; }
export function useBrainFallback(pick) { brainFallbackPicker = pick; }
export const currentFallbackModel = () => fallbackModel?.() ?? null;
const setFor = (role, env) => Boolean(env.KENWISE_MODEL || env.EV_MODEL || env[`KENWISE_MODEL_${(ROLES[role] ?? String(role ?? "")).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`] || env[`EV_MODEL_${(ROLES[role] ?? String(role ?? "")).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`]);

export async function modelTurn({ context, session, code, label, role = label, spec = null, apiKey, env = process.env, workId = null, conversationId = null, noSwitch = false, ...rest }) {
  let asked;
  try { asked = modelSettings(env, spec || modelFor(role, env)); } catch (error) { throw Object.assign(error, { code }); }
  if (apiKey) return turnOn({ ...rest, context, session, code, label, apiKey, workId, model: asked, account: null });
  await connections.scanned;
  const subject = workId ? `work:${workId}` : label === "main-agent" ? `turn:${conversationId ?? "default"}` : `role:${label}`;
  for (;;) {
    let route;
    try { route = routes.pick(asked, code, { stick: session ? `${label}:${session}` : null, subject }); }
    catch (error) {
      if (error.wait?.reason === "none" && !spec && !setFor(role, env) && fallbackModel) {
        const other = fallbackModel();
        if (other && `${other.provider}/${other.id}` !== `${asked.provider}/${asked.id}`) { asked = other; continue; }
      }
      if (error.wait?.reason === "none" && brainFallbackPicker) {
        const harness = brainFallbackPicker();
        if (harness) {
          const result = await cliBrainTurn({ harness, context, parse: rest.parse, signal: rest.signal, env });
          if (typeof rest.onDelta === "function" && result.text && !result.toolCalls?.length) {
            try { rest.onDelta(result.text); } catch {}
          }
          return result;
        }
      }
      if (!error.paid || noSwitch || !routes.decider?.open(subject, error.limited)) throw error;
      await routes.decider.decide({ subject, limited: error.limited, paid: error.paid, personWaiting: label === "main-agent", title: label, conversationId });
      continue;
    }
    if (route.instead && !noSwitch) routes.decider?.switched({ subject, limited: route.instead, paid: route, conversationId });
    try { return await turnOn({ ...rest, context, session, code, label, workId, model: route.model, account: route.connection }); }
    catch (error) { if (!error.reroute) throw error; }
  }
}

const reroute = (connection) => Object.assign(new Error(`${connection.provider} can no longer be used for now`), { reroute: true });

async function turnOn({ context, parse = (text) => text, session, code, label, silenceMs = SILENCE_MS, apiKey, fetchImpl, signal, retryDelaysMs = RETRY_DELAYS_MS, workId, model, account, onDelta = null }) {
  if (account?.method === "oauth") {
    try { await providerFor(model).getAuth(model, { signal }); }
    catch (error) { connections.needsSignIn(account, error.message); throw reroute(account); }
  }
  const started = Date.now();
  let firstByteMs = null;
  const log = (outcome, attempts, extra = {}) => {
    const ms = Date.now() - started;
    logCall({ role: label, session, model: `${model.provider}/${model.id}`, attempts, ms, inputChars: chars(context.messages), outcome, ...extra });
    if (!apiKey) routes.record({ role: label, workId, model, connectionId: account?.id ?? null, outcome, status: extra.status ?? null, ms, firstByteMs, tokens: extra.tokens ?? null });
  };
  let failure;
  let attempt = 0;
  for (; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt) {
      try { await pause(failure.retryAfterMs || retryDelaysMs[attempt - 1], signal); }
      catch (error) { log("aborted", attempt); throw error; }
    }
    let status = null, retryAfterMs = 0, resetMs = 0;
    const quiet = new AbortController();
    let timer, ended = false;
    const heard = () => {
      clearTimeout(timer);
      if (!ended) timer = setTimeout(() => quiet.abort(new Error(`the model sent nothing for ${silenceMs / 1_000} s`)), silenceMs);
    };
    heard();
    let message;
    try {
      const provider = providerFor(model);
      const streamOptions = {
        ...(apiKey ? { apiKey } : {}), ...(model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}), sessionId: session, maxRetries: 0,
        signal: AbortSignal.any([quiet.signal, ...(signal ? [signal] : [])]),
        // Preserve "ev-" prefix for verify/lib/protocol.mjs roleOf() compatibility.
        identity: { userAgent: { custom: `ev-${label}/0.2` } },
        fetch: listening(fetchImpl, heard, quiet.signal, (response) => {
          status = response.status;
          firstByteMs = Date.now() - started;
          resetMs = readRetryAfter(response.headers?.get?.("retry-after"));
          retryAfterMs = Math.min(resetMs, LONGEST_RETRY_MS);
        })
      };
      let streamed = false;
      if (typeof onDelta === "function" && typeof provider.stream === "function") {
        streamed = true;
        const eventStream = provider.stream(model, context, streamOptions);
        let finalMessage = null;
        for await (const event of eventStream) {
          heard();
          if (event.type === "text_delta" && event.delta) {
            try { onDelta(event.delta); } catch {}
          } else if (event.type === "done") {
            finalMessage = event.message;
          } else if (event.type === "error") {
            finalMessage = event.error;
          }
        }
        message = finalMessage ?? (typeof eventStream.result === "function" ? await eventStream.result() : null);
      } else {
        message = await provider.complete(model, context, streamOptions);
      }
      if (!streamed && typeof onDelta === "function" && message && message.stopReason !== "error" && message.stopReason !== "aborted") {
        const fallbackText = message.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
        const hasTools = message.content?.some((part) => part.type === "toolCall");
        if (fallbackText && !hasTools) {
          try { onDelta(fallbackText); } catch {}
        }
      }
    } finally { ended = true; clearTimeout(timer); }
    if (signal?.aborted) { log("aborted", attempt + 1); throw signal.reason; }
    if (!message) {
      const why = quiet.signal.aborted ? quiet.signal.reason.message : "stream ended without a final message";
      failure = Object.assign(new Error(`${label} model call failed${status >= 400 ? ` (HTTP ${status})` : ""}: ${String(why).replace(/\s+/g, " ").slice(0, 300)}`), { code, status: status >= 400 ? status : null, retryAfterMs, resetMs });
      continue;
    }
    const content = Array.isArray(message.content) ? message.content : [];
    const usage = { input: (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0), output: message.usage?.output ?? 0, cached: message.usage?.cacheRead ?? 0 };
    const text = content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
    const toolCalls = content.filter((part) => part.type === "toolCall");
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      const why = quiet.signal.aborted ? quiet.signal.reason.message : message.errorMessage ?? message.stopReason;
      failure = Object.assign(new Error(`${label} model call failed${status >= 400 ? ` (HTTP ${status})` : ""}: ${String(why).replace(/\s+/g, " ").slice(0, 300)}`), { code, status: status >= 400 ? status : null, retryAfterMs, resetMs });
      if (status >= 400 && !transient(status)) {
        log("rejected", attempt + 1, { status });
        if (account && (status === 401 || status === 403)) { connections.needsSignIn(account, why); throw reroute(account); }
        throw failure;
      }
      if (account && status === 429 && resetMs > LONGEST_RETRY_MS) { log("limited", attempt + 1, { status }); connections.limited(account, resetMs); throw reroute(account); }
      continue;
    }
    if (message.stopReason === "length" || (!text && !toolCalls.length && !context.tools?.length)) {
      failure = Object.assign(new Error(message.stopReason === "length" ? `${label} reply was cut off at the model's output limit` : `${label} returned an empty reply`), { code });
      continue;
    }
    let value;
    try { value = parse(text, message); }
    catch (error) { failure = Object.assign(error, { code }); continue; }
    log("ok", attempt + 1, { tokens: usage });
    if (account) connections.ready(account);
    return { message, text, toolCalls, usage, value };
  }
  log("failed", attempt, { status: failure?.status ?? null, error: failure?.message?.slice(0, 200) ?? null });
  if (account && failure?.status === 429) { connections.limited(account, failure.resetMs); throw reroute(account); }
  throw failure;
}

export async function tryKey(providerId, key, { env = process.env, fetchImpl } = {}) {
  let model = null;
  try { model = modelSettings(env); } catch {}
  if (model?.provider !== providerId) {
    connections.ensureProvider(providerId);
    model = [...connections.models.getModels(providerId)].sort((a, b) => (a.cost?.input ?? 0) - (b.cost?.input ?? 0))[0] ?? null;
  }
  if (!model) return { ok: false, status: null, error: `KenWise knows no model of ${providerId} to try the key on` };
  let status = null;
  const message = await providerFor(model).complete(model, { messages: [userMessage("Reply with the word ok.")] }, {
    ...(key || !connections.isOwn(providerId) ? { apiKey: key } : {}), maxTokens: 16, maxRetries: 0, signal: AbortSignal.timeout(60_000),
    identity: { userAgent: { custom: "ev-connection-test/0.2" } },
    fetch: async (url, init) => { const response = await (fetchImpl ?? fetch)(url, init); status = response.status; return response; }
  });
  if (message.stopReason !== "error" && message.stopReason !== "aborted") return { ok: true, status };
  return { ok: false, status, error: String(message.errorMessage ?? message.stopReason).replace(/\s+/g, " ").slice(0, 300) };
}

export async function callModel({ input, ...options }) {
  return (await modelTurn({ ...options, context: { messages: [userMessage(input)] } })).value;
}

export function parseModelJson(raw, message) {
  try {
    const value = JSON.parse(raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new Error(message);
}
