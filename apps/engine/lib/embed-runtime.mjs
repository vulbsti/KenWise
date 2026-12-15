import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { open as openFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLoopbackHost } from "./file-permissions.mjs";
import { codedError } from "./store.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

export const DEFAULT_LOCAL_EMBED_MODEL = "embeddinggemma-2";
export const DEFAULT_IDLE_UNLOAD_MS = 5 * 60 * 1000;
const DEFAULT_CTX_SIZE = 4096;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 3_000;

export const EMBED_MODELS = Object.freeze({
  text: Object.freeze({
    modality: "text",
    name: "EmbeddingGemma 2 (Text Q8_0)",
    filename: "embeddinggemma-2-Q8_0.gguf",
    defaultUrl: "https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/main/embeddinggemma-2-Q8_0.gguf",
    urlEnv: "KENWISE_EMBED_TEXT_URL",
    sha256Env: "KENWISE_EMBED_TEXT_SHA256",
    estimatedBytes: 295 * 1024 * 1024,
  }),
  mmproj: Object.freeze({
    modality: "mmproj",
    name: "EmbeddingGemma 2 Multimodal Projector (Vision+Audio Q8_0)",
    filename: "mmproj-embeddinggemma-2-Q8_0.gguf",
    defaultUrl: "https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/resolve/main/mmproj-embeddinggemma-2-Q8_0.gguf",
    urlEnv: "KENWISE_EMBED_MMPROJ_URL",
    sha256Env: "KENWISE_EMBED_MMPROJ_SHA256",
    estimatedBytes: 275 * 1024 * 1024,
  }),
});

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
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
};

function inferMimeType(mediaPath = null, mimeType = null) {
  if (typeof mimeType === "string" && mimeType.trim()) {
    return mimeType.split(";")[0].trim().toLowerCase();
  }
  if (typeof mediaPath === "string" && mediaPath.trim()) {
    const ext = extname(mediaPath.trim()).toLowerCase();
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return null;
}

export function resolveModelsDir(env = process.env) {
  if (env?.KENWISE_MODELS_DIR && String(env.KENWISE_MODELS_DIR).trim()) {
    return resolve(String(env.KENWISE_MODELS_DIR).trim());
  }
  if (env?.XDG_CACHE_HOME && String(env.XDG_CACHE_HOME).trim()) {
    return join(resolve(String(env.XDG_CACHE_HOME).trim()), "kenwise", "models");
  }
  return join(homedir(), ".cache", "kenwise", "models");
}

export function getModelSpec(modality = "text", { env = process.env, overrides = null } = {}) {
  const base = EMBED_MODELS[modality];
  if (!base) {
    throw codedError("INVALID_EMBED_MODALITY", `Unsupported embed model modality: ${modality}`);
  }
  const override = overrides?.[modality] ?? {};
  const url = String(override.url || env?.[base.urlEnv] || base.defaultUrl).trim();
  const rawSha = override.sha256 ?? env?.[base.sha256Env] ?? null;
  const sha256 = rawSha && String(rawSha).trim() ? String(rawSha).trim().toLowerCase() : null;
  const filename = String(override.filename || base.filename).trim();
  return {
    ...base,
    filename,
    url,
    sha256,
    estimatedBytes: override.estimatedBytes ?? base.estimatedBytes,
  };
}

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function discoverEmbedBinary({ binPath = null, projectRoot = REPO_ROOT, env = process.env } = {}) {
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const candidates = [];

  if (binPath && String(binPath).trim()) {
    candidates.push(resolve(String(binPath).trim()));
  }
  if (env?.KENWISE_EMBED_BIN && String(env.KENWISE_EMBED_BIN).trim()) {
    candidates.push(resolve(String(env.KENWISE_EMBED_BIN).trim()));
  }
  if (projectRoot) {
    candidates.push(join(projectRoot, "runtime", `embedd${exeSuffix}`));
    candidates.push(join(projectRoot, "runtime", `llama-server${exeSuffix}`));
    if (exeSuffix) {
      candidates.push(join(projectRoot, "runtime", "embedd"));
      candidates.push(join(projectRoot, "runtime", "llama-server"));
    }
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const pathEnv = String(env?.PATH ?? "");
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, `llama-server${exeSuffix}`);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  const handle = await openFile(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

function parseContentRangeTotal(headerValue) {
  if (!headerValue) return null;
  const match = /\/(\d+)$/.exec(String(headerValue).trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function parseContentLength(headerValue) {
  if (!headerValue) return null;
  const n = Number(String(headerValue).trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function computePercent(downloadedBytes, totalBytes) {
  if (!totalBytes || totalBytes <= 0) return null;
  return Math.min(100, Math.round((downloadedBytes / totalBytes) * 1000) / 10);
}

export class EmbedModelManager {
  constructor({
    modelsDir = null,
    env = process.env,
    models = null,
    fetchImpl = fetch,
    onProgress = null,
    log = () => {},
  } = {}) {
    this.env = env;
    this.modelsDir = modelsDir ? resolve(modelsDir) : resolveModelsDir(env);
    this.modelOverrides = models;
    this.fetchImpl = fetchImpl;
    this.defaultOnProgress = onProgress;
    this.log = log;
    this._inflight = new Map();
    this._listeners = new Map();
    this._activeDownload = null;
  }

  getSpec(modality = "text") {
    return getModelSpec(modality, { env: this.env, overrides: this.modelOverrides });
  }

  modelPath(modality = "text") {
    const spec = this.getSpec(modality);
    return join(this.modelsDir, spec.filename);
  }

  isReady(modality = "text") {
    try {
      const p = this.modelPath(modality);
      const info = statSync(p);
      return info.isFile() && info.size > 0;
    } catch {
      return false;
    }
  }

  status() {
    const textPath = this.modelPath("text");
    const mmprojPath = this.modelPath("mmproj");
    return {
      modelsDir: this.modelsDir,
      textReady: this.isReady("text"),
      mmprojReady: this.isReady("mmproj"),
      textPath,
      mmprojPath,
      activeDownload: this._activeDownload ? { ...this._activeDownload } : null,
    };
  }

  _emitProgress(modality, snapshot) {
    this._activeDownload = snapshot ? { ...snapshot } : null;
    if (!snapshot) return;
    if (typeof this.defaultOnProgress === "function") {
      try { this.defaultOnProgress({ ...snapshot }); } catch {}
    }
    const listeners = this._listeners.get(modality);
    if (listeners) {
      for (const fn of listeners) {
        try { fn({ ...snapshot }); } catch {}
      }
    }
  }

  async ensureModel(modality = "text", { onProgress = null, fetchImpl = null, signal = null } = {}) {
    const spec = this.getSpec(modality);
    const finalPath = join(this.modelsDir, spec.filename);

    if (this.isReady(modality)) {
      const info = statSync(finalPath);
      return { path: finalPath, modality, cached: true, bytes: info.size, sha256: spec.sha256 };
    }

    if (!this._listeners.has(modality)) this._listeners.set(modality, new Set());
    if (typeof onProgress === "function") this._listeners.get(modality).add(onProgress);

    let promise = this._inflight.get(modality);
    if (!promise) {
      promise = this._downloadModel(modality, spec, finalPath, {
        fetchImpl: fetchImpl || this.fetchImpl,
        signal,
      }).finally(() => {
        this._inflight.delete(modality);
        this._listeners.delete(modality);
      });
      this._inflight.set(modality, promise);
    }

    try {
      return await promise;
    } finally {
      if (typeof onProgress === "function") {
        this._listeners.get(modality)?.delete(onProgress);
      }
    }
  }

  /**
   * Fire-and-forget helper so Engine startup can kick off background model download
   * without ever failing boot.
   */
  startBackgroundDownload(modality = "text", opts = {}) {
    if (this.isReady(modality)) return Promise.resolve({ path: this.modelPath(modality), modality, cached: true });
    return this.ensureModel(modality, opts).catch((error) => {
      this.log?.(`Background embed model download failed (${modality}): ${error?.message ?? error}`);
      return null;
    });
  }

  async _downloadModel(modality, spec, finalPath, { fetchImpl, signal }) {
    mkdirSync(this.modelsDir, { recursive: true, mode: 0o700 });
    const partPath = `${finalPath}.part`;

    let existingBytes = 0;
    if (existsSync(partPath)) {
      try {
        const st = statSync(partPath);
        if (st.isFile() && st.size > 0) existingBytes = st.size;
      } catch {
        existingBytes = 0;
      }
    }

    let downloadedBytes = existingBytes;
    let totalBytes = null;

    this._emitProgress(modality, {
      modality,
      state: "downloading",
      downloadedBytes,
      totalBytes,
      percent: null,
      error: null,
    });

    try {
      let attemptRestart = false;
      let alreadyComplete = false;

      for (let pass = 0; pass < 2; pass++) {
        const headers = {};
        if (existingBytes > 0 && !attemptRestart) {
          headers.Range = `bytes=${existingBytes}-`;
        }

        const response = await fetchImpl(spec.url, {
          method: "GET",
          headers,
          redirect: "follow",
          signal: signal ?? undefined,
        });

        if (response.status === 416 && existingBytes > 0 && !attemptRestart) {
          const rangeTotal = parseContentRangeTotal(response.headers.get("content-range"));
          if (rangeTotal && rangeTotal === existingBytes) {
            totalBytes = rangeTotal;
            downloadedBytes = existingBytes;
            alreadyComplete = true;
            break;
          }
          rmSync(partPath, { force: true });
          existingBytes = 0;
          downloadedBytes = 0;
          attemptRestart = true;
          continue;
        }

        if (!response.ok && response.status !== 206) {
          const detail = (await response.text().catch(() => "")).slice(0, 200);
          throw codedError("MODEL_DOWNLOAD_FAILED", `Failed to download ${modality} model (HTTP ${response.status}): ${detail}`);
        }

        const resumed = response.status === 206 && existingBytes > 0 && !attemptRestart;
        const contentLength = parseContentLength(response.headers.get("content-length"));
        const rangeTotal = parseContentRangeTotal(response.headers.get("content-range"));

        if (resumed) {
          downloadedBytes = existingBytes;
          totalBytes = rangeTotal ?? (contentLength !== null ? existingBytes + contentLength : null);
        } else {
          existingBytes = 0;
          downloadedBytes = 0;
          totalBytes = contentLength;
        }

        this._emitProgress(modality, {
          modality,
          state: "downloading",
          downloadedBytes,
          totalBytes,
          percent: computePercent(downloadedBytes, totalBytes),
          error: null,
        });

        const handle = await openFile(partPath, resumed ? "a" : "w", 0o600);
        try {
          if (response.body && typeof response.body.getReader === "function") {
            const reader = response.body.getReader();
            while (true) {
              if (signal?.aborted) {
                await reader.cancel().catch(() => {});
                throw codedError("MODEL_DOWNLOAD_ABORTED", `Download aborted for ${modality} model`);
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                await handle.write(value, 0, value.byteLength);
                downloadedBytes += value.byteLength;
                this._emitProgress(modality, {
                  modality,
                  state: "downloading",
                  downloadedBytes,
                  totalBytes,
                  percent: computePercent(downloadedBytes, totalBytes),
                  error: null,
                });
              }
            }
          } else {
            const buf = Buffer.from(await response.arrayBuffer());
            if (buf.length > 0) {
              await handle.write(buf, 0, buf.length);
              downloadedBytes += buf.length;
              this._emitProgress(modality, {
                modality,
                state: "downloading",
                downloadedBytes,
                totalBytes: totalBytes ?? downloadedBytes,
                percent: computePercent(downloadedBytes, totalBytes ?? downloadedBytes),
                error: null,
              });
            }
          }
          await handle.sync().catch(() => {});
        } finally {
          await handle.close();
        }
        break;
      }

      if (!alreadyComplete && downloadedBytes === 0) {
        rmSync(partPath, { force: true });
        throw codedError("MODEL_DOWNLOAD_FAILED", `Downloaded ${modality} model is empty`);
      }

      let verifiedSha256 = null;
      if (spec.sha256) {
        this._emitProgress(modality, {
          modality,
          state: "verifying",
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          percent: 100,
          error: null,
        });
        const actualSha256 = await computeFileSha256(partPath);
        if (actualSha256 !== spec.sha256) {
          rmSync(partPath, { force: true });
          throw codedError(
            "MODEL_CHECKSUM_MISMATCH",
            `SHA-256 mismatch for ${modality} model: expected ${spec.sha256}, got ${actualSha256}`
          );
        }
        verifiedSha256 = actualSha256;
      }

      renameSync(partPath, finalPath);
      this._activeDownload = null;
      return {
        path: finalPath,
        modality,
        cached: false,
        bytes: downloadedBytes,
        sha256: verifiedSha256,
      };
    } catch (error) {
      this._emitProgress(modality, {
        modality,
        state: "error",
        downloadedBytes,
        totalBytes,
        percent: computePercent(downloadedBytes, totalBytes),
        error: error?.message ?? String(error),
      });
      throw error;
    }
  }
}

function l2NormalizeLocal(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) {
      throw codedError("INVALID_VECTOR", `Non-finite vector value at index ${i}`);
    }
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return new Array(vec.length).fill(0);
  return vec.map((v) => Number(v) / norm);
}

/**
 * Averages L2-normalized embedding vectors and re-normalizes the pooled result.
 */
export function poolNormalizedVectors(vectors) {
  if (!Array.isArray(vectors) || vectors.length === 0) {
    throw codedError("INVALID_VECTOR", "poolNormalizedVectors requires at least one vector");
  }
  const normalized = vectors.map((vec) => l2NormalizeLocal(vec));
  const dims = normalized[0].length;
  if (dims === 0) {
    throw codedError("INVALID_VECTOR", "Cannot pool empty vectors");
  }
  const sum = new Array(dims).fill(0);
  for (const vec of normalized) {
    if (vec.length !== dims) {
      throw codedError("INVALID_VECTOR", `Vector dimension mismatch while pooling (${vec.length} vs ${dims})`);
    }
    for (let i = 0; i < dims; i++) sum[i] += vec[i];
  }
  for (let i = 0; i < dims; i++) sum[i] /= normalized.length;
  return l2NormalizeLocal(sum);
}

function execFileAsync(execFileImpl, file, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) rejectPromise(Object.assign(error, { stdout, stderr }));
      else resolvePromise({ stdout, stderr });
    });
  });
}

/**
 * Extracts up to `maxFrames` keyframes + optional mono WAV audio clip from a video
 * using `ffmpeg` when available. Callers MUST invoke `result.cleanup()` in a `finally` block.
 */
export async function sampleVideoMedia(
  mediaPath,
  {
    maxFrames = 4,
    includeAudio = true,
    maxAudioSeconds = 30,
    ffmpegBin = "ffmpeg",
    ffprobeBin = "ffprobe",
    execFileImpl = execFile,
    timeoutMs = 20_000,
  } = {}
) {
  if (typeof mediaPath !== "string" || !mediaPath.trim()) {
    throw codedError("INVALID_MEDIA", "sampleVideoMedia requires a readable mediaPath");
  }

  const workDir = mkdtempSync(join(tmpdir(), "kw-video-sample-"));
  const cleanup = () => {
    try { rmSync(workDir, { recursive: true, force: true }); } catch {}
  };

  try {
    let durationSec = null;
    try {
      const probe = await execFileAsync(
        execFileImpl,
        ffprobeBin,
        [
          "-v", "error",
          "-show_entries", "format=duration",
          "-of", "default=noprint_wrappers=1:nokey=1",
          mediaPath,
        ],
        { timeout: Math.min(timeoutMs, 5_000) }
      );
      const parsed = Number(String(probe.stdout ?? "").trim());
      if (Number.isFinite(parsed) && parsed > 0) durationSec = parsed;
    } catch {
      // ffprobe is optional; fall back to fixed fps sampling below.
    }

    const frameCount = Math.max(1, Math.min(8, Number(maxFrames) || 4));
    const fps = durationSec && durationSec > 0 ? Math.max(0.05, frameCount / durationSec) : 1;
    const framePattern = join(workDir, "frame-%02d.jpg");

    await execFileAsync(
      execFileImpl,
      ffmpegBin,
      [
        "-v", "error",
        "-i", mediaPath,
        "-vf", `fps=${fps.toFixed(4)}`,
        "-frames:v", String(frameCount),
        "-q:v", "3",
        framePattern,
      ],
      { timeout: timeoutMs }
    );

    const frameFiles = readdirSync(workDir)
      .filter((name) => name.startsWith("frame-") && name.endsWith(".jpg"))
      .sort()
      .slice(0, frameCount);

    const frames = frameFiles.map((name) => {
      const fullPath = join(workDir, name);
      const bytes = readFileSync(fullPath);
      return {
        mediaPath: fullPath,
        mimeType: "image/jpeg",
        bytes,
        base64: bytes.toString("base64"),
      };
    });

    let audio = null;
    if (includeAudio) {
      const audioPath = join(workDir, "audio.wav");
      try {
        await execFileAsync(
          execFileImpl,
          ffmpegBin,
          [
            "-v", "error",
            "-i", mediaPath,
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-t", String(maxAudioSeconds),
            "-f", "wav",
            audioPath,
          ],
          { timeout: timeoutMs }
        );
        if (existsSync(audioPath)) {
          const bytes = readFileSync(audioPath);
          if (bytes.length > 44) {
            audio = {
              mediaPath: audioPath,
              mimeType: "audio/wav",
              bytes,
              base64: bytes.toString("base64"),
            };
          }
        }
      } catch {
        // Video may have no audio track; continue with keyframes only.
      }
    }

    if (frames.length === 0 && !audio) {
      throw codedError("VIDEO_SAMPLE_EMPTY", `No keyframes or audio extracted from ${mediaPath}`);
    }

    return { frames, audio, durationSec, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function findFreeLoopbackPort(host = "127.0.0.1") {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.once("error", rejectPromise);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) rejectPromise(closeErr);
        else resolvePromise(port);
      });
    });
  });
}

function extractEmbeddings(payload) {
  if (Array.isArray(payload?.data)) {
    return payload.data
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((entry) => entry.embedding);
  }
  if (Array.isArray(payload?.embeddings)) return payload.embeddings;
  if (Array.isArray(payload?.embedding)) return [payload.embedding];
  if (Array.isArray(payload) && payload.length > 0 && Array.isArray(payload[0]?.embedding)) {
    return payload
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((entry) => entry.embedding);
  }
  throw codedError("EMBEDDING_FAILED", "Unrecognized local embed sidecar response format");
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export class LocalEmbedRuntime {
  constructor({
    modelManager = null,
    env = process.env,
    projectRoot = REPO_ROOT,
    binPath = null,
    host = "127.0.0.1",
    port = 0,
    ctxSize = DEFAULT_CTX_SIZE,
    idleUnloadMs = DEFAULT_IDLE_UNLOAD_MS,
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    autoDownload = true,
    spawnImpl = spawn,
    execFileImpl = execFile,
    fetchImpl = fetch,
    clock = () => Date.now(),
    log = () => {},
  } = {}) {
    assertLoopbackHost(host);
    this.env = env;
    this.projectRoot = projectRoot;
    this.binPath = binPath;
    this.host = host;
    this.configuredPort = Number(port) || 0;
    this.ctxSize = Number(ctxSize) || DEFAULT_CTX_SIZE;
    this.idleUnloadMs = Math.max(0, Number(idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS));
    this.startTimeoutMs = Number(startTimeoutMs) || DEFAULT_START_TIMEOUT_MS;
    this.requestTimeoutMs = Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
    this.autoDownload = Boolean(autoDownload);
    this.spawnImpl = spawnImpl;
    this.execFileImpl = execFileImpl;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.log = log;
    this.modelManager = modelManager || new EmbedModelManager({ env, fetchImpl, log });
    this.modelName = DEFAULT_LOCAL_EMBED_MODEL;

    this.state = "stopped"; // stopped | starting | running | idle | error
    this.lastUsedAt = null;
    this._proc = null;
    this._port = null;
    this._multimodalLoaded = false;
    this._startPromise = null;
    this._stopPromise = null;
    this._idleTimer = null;
    this._inflightRequests = 0;
    this._startCount = 0;
    this._unloadCount = 0;
    this._lastError = null;
  }

  resolveBinary() {
    return discoverEmbedBinary({
      binPath: this.binPath,
      projectRoot: this.projectRoot,
      env: this.env,
    });
  }

  /**
   * Returns true when the local sidecar binary is present and the text model is ready
   * on disk (or sidecar is already running). Does NOT block on model downloads.
   */
  isAvailable() {
    if (this._proc && this.state === "running") return true;
    return Boolean(this.resolveBinary() && this.modelManager.isReady("text"));
  }

  status() {
    return {
      available: this.isAvailable(),
      running: Boolean(this._proc && this.state === "running"),
      state: this.state,
      model: this.modelName,
      binaryPath: this.resolveBinary(),
      host: this.host,
      port: this._port,
      multimodalLoaded: this._multimodalLoaded,
      lastUsedAt: this.lastUsedAt ? new Date(this.lastUsedAt).toISOString() : null,
      idleUnloadMs: this.idleUnloadMs,
      startCount: this._startCount,
      unloadCount: this._unloadCount,
      lastError: this._lastError,
      models: this.modelManager.status(),
    };
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _touch() {
    this.lastUsedAt = this.clock();
    this._scheduleIdleCheck();
  }

  _scheduleIdleCheck() {
    this._clearIdleTimer();
    if (!this._proc || this.idleUnloadMs <= 0) return;
    const elapsed = this.lastUsedAt ? Math.max(0, this.clock() - this.lastUsedAt) : 0;
    const remaining = Math.max(10, this.idleUnloadMs - elapsed);
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      this.checkIdle().catch(() => {});
    }, remaining);
    this._idleTimer.unref?.();
  }

  async checkIdle() {
    if (!this._proc || this.state !== "running" || this.idleUnloadMs <= 0) return false;
    if (this._inflightRequests > 0) {
      this._scheduleIdleCheck();
      return false;
    }
    const elapsed = this.lastUsedAt ? this.clock() - this.lastUsedAt : 0;
    if (elapsed >= this.idleUnloadMs) {
      await this.stop({ reason: "idle" });
      return true;
    }
    this._scheduleIdleCheck();
    return false;
  }

  async ensureStarted({ multimodal = false } = {}) {
    if (this._stopPromise) await this._stopPromise;

    if (this._proc && this.state === "running") {
      if (!multimodal || this._multimodalLoaded) {
        this._touch();
        return { host: this.host, port: this._port, multimodalLoaded: this._multimodalLoaded };
      }
      // Upgrade running text-only sidecar to multimodal when mmproj is needed.
      await this.stop({ reason: "upgrade_multimodal" });
    }

    if (this._startPromise) {
      await this._startPromise;
      if (multimodal && !this._multimodalLoaded) {
        await this.stop({ reason: "upgrade_multimodal" });
      } else {
        this._touch();
        return { host: this.host, port: this._port, multimodalLoaded: this._multimodalLoaded };
      }
    }

    this._startPromise = this._startSidecar({ multimodal }).finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _startSidecar({ multimodal = false } = {}) {
    const binary = this.resolveBinary();
    if (!binary) {
      const err = codedError(
        "EMBED_BINARY_NOT_FOUND",
        "Local embed runtime binary (embedd / llama-server) not found; set KENWISE_EMBED_BIN or install llama-server"
      );
      this._lastError = err.message;
      this.state = "error";
      throw err;
    }

    let textPath = this.modelManager.modelPath("text");
    if (!this.modelManager.isReady("text")) {
      if (!this.autoDownload) {
        throw codedError("EMBED_MODEL_NOT_READY", `Text embedding model not downloaded: ${textPath}`);
      }
      const res = await this.modelManager.ensureModel("text");
      textPath = res.path;
    }

    let mmprojPath = null;
    if (multimodal) {
      if (this.modelManager.isReady("mmproj")) {
        mmprojPath = this.modelManager.modelPath("mmproj");
      } else if (this.autoDownload) {
        const res = await this.modelManager.ensureModel("mmproj");
        mmprojPath = res.path;
      } else {
        throw codedError("EMBED_MMPROJ_NOT_READY", "Multimodal projector (mmproj) not downloaded");
      }
    }

    const port = this.configuredPort || await findFreeLoopbackPort(this.host);
    const args = [
      "--model", textPath,
      ...(mmprojPath ? ["--mmproj", mmprojPath] : []),
      "--embeddings",
      "--ctx-size", String(this.ctxSize),
      "--host", this.host,
      "--port", String(port),
    ];

    this.state = "starting";
    this._lastError = null;

    let stderrTail = "";
    let exitedEarly = null;

    const proc = this.spawnImpl(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    proc.stderr?.on("data", (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-1024);
    });
    proc.stdout?.on("data", () => {});

    const onExit = (code, signal) => {
      exitedEarly = { code, signal };
      if (this._proc === proc) {
        this._proc = null;
        this._port = null;
        this._multimodalLoaded = false;
        this._clearIdleTimer();
        if (this.state === "running") {
          this.state = "stopped";
        }
      }
    };
    proc.once("exit", onExit);
    proc.once("error", (err) => {
      exitedEarly = { error: err };
    });

    this._proc = proc;
    this._port = port;
    this._multimodalLoaded = Boolean(mmprojPath);

    try {
      await this._waitForReady({ host: this.host, port, getExited: () => exitedEarly, getStderr: () => stderrTail });
      this.state = "running";
      this._startCount += 1;
      this._touch();
      return { host: this.host, port, multimodalLoaded: this._multimodalLoaded };
    } catch (error) {
      this._lastError = error?.message ?? String(error);
      this.state = "error";
      await this.stop({ reason: "start_failed" }).catch(() => {});
      throw error;
    }
  }

  async _waitForReady({ host, port, getExited, getStderr }) {
    const deadline = Date.now() + this.startTimeoutMs;
    const healthUrl = `http://${host}:${port}/health`;
    const modelsUrl = `http://${host}:${port}/v1/models`;

    while (Date.now() < deadline) {
      const exited = getExited();
      if (exited) {
        const detail = exited.error?.message || `code=${exited.code} signal=${exited.signal}`;
        throw codedError(
          "EMBED_RUNTIME_EXITED",
          `Local embed sidecar exited before becoming ready (${detail}): ${getStderr().trim()}`
        );
      }

      try {
        const res = await this.fetchImpl(healthUrl, {
          method: "GET",
          signal: AbortSignal.timeout(1_000),
        });
        if (res.ok) return;
        if (res.status === 404) {
          const mRes = await this.fetchImpl(modelsUrl, {
            method: "GET",
            signal: AbortSignal.timeout(1_000),
          });
          if (mRes.ok) return;
        }
      } catch {
        // Sidecar is still binding its loopback socket.
      }
      await sleep(40);
    }

    throw codedError(
      "EMBED_RUNTIME_TIMEOUT",
      `Local embed sidecar failed to become ready within ${this.startTimeoutMs}ms: ${getStderr().trim()}`
    );
  }

  async _postEmbeddings(body) {
    const url = `http://${this.host}:${this._port}/v1/embeddings`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 240);
      if (response.status === 400 || response.status === 415 || response.status === 422 || response.status === 501) {
        throw codedError("EMBEDDING_MEDIA_UNSUPPORTED", `Local embed sidecar rejected input (HTTP ${response.status}): ${detail}`);
      }
      throw codedError("EMBEDDING_FAILED", `Local embed sidecar HTTP ${response.status}: ${detail}`);
    }
    const payload = await response.json();
    return extractEmbeddings(payload);
  }

  async embedText(inputs) {
    const list = Array.isArray(inputs) ? inputs : [inputs];
    if (list.length === 0) return [];

    this._inflightRequests += 1;
    try {
      await this.ensureStarted({ multimodal: false });
      this._touch();
      const vectors = await this._postEmbeddings({
        model: this.modelName,
        input: list.map((item) => String(item ?? "")),
      });
      if (vectors.length !== list.length) {
        throw codedError("EMBEDDING_FAILED", `Local embed sidecar returned ${vectors.length} vectors for ${list.length} inputs`);
      }
      this._touch();
      return vectors;
    } finally {
      this._inflightRequests = Math.max(0, this._inflightRequests - 1);
      this._scheduleIdleCheck();
    }
  }

  async _embedSingleMediaPart({ mimeType, base64 }) {
    const dataUri = `data:${mimeType};base64,${base64}`;
    const isImage = mimeType.startsWith("image/");
    const isAudio = mimeType.startsWith("audio/");
    const part = isImage
      ? { type: "image_url", mime_type: mimeType, image_url: { url: dataUri }, data: base64 }
      : isAudio
        ? { type: "input_audio", mime_type: mimeType, input_audio: { data: base64, format: mimeType.split("/")[1] || "wav" }, data: base64 }
        : { type: "media", mime_type: mimeType, data_uri: dataUri, data: base64 };

    const vectors = await this._postEmbeddings({
      model: this.modelName,
      input: [part],
    });
    if (!vectors.length || !Array.isArray(vectors[0])) {
      throw codedError("EMBEDDING_FAILED", "Local embed sidecar returned empty multimodal embedding");
    }
    return vectors[0];
  }

  async embedMedia({ mediaPath = null, mimeType = null, bytes = null, base64 = null } = {}) {
    const resolvedMime = inferMimeType(mediaPath, mimeType);
    if (!resolvedMime) {
      throw codedError("INVALID_MEDIA", "Local embedMedia requires mimeType or a supported file extension");
    }

    this._inflightRequests += 1;
    try {
      await this.ensureStarted({ multimodal: true });
      this._touch();

      if (resolvedMime.startsWith("video/") && mediaPath) {
        let sampled = null;
        try {
          sampled = await sampleVideoMedia(mediaPath, { execFileImpl: this.execFileImpl });
          const vectors = [];
          for (const frame of sampled.frames) {
            vectors.push(await this._embedSingleMediaPart({ mimeType: frame.mimeType, base64: frame.base64 }));
          }
          if (sampled.audio) {
            vectors.push(await this._embedSingleMediaPart({ mimeType: sampled.audio.mimeType, base64: sampled.audio.base64 }));
          }
          this._touch();
          return poolNormalizedVectors(vectors);
        } catch (sampleErr) {
          // If ffmpeg is unavailable or input is a synthetic/unsupported container, fall back to direct payload.
          this.log?.(`Video sampling unavailable (${sampleErr?.message ?? sampleErr}); falling back to direct media embed`);
        } finally {
          sampled?.cleanup?.();
        }
      }

      let encoded = typeof base64 === "string" && base64.length > 0 ? base64 : null;
      if (!encoded) {
        if (bytes !== null && bytes !== undefined) {
          if (Buffer.isBuffer(bytes)) encoded = bytes.toString("base64");
          else if (bytes instanceof Uint8Array) encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
          else if (bytes instanceof ArrayBuffer) encoded = Buffer.from(bytes).toString("base64");
          else if (typeof bytes === "string") encoded = bytes;
        } else if (mediaPath) {
          encoded = readFileSync(mediaPath).toString("base64");
        }
      }
      if (!encoded) {
        throw codedError("INVALID_MEDIA", "embedMedia requires mediaPath, bytes, or base64");
      }

      const vec = await this._embedSingleMediaPart({ mimeType: resolvedMime, base64: encoded });
      this._touch();
      return vec;
    } finally {
      this._inflightRequests = Math.max(0, this._inflightRequests - 1);
      this._scheduleIdleCheck();
    }
  }

  async stop({ reason = "stop" } = {}) {
    this._clearIdleTimer();
    if (this._stopPromise) return this._stopPromise;

    const proc = this._proc;
    this._proc = null;
    this._port = null;
    this._multimodalLoaded = false;

    if (!proc) {
      if (reason === "idle") this.state = "idle";
      else if (reason !== "start_failed" && reason !== "upgrade_multimodal") this.state = "stopped";
      return;
    }

    this._stopPromise = (async () => {
      if (proc.exitCode === null && !proc.killed) {
        await new Promise((resolvePromise) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(killTimer);
            resolvePromise();
          };
          proc.once("exit", finish);
          const killTimer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            finish();
          }, STOP_GRACE_MS);
          killTimer.unref?.();
          try { proc.kill("SIGTERM"); } catch { finish(); }
        });
      }
      if (reason === "idle") {
        this._unloadCount += 1;
        this.state = "idle";
      } else if (reason !== "start_failed" && reason !== "upgrade_multimodal") {
        this.state = "stopped";
      }
    })().finally(() => {
      this._stopPromise = null;
    });

    return this._stopPromise;
  }
}
