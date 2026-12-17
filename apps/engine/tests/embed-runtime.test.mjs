import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DeepArchive } from "../lib/deep-archive.mjs";
import {
  EMBED_MODELS,
  EmbedModelManager,
  LocalEmbedRuntime,
  discoverEmbedBinary,
  poolNormalizedVectors,
  resolveModelsDir,
} from "../lib/embed-runtime.mjs";
import { EmbeddingQueue } from "../lib/embedding-queue.mjs";
import { EmbeddingClient, FAST_DIM, FULL_DIM } from "../lib/embeddings.mjs";
import { openStore } from "../lib/store.mjs";

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeUnitVec(slot = 0, dims = FULL_DIM) {
  const vec = new Array(dims).fill(0);
  vec[slot] = 1;
  return vec;
}

function startMockArtifactServer(files) {
  const requests = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    requests.push({ pathname, range: req.headers.range ?? null });
    const payload = files[pathname];
    if (!payload) {
      res.writeHead(404);
      res.end("not found");
      return;
    }

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(String(rangeHeader));
      if (!match) {
        res.writeHead(416, { "Content-Range": `bytes */${payload.length}` });
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(payload.length - 1, Number(match[2])) : payload.length - 1;
      if (start >= payload.length || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${payload.length}` });
        res.end();
        return;
      }
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Accept-Ranges": "bytes",
      });
      res.end(slice);
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(payload.length),
      "Accept-Ranges": "bytes",
    });
    // Send in 2 chunks to exercise streaming progress callbacks.
    const mid = Math.max(1, Math.floor(payload.length / 2));
    res.write(payload.subarray(0, mid));
    setTimeout(() => res.end(payload.subarray(mid)), 5);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolvePromise({
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function writeMockSidecarBinary(dir) {
  const scriptPath = join(dir, "mock-embedd");
  const source = `#!${process.execPath}
import { createServer } from "node:http";

const args = process.argv.slice(2);
function flag(name, fallback = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const host = flag("--host", "127.0.0.1");
const port = Number(flag("--port", "0"));
const model = flag("--model", "");
const mmproj = flag("--mmproj", null);

function makeVec(slot, extraSlot = null) {
  const vec = new Array(768).fill(0);
  vec[slot] = 0.8;
  if (extraSlot !== null) vec[extraSlot] = 0.6;
  return vec;
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", model, mmproj: Boolean(mmproj) }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/embeddings") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    const data = [];
    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i];
      if (item && typeof item === "object") {
        if (!mmproj) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "mmproj not loaded" }));
          return;
        }
        const isAudio = String(item.mime_type || "").startsWith("audio/");
        data.push({ index: i, embedding: makeVec(isAudio ? 4 : 2, 10) });
      } else {
        const text = String(item || "");
        data.push({ index: i, embedding: makeVec(text.includes("query:") ? 1 : 0, 5) });
      }
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data }));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(port, host);
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("EmbedModelManager handles progress, resumable .part downloads, concurrent dedupe, lazy mmproj, and SHA-256 verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kw-embed-models-"));
  const textBytes = Buffer.alloc(64 * 1024, 0x42);
  for (let i = 0; i < textBytes.length; i += 97) textBytes[i] = i & 0xff;
  const mmprojBytes = Buffer.alloc(32 * 1024, 0x55);

  const server = await startMockArtifactServer({
    "/text.gguf": textBytes,
    "/mmproj.gguf": mmprojBytes,
  });

  try {
    assert.equal(resolveModelsDir({ KENWISE_MODELS_DIR: dir }), dir);
    assert.equal(
      resolveModelsDir({ XDG_CACHE_HOME: join(dir, "xdg") }),
      join(dir, "xdg", "kenwise", "models")
    );

    const textSha = sha256Hex(textBytes);
    const mmprojSha = sha256Hex(mmprojBytes);

    // 1) Corrupt SHA-256 rejection deletes .part and leaves textReady=false
    const badMgr = new EmbedModelManager({
      modelsDir: join(dir, "bad"),
      env: {
        KENWISE_EMBED_TEXT_URL: `${server.baseUrl}/text.gguf`,
        KENWISE_EMBED_TEXT_SHA256: "0".repeat(64),
      },
    });
    await assert.rejects(() => badMgr.ensureModel("text"), { code: "MODEL_CHECKSUM_MISMATCH" });
    assert.equal(badMgr.status().textReady, false);
    assert.equal(existsSync(`${badMgr.modelPath("text")}.part`), false);
    assert.equal(badMgr.status().activeDownload?.state, "error");

    // 2) Resumable .part download + concurrent caller dedupe + progress events + SHA-256 pass
    const goodDir = join(dir, "good");
    const goodMgr = new EmbedModelManager({
      modelsDir: goodDir,
      env: {
        KENWISE_EMBED_TEXT_URL: `${server.baseUrl}/text.gguf`,
        KENWISE_EMBED_TEXT_SHA256: textSha,
        KENWISE_EMBED_MMPROJ_URL: `${server.baseUrl}/mmproj.gguf`,
        KENWISE_EMBED_MMPROJ_SHA256: mmprojSha,
      },
    });

    // Seed partial .part with first 20 KB to exercise Range resume
    const partialBytes = 20 * 1024;
    const textPart = `${goodMgr.modelPath("text")}.part`;
    mkdirSync(goodDir, { recursive: true });
    writeFileSync(textPart, textBytes.subarray(0, partialBytes));

    const reqCountBefore = server.requests.length;
    const progressEventsA = [];
    const progressEventsB = [];
    const [resA, resB] = await Promise.all([
      goodMgr.ensureModel("text", { onProgress: (ev) => progressEventsA.push(ev) }),
      goodMgr.ensureModel("text", { onProgress: (ev) => progressEventsB.push(ev) }),
    ]);

    assert.equal(resA.path, goodMgr.modelPath("text"));
    assert.equal(resB.path, goodMgr.modelPath("text"));
    assert.equal(resA.sha256, textSha);
    assert.equal(server.requests.length - reqCountBefore, 1, "concurrent callers must share one HTTP download");
    assert.equal(server.requests.at(-1).range, `bytes=${partialBytes}-`, "must send HTTP Range resume header");
    assert.equal(existsSync(textPart), false, ".part file must be atomically renamed away");
    assert.deepEqual(readFileSync(goodMgr.modelPath("text")), textBytes);
    assert.ok(progressEventsA.some((e) => e.state === "downloading" && e.downloadedBytes === textBytes.length));
    assert.ok(progressEventsA.some((e) => e.state === "verifying" && e.percent === 100));
    assert.ok(progressEventsB.length > 0, "deduped second caller also receives progress events");

    const stAfterText = goodMgr.status();
    assert.equal(stAfterText.textReady, true);
    assert.equal(stAfterText.mmprojReady, false, "mmproj must remain lazily undownloaded");
    assert.equal(stAfterText.activeDownload, null);

    // 3) Lazy mmproj download on demand
    const mmRes = await goodMgr.ensureModel("mmproj");
    assert.equal(mmRes.sha256, mmprojSha);
    assert.equal(goodMgr.status().mmprojReady, true);
    assert.equal(EMBED_MODELS.text.filename, "embeddinggemma-2-Q8_0.gguf");
    assert.equal(EMBED_MODELS.mmproj.filename, "mmproj-embeddinggemma-2-Q8_0.gguf");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalEmbedRuntime lazily starts sidecar, embeds text + media, auto-unloads when idle, and transparently wakes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kw-embed-rt-"));
  const modelsDir = join(dir, "models");
  const mockBin = writeMockSidecarBinary(dir);

  const modelManager = new EmbedModelManager({
    modelsDir,
    env: {},
  });
  // Pre-seed text + mmproj files on disk so LocalEmbedRuntime can run offline in CI
  mkdirSync(modelsDir, { recursive: true });
  writeFileSync(modelManager.modelPath("text"), Buffer.from("fake-gguf-text"));
  writeFileSync(modelManager.modelPath("mmproj"), Buffer.from("fake-gguf-mmproj"));

  const samplePng = join(dir, "diagram.png");
  writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  assert.equal(discoverEmbedBinary({ env: { KENWISE_EMBED_BIN: mockBin } }), mockBin);

  const runtime = new LocalEmbedRuntime({
    modelManager,
    env: { KENWISE_EMBED_BIN: mockBin },
    idleUnloadMs: 140,
    startTimeoutMs: 5_000,
    requestTimeoutMs: 5_000,
  });

  try {
    // 1) Not running until first request (lazy startup)
    assert.equal(runtime.isAvailable(), true);
    assert.equal(runtime.status().running, false);
    assert.equal(runtime.status().startCount, 0);

    // 2) First text embed starts text-only sidecar
    const textVecs = await runtime.embedText(["title: Test | text: hello world"]);
    assert.equal(textVecs.length, 1);
    assert.equal(textVecs[0].length, FULL_DIM);
    assert.equal(runtime.status().running, true);
    assert.equal(runtime.status().multimodalLoaded, false);
    assert.equal(runtime.status().startCount, 1);

    // 3) Multimodal embed upgrades sidecar with --mmproj and embeds image
    const mediaVec = await runtime.embedMedia({ mediaPath: samplePng, mimeType: "image/png" });
    assert.equal(mediaVec.length, FULL_DIM);
    assert.equal(runtime.status().running, true);
    assert.equal(runtime.status().multimodalLoaded, true);
    assert.equal(runtime.status().startCount, 2);

    // 4) Idle auto-unload drops sidecar process after idleUnloadMs
    await new Promise((r) => setTimeout(r, 260));
    const idleStatus = runtime.status();
    assert.equal(idleStatus.running, false, "sidecar must auto-unload after idleUnloadMs");
    assert.equal(idleStatus.state, "idle");
    assert.ok(idleStatus.unloadCount >= 1);

    // 5) Transparent wake on next embed call
    const wokeVecs = await runtime.embedText(["task: search result | query: wake up"]);
    assert.equal(wokeVecs.length, 1);
    assert.equal(wokeVecs[0].length, FULL_DIM);
    assert.equal(runtime.status().running, true);
    assert.equal(runtime.status().startCount, 3);

    // 6) Video vector pooling helper averages & L2-normalizes cleanly
    const pooled = poolNormalizedVectors([makeUnitVec(0), makeUnitVec(1)]);
    assert.equal(pooled.length, FULL_DIM);
    const norm = Math.sqrt(pooled.reduce((s, x) => s + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-6);
    assert.ok(Math.abs(pooled[0] - Math.SQRT1_2) < 1e-6);
    assert.ok(Math.abs(pooled[1] - Math.SQRT1_2) < 1e-6);
  } finally {
    await runtime.stop();
    assert.equal(runtime.status().running, false);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("EmbeddingQueue persists across reopen, syncs unembedded archive items, backfills, and enforces exponential retry backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kw-embed-queue-"));
  const dbPath = join(dir, "engine.db");
  let nowMs = Date.parse("2026-12-15T12:00:00.000Z");

  // 1) Enqueue while backend unavailable, then close & reopen SQLite store to verify durability
  let store = openStore({ path: dbPath });
  const archive = await DeepArchive.open();
  try {
    const itemA = await archive.indexArchiveItem({
      kind: "doc",
      title: "Offline architecture note",
      preview: "Indexed while EmbeddingGemma 2 was still downloading.",
      body: "Full offline note body waiting for vector backfill.",
    });
    const itemB = await archive.indexArchiveItem({
      kind: "episode",
      title: "Legacy episode without vectors",
      preview: "Legacy archive item missing emb_768.",
      body: "Conversation episode from before local runtime was installed.",
    });

    const queue1 = new EmbeddingQueue({
      store,
      deepArchive: archive,
      embeddings: new EmbeddingClient({ url: null, autoProbe: false }),
      clock: () => nowMs,
    });

    const qItem = queue1.enqueue({
      itemId: itemA.id,
      kind: "doc",
      title: itemA.title,
      text: itemA.body,
    });
    assert.equal(qItem.status, "pending");
    assert.equal(qItem.attempts, 0);

    // While backend is unavailable, processBatch defers cleanly without burning attempts
    const deferred = await queue1.processBatch({ limit: 16 });
    assert.equal(deferred.backendAvailable, false);
    assert.equal(deferred.deferred, 1);
    assert.equal(queue1.get(itemA.id).attempts, 0);

    store.close();
    store = openStore({ path: dbPath });

    // 2) Reopen: itemA persisted; syncMissingFromArchive picks up legacy itemB directly from DeepArchive
    let failCount = 0;
    const flakyEmbeddings = new EmbeddingClient({
      autoProbe: false,
      provider: async ({ inputs }) => {
        if (String(inputs[0]).includes("Legacy episode") && failCount < 2) {
          failCount += 1;
          throw new Error(`transient sidecar hiccup #${failCount}`);
        }
        return [makeUnitVec(String(inputs[0]).includes("Legacy episode") ? 2 : 1)];
      },
    });

    const queue2 = new EmbeddingQueue({
      store,
      deepArchive: archive,
      embeddings: flakyEmbeddings,
      retryDelaysMs: [30_000, 120_000, 600_000],
      maxAttempts: 3,
      clock: () => nowMs,
    });

    assert.equal(queue2.get(itemA.id)?.status, "pending", "queued item must survive store reopen");
    const synced = await queue2.syncMissingFromArchive();
    assert.equal(synced.scanned, 2);
    assert.equal(synced.enqueued, 1, "itemA already queued; itemB newly enqueued");
    assert.equal(queue2.stats().pending, 2);

    // Batch 1: itemA succeeds, itemB fails attempt 1 -> scheduled +30s
    const b1 = await queue2.processBatch({ limit: 16 });
    assert.equal(b1.succeeded, 1);
    assert.equal(b1.retried, 1);
    assert.equal(queue2.get(itemA.id).status, "done");
    const remainingAfterB1 = await archive.listUnembeddedItems();
    assert.deepEqual(remainingAfterB1.map((x) => x.id), [itemB.id]);

    const bAfter1 = queue2.get(itemB.id);
    assert.equal(bAfter1.status, "pending");
    assert.equal(bAfter1.attempts, 1);
    assert.equal(bAfter1.nextRetryAt, new Date(nowMs + 30_000).toISOString());

    // Before backoff elapses (+10s): not due yet
    nowMs += 10_000;
    assert.equal(queue2.stats().due, 0);
    const bEarly = await queue2.processBatch();
    assert.equal(bEarly.processed, 0);

    // Advance past 30s backoff: attempt 2 fails -> scheduled +120s (2m)
    nowMs += 25_000;
    assert.equal(queue2.stats().due, 1);
    const b2 = await queue2.processBatch();
    assert.equal(b2.retried, 1);
    const bAfter2 = queue2.get(itemB.id);
    assert.equal(bAfter2.attempts, 2);
    assert.equal(bAfter2.nextRetryAt, new Date(nowMs + 120_000).toISOString());

    // Advance past 2m backoff: attempt 3 succeeds!
    nowMs += 125_000;
    queue2.kick();
    await queue2.whenIdle();
    assert.equal(queue2.get(itemB.id).status, "done");
    assert.equal(queue2.stats().done, 2);
    assert.equal(queue2.stats().pending, 0);
    assert.equal((await archive.listUnembeddedItems()).length, 0, "all archive items now have emb_768");

    // 3) Exhausting maxAttempts marks item as permanently failed
    const alwaysFailQueue = new EmbeddingQueue({
      store,
      deepArchive: archive,
      embeddings: new EmbeddingClient({
        autoProbe: false,
        provider: async () => { throw new Error("permanent failure"); },
      }),
      retryDelaysMs: [1_000],
      maxAttempts: 2,
      clock: () => nowMs,
    });
    alwaysFailQueue.enqueue({ itemId: "bad-item", kind: "doc", title: "Broken", text: "nope" });
    await alwaysFailQueue.processBatch();
    assert.equal(alwaysFailQueue.get("bad-item").status, "pending");
    nowMs += 2_000;
    await alwaysFailQueue.processBatch();
    assert.equal(alwaysFailQueue.get("bad-item").status, "failed");
    assert.equal(alwaysFailQueue.stats().failed, 1);
    alwaysFailQueue.stop();
  } finally {
    await archive.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("EmbeddingClient prefers on-device localRuntime over Ollama, OpenAI, and Google by default and exposes status()", async () => {
  let networkCalls = 0;
  let localReady = true;
  const localTextCalls = [];

  const mockRuntime = {
    modelName: "embeddinggemma-2",
    isAvailable: () => localReady,
    status: () => ({
      available: localReady,
      running: localReady,
      state: localReady ? "running" : "stopped",
      model: "embeddinggemma-2",
    }),
    embedText: async (inputs) => {
      localTextCalls.push(...inputs);
      return inputs.map(() => makeUnitVec(9));
    },
    embedMedia: async () => makeUnitVec(11),
  };

  // Even when Ollama, OpenAI, AND Google keys are all present, localRuntime wins as #1 default
  const client = new EmbeddingClient({
    url: null,
    localRuntime: mockRuntime,
    env: {
      OPENAI_API_KEY: "sk-should-not-be-used",
      GEMINI_API_KEY: "gemini-should-not-be-used",
    },
    fetchImpl: async () => {
      networkCalls += 1;
      return new Response(JSON.stringify({ models: [{ name: "embeddinggemma:latest" }] }), { status: 200 });
    },
  });

  const backend = await client.resolveBackend();
  assert.equal(backend.kind, "local_runtime");
  assert.equal(networkCalls, 0, "must not probe Ollama or call cloud APIs when localRuntime is available");

  const status = client.status();
  assert.equal(status.configured, true);
  assert.equal(status.activeBackend, "local_runtime");
  assert.equal(status.model, "embeddinggemma-2");
  assert.equal(status.localRuntime.available, true);

  const docRes = await client.embedDocument({ title: "Local First", text: "On-device EmbeddingGemma 2" });
  assert.equal(docRes.emb768.length, FULL_DIM);
  assert.equal(docRes.emb256.length, FAST_DIM);
  assert.equal(localTextCalls.length, 1);
  assert.match(localTextCalls[0], /^title: Local First \| text:/);

  // Explicit KENWISE_EMBED_URL overrides localRuntime when set
  const overrideClient = new EmbeddingClient({
    url: "http://127.0.0.1:11434/api/embed",
    localRuntime: mockRuntime,
    autoProbe: false,
  });
  assert.equal((await overrideClient.resolveBackend()).kind, "ollama");
  assert.equal(overrideClient.status().activeBackend, "ollama");

  // When localRuntime finishes downloading later, client seamlessly switches to local_runtime
  localReady = false;
  const lazyClient = new EmbeddingClient({
    url: null,
    localRuntime: mockRuntime,
    env: {},
    fetchImpl: async () => { throw new Error("no ollama"); },
  });
  assert.equal(await lazyClient.isAvailable(), false);
  assert.equal(lazyClient.status().activeBackend, null);

  localReady = true;
  assert.equal((await lazyClient.resolveBackend()).kind, "local_runtime");
  assert.equal(lazyClient.status().activeBackend, "local_runtime");
});
