import { codedError } from "./store.mjs";

export const FULL_DIM = 768;
export const FAST_DIM = 256;
export const DEFAULT_EMBED_MODEL = "embeddinggemma";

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
  if (rawVec.length !== expectedDim) {
    throw codedError("INVALID_VECTOR", `Expected ${expectedDim}d embedding vector, got ${rawVec.length}d`);
  }
  const emb768 = l2Normalize(rawVec);
  const emb256 = truncateAndNormalize(emb768, FAST_DIM);
  return { emb768, emb256 };
}

export class EmbeddingClient {
  constructor({
    url = process.env.KENWISE_EMBED_URL || null,
    model = process.env.KENWISE_EMBED_MODEL || DEFAULT_EMBED_MODEL,
    apiKey = process.env.KENWISE_EMBED_API_KEY || null,
    provider = null,
    fetchImpl = fetch,
    timeoutMs = 30_000,
    dimensions = FULL_DIM,
  } = {}) {
    this.url = url ? String(url).trim() : null;
    this.model = String(model || DEFAULT_EMBED_MODEL).trim();
    this.apiKey = apiKey || null;
    this.provider = provider;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.dimensions = dimensions;
  }

  isConfigured() {
    return Boolean(this.provider || this.url);
  }

  async _callEndpoint(inputs, { mode = "text" } = {}) {
    if (this.provider) {
      const vectors = await this.provider({ inputs, mode, model: this.model });
      if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
        throw codedError("EMBEDDING_FAILED", "Embedding provider returned mismatched vector count");
      }
      return vectors;
    }
    if (!this.url) {
      throw codedError("EMBEDDING_NOT_CONFIGURED", "Set KENWISE_EMBED_URL (or pass an embedding provider) to compute EmbeddingGemma 2 vectors");
    }

    const { url, style } = buildEmbedEndpoint(this.url);
    const headers = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const body = style === "openai"
      ? { model: this.model, input: inputs }
      : { model: this.model, input: inputs.length === 1 ? inputs[0] : inputs };

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 240);
      throw codedError("EMBEDDING_FAILED", `Embedding endpoint HTTP ${response.status}: ${detail}`);
    }
    const payload = await response.json();
    if (style === "openai" && Array.isArray(payload.data)) {
      return payload.data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => item.embedding);
    }
    if (Array.isArray(payload.embeddings)) return payload.embeddings;
    if (Array.isArray(payload.embedding)) return [payload.embedding];
    throw codedError("EMBEDDING_FAILED", "Unrecognized embedding response format");
  }

  async embedDocument({ title = "", text = "" } = {}) {
    const input = formatDocumentInput({ title, text });
    const [vec] = await this._callEndpoint([input], { mode: "document" });
    return { ...toDualVectors(vec, this.dimensions), input };
  }

  async embedQuery(probe, { task = "search" } = {}) {
    const input = formatQueryInput(probe, { task });
    const [vec] = await this._callEndpoint([input], { mode: "query" });
    return { ...toDualVectors(vec, this.dimensions), input };
  }

  async embedMedia({ mediaPath = null, mimeType = null, bytes = null } = {}) {
    const mediaPayload = formatEmbeddingInput({ mode: "media", media: { mediaPath, mimeType, bytes } });
    const [vec] = await this._callEndpoint([mediaPayload], { mode: "media" });
    return toDualVectors(vec, this.dimensions);
  }
}
