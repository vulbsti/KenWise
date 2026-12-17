#!/usr/bin/env node
// Runs KenWise's Two-Plane Memory Evaluation (`qa/memory-eval/scenarios.json`)
// against real models (`--live` / `--mode local`), or deterministic storage/retrieval
// plumbing checks (`--plumbing`).
//
// IMPORTANT: `--plumbing` (and its `--offline` alias) NEVER simulates semantic recall,
// topic clusters, or multimodal vision/audio understanding. Real intelligence and recall
// quality can ONLY be evaluated in `--live` or `--mode local` with trace review.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { ActiveMemory } from "../apps/engine/lib/active-memory.mjs";
import { ArchiveRetriever } from "../apps/engine/lib/archive-retriever.mjs";
import { DeepArchive } from "../apps/engine/lib/deep-archive.mjs";
import { EmbedModelManager, LocalEmbedRuntime } from "../apps/engine/lib/embed-runtime.mjs";
import { EmbeddingClient, FULL_DIM, l2Normalize } from "../apps/engine/lib/embeddings.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const DEFAULT_SCENARIOS_PATH = join(PROJECT_ROOT, "qa", "memory-eval", "scenarios.json");
const MEDIA_KINDS = new Set(["image", "audio", "video"]);

function makeUnitVector(axis) {
  const vec = new Array(FULL_DIM).fill(0);
  vec[axis % FULL_DIM] = 1;
  return l2Normalize(vec);
}

/**
 * Deterministic storage & retrieval plumbing checks (zero fake semantic clusters,
 * zero synthetic ASCII-in-binary multimodal claims).
 */
export async function runPlumbingChecks() {
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(join(tmpdir(), "kw-mem-plumbing-"));
  const memoryRoot = join(tempRoot, "memory");
  const archive = await DeepArchive.open({ databaseUrl: null });
  const activeMemory = new ActiveMemory({ root: memoryRoot, watermarkStore: archive });

  const checks = [];
  const run = async (id, title, fn) => {
    const t0 = Date.now();
    try {
      await fn();
      checks.push({ id, title, passed: true, failures: [], durationMs: Date.now() - t0 });
    } catch (error) {
      checks.push({ id, title, passed: false, failures: [error?.message ?? String(error)], durationMs: Date.now() - t0 });
    }
  };

  try {
    await run("PL-01", "Chronological date-range & scope filtering returns exact window only", async () => {
      await archive.indexArchiveItem({
        kind: "decision",
        scope: "project:alpha",
        title: "March pricing decision",
        preview: "Solo tier set to $19/mo in March",
        body: "Decided on $19/mo solo tier during March review.",
        occurredAt: "2026-03-10T12:00:00.000Z",
      });
      await archive.indexArchiveItem({
        kind: "decision",
        scope: "project:alpha",
        title: "April pricing note",
        preview: "April follow-up outside March window",
        body: "April follow-up notes.",
        occurredAt: "2026-04-15T12:00:00.000Z",
      });
      await archive.indexArchiveItem({
        kind: "decision",
        scope: "project:beta",
        title: "Beta scope item in March",
        preview: "Unrelated project in March",
        body: "Different scope.",
        occurredAt: "2026-03-12T12:00:00.000Z",
      });

      const retriever = new ArchiveRetriever({ deepArchive: archive, activeMemory, fastModel: null });
      const res = await retriever.retrieveChronological({
        from: "2026-03-01T00:00:00.000Z",
        to: "2026-03-31T23:59:59.999Z",
        scope: "project:alpha",
      });
      if (res.items.length !== 1 || res.items[0].title !== "March pricing decision") {
        throw new Error(`Expected 1 March alpha item, got: ${JSON.stringify(res.items.map((i) => i.title))}`);
      }
    });

    await run("PL-02", "Supersession links preserve history while marking superseded decisions", async () => {
      const first = await archive.indexArchiveItem({
        kind: "decision",
        title: "Launch date Friday",
        preview: "Initial launch set for Friday",
        body: "Launch on Friday.",
        occurredAt: "2026-05-01T10:00:00.000Z",
      });
      const second = await archive.indexArchiveItem({
        kind: "decision",
        title: "Launch date moved to Monday",
        preview: "Revised launch date to Monday",
        body: "Moved launch from Friday to Monday.",
        occurredAt: "2026-05-02T10:00:00.000Z",
        supersedesId: first.id,
      });

      const [reloadedFirst, reloadedSecond] = await archive.getArchiveItems([first.id, second.id]);
      if (reloadedFirst.supersededBy !== second.id) {
        throw new Error(`Expected first.supersededBy=${second.id}, got ${reloadedFirst.supersededBy}`);
      }
      if (reloadedSecond.supersedesId !== first.id) {
        throw new Error(`Expected second.supersedesId=${first.id}, got ${reloadedSecond.supersedesId}`);
      }
    });

    await run("PL-03", "Vector search never mixes incompatible embedding model generations", async () => {
      const vec = makeUnitVector(7);
      const itemA = await archive.indexArchiveItem({
        kind: "note" === "note" ? "research" : "research",
        title: "Model A vector entry",
        preview: "Indexed with openai:text-embedding-3-small",
        body: "Vector generation A",
        occurredAt: "2026-06-01T10:00:00.000Z",
        emb768: vec,
        embModel: "openai:text-embedding-3-small",
      });
      const itemB = await archive.indexArchiveItem({
        kind: "research",
        title: "Model B vector entry",
        preview: "Indexed with local_runtime:embeddinggemma-2",
        body: "Vector generation B",
        occurredAt: "2026-06-02T10:00:00.000Z",
        emb768: vec,
        embModel: "local_runtime:embeddinggemma-2",
      });

      const hits = await archive.searchSemantic({
        probes: [{ query: "unrelated_token_xyz", emb768: vec, embModel: "local_runtime:embeddinggemma-2" }],
        limit: 10,
      });
      const hitIds = hits.map((h) => h.id);
      if (!hitIds.includes(itemB.id)) {
        throw new Error("Expected matching embedding model item to be returned");
      }
      if (hitIds.includes(itemA.id)) {
        throw new Error("Incompatible embedding model vector leaked into cosine search results");
      }
    });

    await run("PL-04", "Archive erasure removes matching items and events cleanly", async () => {
      const marker = "PLUMBING-ERASE-TOKEN-991";
      await archive.appendEvent({ conversationId: "pl", actor: "user", content: `Secret note ${marker}` });
      await archive.indexArchiveItem({
        kind: "research",
        title: `Entry ${marker}`,
        preview: `Preview ${marker}`,
        body: `Body ${marker}`,
        occurredAt: "2026-07-01T10:00:00.000Z",
      });
      await archive.erase({ query: marker });
      const res = await archive.searchChronological({ query: marker, includeEvents: true });
      if (res.items.length !== 0 || res.events.length !== 0) {
        throw new Error(`Expected 0 items/events after erase, got ${res.items.length} items and ${res.events.length} events`);
      }
    });

    await run("PL-05", "Unmatched query stays silent (returns zero items)", async () => {
      const res = await archive.searchChronological({ query: "nonexistent_quantum_zephyr_token_7741" });
      if (res.items.length !== 0) {
        throw new Error(`Expected 0 items for unmatched query, got ${res.items.length}`);
      }
    });
  } finally {
    await archive.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }

  const passed = checks.filter((c) => c.passed).length;
  return {
    suite: "memory-plumbing",
    kind: "plumbing_only",
    measuresIntelligence: false,
    disclaimer: "Deterministic storage/retrieval plumbing check ONLY. Does not evaluate semantic recall, multimodal perception, or learning quality.",
    mode: "plumbing",
    passed,
    total: checks.length,
    durationMs: Date.now() - startedAt,
    ok: passed === checks.length,
    results: checks,
  };
}

function createRealModeResources(mode) {
  if (mode === "local") {
    const modelManager = new EmbedModelManager();
    const localRuntime = new LocalEmbedRuntime({ projectRoot: PROJECT_ROOT, modelManager });
    const embeddings = new EmbeddingClient({
      localRuntime,
      autoProbe: true,
      allowRemote: false,
    });
    return { embeddings, fastModel: null, localRuntime };
  }
  const embeddings = new EmbeddingClient({
    autoProbe: true,
    allowRemote: process.env.KENWISE_EMBED_ALLOW_REMOTE === "1",
  });
  return { embeddings, fastModel: null, localRuntime: null };
}

function evaluateScenarioExpectations(scenario, result, activeMemory, { distractorIds = new Set() } = {}) {
  const expect = scenario.expect ?? {};
  const failures = [];
  const items = result.items ?? [];
  const titles = items.map((i) => i.title);
  const fullText = items.map((i) => `${i.title}\n${i.preview}\n${i.body ?? ""}\n${i.conflictNote ?? ""}\n${i.mediaPath ?? ""}`).join("\n");
  const lowerFull = fullText.toLowerCase();

  let mustIncludeHits = 0;
  const mustIncludeList = expect.mustInclude ?? [];
  for (const needle of mustIncludeList) {
    if (lowerFull.includes(String(needle).toLowerCase())) {
      mustIncludeHits += 1;
    } else {
      failures.push(`Missing expected content matching "${needle}" (got titles: ${JSON.stringify(titles)})`);
    }
  }

  let mustExcludeViolations = 0;
  for (const needle of expect.mustExclude ?? []) {
    if (lowerFull.includes(String(needle).toLowerCase())) {
      mustExcludeViolations += 1;
      failures.push(`Returned forbidden wrong-frame item matching "${needle}"`);
    }
  }

  let distractorLeaks = 0;
  for (const item of items) {
    if (distractorIds.has(item.id)) {
      distractorLeaks += 1;
      failures.push(`Leaked shared distractor "${item.title}"`);
    }
  }

  if (typeof expect.maxItems === "number" && items.length > expect.maxItems) {
    failures.push(`Expected at most ${expect.maxItems} item(s), got ${items.length}`);
  }
  if (typeof expect.minItems === "number" && items.length < expect.minItems) {
    failures.push(`Expected at least ${expect.minItems} item(s), got ${items.length}`);
  }
  if (expect.requireMediaKind) {
    const hasKind = items.some((i) => i.kind === expect.requireMediaKind);
    if (!hasKind) failures.push(`Expected media kind "${expect.requireMediaKind}", got ${JSON.stringify(items.map((i) => i.kind))}`);
  }
  if (expect.requireActiveMemory) {
    const activeText = activeMemory.index().toLowerCase();
    for (const needle of expect.requireActiveMemory) {
      if (!activeText.includes(String(needle).toLowerCase())) {
        failures.push(`Active Memory INDEX missing "${needle}"`);
      }
    }
  }
  if (expect.requireConflictNote) {
    const hasConflict = items.some((i) => Boolean(i.conflictNote));
    if (!hasConflict && items.length > 0) {
      failures.push("Expected stale archive item to carry conflictNote or be dropped");
    }
  }

  const recall = mustIncludeList.length > 0
    ? mustIncludeHits / mustIncludeList.length
    : (expect.maxItems === 0 ? (items.length === 0 ? 1 : 0) : 1);
  const precision = items.length > 0
    ? Math.max(0, (items.length - distractorLeaks - mustExcludeViolations) / items.length)
    : (mustIncludeList.length === 0 ? 1 : 0);

  return { failures, precision, recall, distractorLeaks };
}

export async function runMemoryEval({
  filePath = DEFAULT_SCENARIOS_PATH,
  mode = "live",
  scenarioIds = null,
  category = null,
} = {}) {
  if (mode === "plumbing" || mode === "offline") {
    return runPlumbingChecks();
  }
  const suiteStartedAt = Date.now();
  const spec = JSON.parse(readFileSync(filePath, "utf8"));
  let scenarios = Array.isArray(spec.scenarios) ? spec.scenarios : [];

  if (scenarioIds?.length) {
    const wanted = new Set(scenarioIds);
    scenarios = scenarios.filter((s) => wanted.has(s.id));
  }
  if (category) {
    scenarios = scenarios.filter((s) => s.category === category);
  }

  const { embeddings, fastModel, localRuntime } = createRealModeResources(mode);
  const deepArchive = await DeepArchive.open({ embeddings });
  const results = [];
  let embeddingBackend = "fts-only";

  try {
    const resolved = await embeddings.resolveBackend().catch(() => null);
    embeddingBackend = resolved ? `${resolved.kind}:${resolved.model}` : "fts-only";

    for (const scenario of scenarios) {
      const startedAt = Date.now();
      const tempRoot = mkdtempSync(join(tmpdir(), `kw-me-${scenario.id}-`));
      const memoryRoot = join(tempRoot, "memory");
      const mediaRoot = join(tempRoot, "media");
      mkdirSync(mediaRoot, { recursive: true });
      await deepArchive.backend.exec("TRUNCATE events, archive_items, memory_watermarks");

      try {
        const activeMemory = new ActiveMemory({ root: memoryRoot, watermarkStore: deepArchive });
        for (const [relPath, content] of Object.entries(scenario.activeMemory ?? {})) {
          activeMemory.write(relPath, content, { rationale: `seed ${scenario.id}` });
        }
        for (const ev of scenario.eventsSeed ?? []) {
          await deepArchive.appendEvent(ev);
        }
        const distractorIds = new Set();
        for (const dist of spec.sharedDistractors ?? []) {
          if (MEDIA_KINDS.has(dist.kind)) continue;
          const inserted = await deepArchive.indexArchiveItem(dist);
          distractorIds.add(inserted.id);
        }
        for (const seed of scenario.archiveSeed ?? []) {
          let mediaPath = seed.mediaPath ?? null;
          if (mediaPath && MEDIA_KINDS.has(seed.kind) && !seed.realMediaPath) {
            // Note: real multimodal evaluation requires real image/audio/video fixtures.
            const placeholder = join(mediaRoot, `${seed.id || "media"}.bin`);
            writeFileSync(placeholder, Buffer.from(seed.mediaDescriptor || seed.preview || ""));
            mediaPath = placeholder;
          }
          await deepArchive.indexArchiveItem({ ...seed, mediaPath: seed.realMediaPath || mediaPath });
        }

        const retriever = new ArchiveRetriever({ deepArchive, activeMemory, fastModel });
        const result = scenario.mode === "chronological"
          ? await retriever.retrieveChronological({
              from: scenario.from ?? null,
              to: scenario.to ?? null,
              scope: scenario.scope ?? null,
              kind: scenario.kind ?? null,
              query: scenario.query ?? null,
              limit: scenario.limit ?? 25,
            })
          : await retriever.retrieveAssociative({
              query: scenario.query ?? "",
              conversationFrame: scenario.conversationFrame ?? "",
              scope: scenario.scope ?? null,
              kind: scenario.kind ?? null,
              from: scenario.from ?? null,
              to: scenario.to ?? null,
              maxHops: scenario.expect?.maxHops ?? 2,
            });

        const { failures, precision, recall, distractorLeaks } = evaluateScenarioExpectations(
          scenario,
          result,
          activeMemory,
          { distractorIds }
        );
        results.push({
          id: scenario.id,
          category: scenario.category,
          title: scenario.title,
          mode: scenario.mode || "associative",
          passed: failures.length === 0,
          failures,
          retrievedTitles: (result.items ?? []).map((i) => ({ title: i.title, reason: i.reason ?? "", conflictNote: i.conflictNote ?? null })),
          durationMs: Date.now() - startedAt,
          precision,
          recall,
          distractorLeaks,
        });
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }
  } finally {
    await deepArchive.close();
    await localRuntime?.stop({ reason: "eval_complete" }).catch(() => {});
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    suite: spec.suite ?? "memory-eval",
    kind: "live_eval",
    measuresIntelligence: true,
    mode,
    embeddingBackend,
    passed,
    total: results.length,
    durationMs: Date.now() - suiteStartedAt,
    ok: results.length > 0 && passed === results.length,
    results,
  };
}

function printReport(report) {
  if (report.kind === "plumbing_only") {
    console.log("\n[PLUMBING CHECK ONLY — NOT AN INTELLIGENCE OR SEMANTIC RECALL EVALUATION]");
    console.log(report.disclaimer);
    console.log("=".repeat(80));
    for (const r of report.results) {
      console.log(`[${r.passed ? "PASS" : "FAIL"}] ${r.id} — ${r.title} (${r.durationMs}ms)`);
      for (const fail of r.failures) console.log(`       ↳ ${fail}`);
    }
    console.log(`Plumbing invariants: ${report.passed}/${report.total} (${report.ok ? "OK" : "FAILED"})\n`);
    return;
  }

  console.log(`\nKenWise Memory Live Eval [${report.mode.toUpperCase()} | ${report.embeddingBackend}] — inspect retrieved traces below:`);
  console.log("=".repeat(88));
  for (const r of report.results) {
    console.log(`[${r.passed ? "PASS" : "FAIL"}] ${r.id} (${r.category}) — ${r.title} (${r.durationMs}ms)`);
    console.log(`       retrieved: ${JSON.stringify(r.retrievedTitles)}`);
    for (const fail of r.failures) console.log(`       ↳ ${fail}`);
  }
  console.log(`Summary: ${report.passed}/${report.total} passed in ${(report.durationMs / 1000).toFixed(2)}s\n`);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      plumbing: { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      mode: { type: "string" },
      scenario: { type: "string" },
      category: { type: "string" },
      file: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (args.help) {
    console.log("Usage: node scripts/run-qa-memory.mjs [--plumbing | --live | --mode local|live] [--scenario ME-01] [--category <name>] [--json]");
    process.exit(0);
  }

  const mode = args.mode
    ? args.mode.trim().toLowerCase()
    : (args.live ? "live" : "plumbing");

  const scenarioIds = args.scenario ? args.scenario.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const report = await runMemoryEval({
    filePath: args.file ? resolve(args.file) : DEFAULT_SCENARIOS_PATH,
    mode,
    scenarioIds,
    category: args.category ?? null,
  });

  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
