import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { codedError } from "./store.mjs";

export const FULL_DIM = 768;
export const FAST_DIM = 256;
export const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
export const DEFAULT_EMBED_MODEL = "embeddinggemma";
const LOCAL_OLLAMA_URL = "http://127.0.0.1:11434";
const OLLAMA_PROBE_TIMEOUT_MS = 800;

const EXT_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export function detectMimeType(mediaPath = null, mimeType = null) {
  if (typeof mimeType === "string" && mimeType.trim()) {
    return mimeType.split(";")[0].trim().toLowerCase();
  }
  if (typeof mediaPath === "string" && mediaPath.trim()) {
    const ext = extname(mediaPath.trim()).toLowerCase();
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return null;
}

async function resolveMediaBytes({ mediaPath = null, bytes = null, maxBytes = MAX_MEDIA_BYTES } = {}) {
  if (bytes !== null && bytes !== undefined) {
    let buf;
    if (Buffer.isBuffer(bytes)) {
      buf = bytes;
    } else if (bytes instanceof Uint8Array) {
      buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } else if (bytes instanceof ArrayBuffer) {
      buf = Buffer.from(bytes);
    } else if (typeof bytes === "string") {
      buf = Buffer.from(bytes, "base64");
    } else {
      throw codedError("INVALID_MEDIA", "embedMedia bytes must be a Buffer, Uint8Array, ArrayBuffer, or base64 string");
    }
    if (buf.length === 0) {
      throw codedError("INVALID_MEDIA", "Media payload is empty");
    }
    if (buf.length > maxBytes) {
      throw codedError("MEDIA_TOO_LARGE", `Media payload exceeds ${maxBytes} byte safety limit (${buf.length} bytes)`);
    }
    return buf;
  }

  if (typeof mediaPath !== "string" || !mediaPath.trim()) {
    throw codedError("INVALID_MEDIA", "embedMedia requires bytes or a readable mediaPath");
  }

  let info;
  try {
    info = await stat(mediaPath);
  } catch (error) {
    throw codedError("MEDIA_UNREADABLE", `Cannot access media file "${mediaPath}": ${error?.message ?? error}`);
  }
  if (!info.isFile()) {
    throw codedError("INVALID_MEDIA", `Media path is not a regular file: ${mediaPath}`);
  }
  if (info.size === 0) {
    throw codedError("INVALID_MEDIA", `Media file is empty: ${mediaPath}`);
  }
  if (info.size > maxBytes) {
    throw codedError("MEDIA_TOO_LARGE", `Media file exceeds ${maxBytes} byte safety limit (${info.size} bytes)`);
  }

  try {
    return await readFile(mediaPath);
  } catch (error) {
    throw codedError("MEDIA_UNREADABLE", `Cannot read media file "${mediaPath}": ${error?.message ?? error}`);
  }
}

export function l2Normalize(vec) {
  if (!vec || typeof vec.length !== "number" || vec.length === 0) {
    throw codedError("INVALID_VECTOR", "Vector must be a non-empty numeric array");
  }
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) throw codedError("INVALID_VECTOR", `Non-finite vector component at index ${i}`);
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Array(vec.length);
  if (norm === 0) {
    out.fill(0);
    return out;
  }
  for (let i = 0; i < vec.length; i++) out[i] = Number(vec[i]) / norm;
  return out;
}

/**
 * Matryoshka Representation Learning (MRL) truncation:
 * slices the leading `dims` coordinates and re-normalizes with L2 norm.
 */
export function truncateAndNormalize(vec, dims = FAST_DIM) {
  if (!Number.isInteger(dims) || dims < 1) {
    throw codedError("INVALID_VECTOR", `Target dimension must be a positive integer (got ${dims})`);
  }
  if (!vec || typeof vec.length !== "number" || vec.length < dims) {
    throw codedError("INVALID_VECTOR", `Cannot truncate vector of length ${vec?.length ?? 0} to ${dims}`);
  }
  return l2Normalize(Array.from({ length: dims }, (_, i) => vec[i]));
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    throw codedError("INVALID_VECTOR", "Cosine similarity requires equal non-empty vectors");
  }
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export function toPgVector(vec) {
  if (!vec || typeof vec.length !== "number" || vec.length === 0) {
    throw codedError("INVALID_VECTOR", "Cannot serialize empty vector");
  }
  const parts = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) throw codedError("INVALID_VECTOR", `Non-finite vector value at index ${i}`);
    parts[i] = v;
  }
  return `[${parts.join(",")}]`;
}

export function formatDocumentInput({ title = "", text = "" } = {}) {
  const cleanTitle = String(title ?? "").trim() || "none";
  const cleanText = String(text ?? "").trim();
  return `title: ${cleanTitle} | text: ${cleanText}`;
}

export function formatQueryInput(probe, { task = "search" } = {}) {
  const cleanProbe = String(probe ?? "").trim();
  const prefix = task === "code" ? "task: code retrieval | query: " : "task: search result | query: ";
  return `${prefix}${cleanProbe}`;
}

export function formatEmbeddingInput({ mode = "document", title = "", text = "", task = "search", media = null } = {}) {
  if (mode === "media") return media;
  if (mode === "query") return formatQueryInput(text, { task });
  return formatDocumentInput({ title, text });
}

function isOpenAiEndpoint(url) {
  const lower = url.toLowerCase();
  return lower.endsWith("/embeddings") || lower.endsWith("/v1") || lower.includes("/v1/");
}

function buildEmbedEndpoint(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, "");
  if (clean.includes("generativelanguage.googleapis.com") || clean.endsWith(":embedContent")) {
    return { url: clean, style: "google" };
  }
  if (clean.endsWith("/api/embed") || clean.endsWith("/api/embeddings") || clean.endsWith("/embeddings")) {
    return { url: clean, style: clean.includes("/api/") ? "ollama" : "openai" };
  }
  if (isOpenAiEndpoint(clean)) {
    return { url: `${clean}/embeddings`, style: "openai" };
  }
  return { url: `${clean}/api/embed`, style: "ollama" };
}

function toDualVectors(rawVec, expectedDim = FULL_DIM) {
  if (!rawVec || rawVec.length < FAST_DIM) {
    throw codedError("INVALID_VECTOR", `Embedding vector length ${rawVec?.length ?? 0} is smaller than ${FAST_DIM}`);
  }
  let normalized = rawVec;
  if (rawVec.length > expectedDim) {
    normalized = rawVec.slice(0, expectedDim);
  } else if (rawVec.length !== expectedDim) {
    throw codedError("INVALID_VECTOR", `Expected ${expectedDim}d embedding vector, got ${rawVec.length}d`);
  }
  const emb768 = l2Normalize(normalized);
  const emb256 = truncateAndNormalize(emb768, FAST_DIM);
  return { emb768, emb256 };
}

export class EmbeddingClient {
  constructor({
    url = process.env.KENWISE_EMBED_URL || null,
    model = process.env.KENWISE_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    apiKey = process.env.KENWISE_EMBED_API_KEY || null,
    connections = null,
    localRuntime = null,
    env = process.env,
    autoProbe = true,
    allowRemote = null,
    ollamaUrl = LOCAL_OLLAMA_URL,
    provider = null,
    fetchImpl = fetch,
    timeoutMs = 30_000,
    dimensions = FULL_DIM,
  } = {}) {
    this.url = url ? String(url).trim() : null;
    this.model = String(model || DEFAULT_EMBED_MODEL).trim();
    this.apiKey = apiKey || null;
    this.connections = connections;
    this.localRuntime = localRuntime;
    this.env = env;
    this.autoProbe = Boolean(autoProbe);
    this.allowRemote = allowRemote === null
      ? String(env?.KENWISE_EMBED_ALLOW_REMOTE ?? "").trim() === "1"
      : Boolean(allowRemote);
    this.ollamaUrl = String(ollamaUrl || LOCAL_OLLAMA_URL).replace(/\/+$/, "");
    this.provider = provider;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.dimensions = dimensions;
    this._detected = undefined;
    this._detectPromise = null;
  }

  isConfigured() {
    return Boolean(this.provider || this.url || this.localRuntime?.isAvailable?.() || this._detected);
  }

  status() {
    let activeBackend = null;
    let model = this.model;
    if (this.provider) {
      activeBackend = "provider";
    } else if (this.url) {
      activeBackend = buildEmbedEndpoint(this.url).style;
    } else if (this.localRuntime?.isAvailable?.()) {
      activeBackend = "local_runtime";
      model = this.localRuntime.modelName || this.model;
    } else if (this._detected?.kind) {
      activeBackend = this._detected.kind;
      model = this._detected.model || this.model;
    }
    return {
      configured: Boolean(activeBackend),
      activeBackend,
      model,
      localRuntime: this.localRuntime?.status?.() ?? null,
    };
  }

  async resolveBackend() {
    if (this.provider) return { kind: "provider", model: this.model };
    if (this.url) {
      const { url, style } = buildEmbedEndpoint(this.url);
      return { kind: style, url, model: this.model, apiKey: this.apiKey };
    }
    if (this.localRuntime?.isAvailable?.()) {
      return {
        kind: "local_runtime",
        model: this.localRuntime.modelName || this.model,
      };
    }
    if (!this.autoProbe) return null;
    if (this._detected !== undefined) return this._detected;
    if (!this._detectPromise) {
      this._detectPromise = this._autoDetect().then((found) => {
        this._detected = found;
        return found;
      }).catch(() => {
        this._detected = null;
        return null;
      }).finally(() => {
        this._detectPromise = null;
      });
    }
    return this._detectPromise;
  }

  async isAvailable() {
    return Boolean(await this.resolveBackend());
  }

  async _autoDetect() {
    // 1. Probe local Ollama once lazily for embeddinggemma
    try {
      const response = await this.fetchImpl(`${this.ollamaUrl}/api/tags`, {
        method: "GET",
        signal: AbortSignal.timeout(OLLAMA_PROBE_TIMEOUT_MS),
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        const models = Array.isArray(data?.models) ? data.models : [];
        const match = models.find((entry) => String(entry?.name ?? entry?.model ?? "").toLowerCase().includes(this.model.toLowerCase()));
        if (match) {
          return {
            kind: "ollama",
            url: `${this.ollamaUrl}/api/embed`,
            model: match.name || match.model || this.model,
            apiKey: null,
          };
        }
      }
    } catch {}

    // 2. Remote embedding endpoints require explicit opt-in (`allowRemote: true` or `KENWISE_EMBED_ALLOW_REMOTE=1`).
    // Having a chat provider API key must never silently send personal archive history to a remote embedding API.
    if (!this.allowRemote) {
      return null;
    }

    // 3. Opted-in remote OpenAI API key (connections store or env)
    const openAiKey = (await this.connections?.resolveApiKey?.("openai").catch(() => null)) || this.env?.OPENAI_API_KEY || null;
    if (openAiKey) {
      return {
        kind: "openai",
        url: "https://api.openai.com/v1/embeddings",
        model: "text-embedding-3-small",
        apiKey: openAiKey,
        requestDimensions: this.dimensions,
      };
    }

    // 4. Opted-in remote Google / Gemini API key
    const googleKey =
      (await this.connections?.resolveApiKey?.("google").catch(() => null)) ||
      this.env?.GEMINI_API_KEY ||
      this.env?.GOOGLE_API_KEY ||
      null;
    if (googleKey) {
      return {
        kind: "google",
        url: "https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent",
        model: "models/text-embedding-004",
        apiKey: googleKey,
        requestDimensions: this.dimensions,
      };
    }

    // 5. Graceful FTS-only fallback
    return null;
  }

  async _callEndpoint(inputs, { mode = "text" } = {}) {
    const backend = await this.resolveBackend();
    if (!backend) {
      throw codedError("EMBEDDING_NOT_CONFIGURED", "No embedding backend available (FTS-only fallback active)");
    }
    if (backend.kind === "provider") {
      const vectors = await this.provider({ inputs, mode, model: backend.model });
      if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
        throw codedError("EMBEDDING_FAILED", "Embedding provider returned mismatched vector count");
      }
      return vectors;
    }

    if (backend.kind === "local_runtime") {
      if (mode === "media") {
        const results = [];
        for (const item of inputs) {
          results.push(await this.localRuntime.embedMedia(item));
        }
        return results;
      }
      const vectors = await this.localRuntime.embedText(inputs);
      if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
        throw codedError("EMBEDDING_FAILED", "Local embed runtime returned mismatched vector count");
      }
      return vectors;
    }

    if (backend.kind === "openai" && mode === "media") {
      throw codedError("EMBEDDING_MEDIA_UNSUPPORTED", "OpenAI embeddings endpoint supports text only (media embeddings unsupported)");
    }

    if (backend.kind === "google") {
      const results = [];
      for (const item of inputs) {
        const parts = mode === "media"
          ? [{ inlineData: { mimeType: item.mimeType, data: item.base64 } }]
          : [{ text: typeof item === "string" ? item : JSON.stringify(item) }];
        const endpointUrl = backend.apiKey
          ? `${backend.url}${backend.url.includes("?") ? "&" : "?"}key=${encodeURIComponent(backend.apiKey)}`
          : backend.url;
        const response = await this.fetchImpl(endpointUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: backend.model,
            content: { parts },
            outputDimensionality: backend.requestDimensions ?? this.dimensions,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).slice(0, 240);
          if (mode === "media" && (response.status === 400 || response.status === 415 || response.status === 422 || response.status === 501)) {
            throw codedError("EMBEDDING_MEDIA_UNSUPPORTED", `Google embedding media unsupported (HTTP ${response.status}): ${detail}`);
          }
          throw codedError("EMBEDDING_FAILED", `Google embedding HTTP ${response.status}: ${detail}`);
        }
        const payload = await response.json();
        const values = payload?.embedding?.values;
        if (!Array.isArray(values)) throw codedError("EMBEDDING_FAILED", "Unrecognized Google embedding response");
        results.push(values);
      }
      return results;
    }

    const headers = { "Content-Type": "application/json" };
    if (backend.apiKey) headers.Authorization = `Bearer ${backend.apiKey}`;
    let body;
    if (backend.kind === "openai") {
      body = {
        model: backend.model,
        input: inputs,
        ...(backend.requestDimensions ? { dimensions: backend.requestDimensions } : {}),
      };
    } else if (mode === "media") {
      const allImages = inputs.every((item) => String(item?.mimeType ?? "").startsWith("image/"));
      body = allImages
        ? { model: backend.model, input: "", images: inputs.map((item) => item.base64) }
        : {
            model: backend.model,
            input: inputs.map((item) => ({ mime_type: item.mimeType, data: item.base64 })),
          };
    } else {
      body = { model: backend.model, input: inputs.length === 1 ? inputs[0] : inputs };
    }

    const response = await this.fetchImpl(backend.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 240);
      if (mode === "media" && (response.status === 400 || response.status === 415 || response.status === 422 || response.status === 501)) {
        throw codedError("EMBEDDING_MEDIA_UNSUPPORTED", `Ollama endpoint does not support media embedding (HTTP ${response.status}): ${detail}`);
      }
      throw codedError("EMBEDDING_FAILED", `Embedding endpoint HTTP ${response.status}: ${detail}`);
    }
    const payload = await response.json();
    if (backend.kind === "openai" && Array.isArray(payload.data)) {
      return payload.data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => item.embedding);
    }
    if (Array.isArray(payload.embeddings)) return payload.embeddings;
    if (Array.isArray(payload.embedding)) return [payload.embedding];
    throw codedError("EMBEDDING_FAILED", "Unrecognized embedding response format");
  }

  async modelTag() {
    const backend = await this.resolveBackend().catch(() => null);
    if (!backend) return null;
    return `${backend.kind}:${backend.model}`;
  }

  async embedDocument({ title = "", text = "" } = {}) {
    const input = formatDocumentInput({ title, text });
    const [vec] = await this._callEndpoint([input], { mode: "document" });
    const embModel = await this.modelTag();
    return { ...toDualVectors(vec, this.dimensions), input, embModel };
  }

  async embedQuery(probe, { task = "search" } = {}) {
    const input = formatQueryInput(probe, { task });
    const [vec] = await this._callEndpoint([input], { mode: "query" });
    const embModel = await this.modelTag();
    return { ...toDualVectors(vec, this.dimensions), input, embModel };
  }

  async embedMedia({ mediaPath = null, mimeType = null, bytes = null, maxBytes = MAX_MEDIA_BYTES } = {}) {
    const resolvedMime = detectMimeType(mediaPath, mimeType);
    if (!resolvedMime) {
      throw codedError("INVALID_MEDIA", "Unable to determine mimeType for media embedding; specify mimeType or a supported file extension");
    }
    const buf = await resolveMediaBytes({ mediaPath, bytes, maxBytes });
    const base64 = buf.toString("base64");
    const mediaPayload = formatEmbeddingInput({
      mode: "media",
      media: { mediaPath, mimeType: resolvedMime, bytes: buf, base64 },
    });
    const [vec] = await this._callEndpoint([mediaPayload], { mode: "media" });
    const embModel = await this.modelTag();
    return { ...toDualVectors(vec, this.dimensions), mimeType: resolvedMime, bytes: buf.length, embModel };
  }
}
