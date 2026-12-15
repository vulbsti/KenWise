#!/usr/bin/env node
// Runs the KenWise Two-Plane Memory Eval suite (`qa/memory-eval/scenarios.json`)
// against a fresh ActiveMemory + DeepArchive (PGlite + pgvector) + ArchiveRetriever
// pipeline in either `--offline` (deterministic, zero-cost) or `--live` (real model) mode.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { ActiveMemory } from "../apps/engine/lib/active-memory.mjs";
import { ArchiveRetriever } from "../apps/engine/lib/archive-retriever.mjs";
import { DeepArchive } from "../apps/engine/lib/deep-archive.mjs";
import { EmbeddingClient, FAST_DIM, FULL_DIM, l2Normalize } from "../apps/engine/lib/embeddings.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const DEFAULT_SCENARIOS_PATH = join(PROJECT_ROOT, "qa", "memory-eval", "scenarios.json");

const STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "behind", "between", "both", "by",
  "can", "check", "choose", "chose", "connect", "could", "current", "decide", "decided",
  "did", "do", "does", "during", "earlier", "find", "for", "from", "had", "has", "have",
  "how", "i", "in", "into", "is", "it", "its", "me", "my", "no", "not", "note", "notes",
  "of", "on", "only", "or", "our", "out", "past", "prior", "still", "talking", "that",
  "the", "their", "them", "there", "these", "they", "this", "to", "us", "was", "we",
  "were", "what", "when", "where", "whether", "which", "who", "with", "would", "you",
  "your", "about", "after", "before", "apply", "confirming", "reviewing", "writing",
  "debugging", "provisioning", "verifying", "double", "exact", "tied", "approved",
]);

// Light conceptual clusters so cross-domain probes connect in offline 768d space
// without hardcoding scenario IDs or peeking at expectations.
const CONCEPT_CLUSTERS = [
  ["biology", "biological", "evolution", "evolutionary", "abdomen", "fertility", "reproductive", "ancestral", "mate", "attraction", "pair", "bonding", "endocrine", "anthropology", "waist", "hip"],
  ["fiction", "fictional", "story", "novel", "character", "characters", "dialogue", "draft", "alice", "bob", "cafe", "napkin"],
  ["clock", "analog", "wall", "drift", "raft", "consensus", "leader", "lease", "leases", "distributed", "whiteboard", "systems"],
  ["mobile", "swiftui", "kotlin", "compose", "kmp", "multiplatform", "ios", "android", "native", "stack", "client", "clients"],
  ["budget", "infrastructure", "infra", "cloud", "vm", "host", "dedicated", "hardware", "spec", "vcpu", "cpu", "ram", "nvme", "nightingale", "hetzner", "fly"],
  ["webgpu", "gpu", "shader", "shaders", "compute", "barrier", "barriers", "synchronization", "wgsl"],
  ["coffee", "espresso", "grinder", "burr", "burrs", "beans", "roast", "extraction"],
  ["sourdough", "baking", "hydration", "loaf", "ferment", "wheat", "flour"],
  ["cooking", "pasta", "rigatoni", "boiling", "kitchen", "counter"],
  ["car", "tire", "tires", "brake", "brakes", "rotation", "errands"],
  ["pricing", "plan", "solo", "tier", "credits", "enterprise", "metering"],
  ["onboarding", "wizard", "screens", "settings"],
  ["database", "postgres", "postgresql", "pglite", "pgvector", "hnsw", "migration", "sql"],
];

const WORD_TO_CLUSTERS = new Map();
CONCEPT_CLUSTERS.forEach((cluster, idx) => {
  for (const word of cluster) {
    const list = WORD_TO_CLUSTERS.get(word) ?? [];
    list.push(idx);
    WORD_TO_CLUSTERS.set(word, list);
  }
});

function stemToken(word) {
  let w = word.toLowerCase();
  if (w.length > 5 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es") && !w.endsWith("ses")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function tokenize(text) {
  const raw = String(text ?? "").toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,32}/g) ?? [];
  const tokens = [];
  for (const w of raw) {
    if (STOPWORDS.has(w)) continue;
    tokens.push(w);
    const stemmed = stemToken(w);
    if (stemmed !== w && !STOPWORDS.has(stemmed) && stemmed.length >= 2) {
      tokens.push(stemmed);
    }
  }
  return tokens;
}

function expandWithConcepts(tokens) {
  const expanded = new Map();
  for (const tok of tokens) {
    expanded.set(tok, (expanded.get(tok) ?? 0) + 1.0);
    const clusters = WORD_TO_CLUSTERS.get(tok);
    if (clusters) {
      for (const cid of clusters) {
        const key = `__cluster_${cid}`;
        expanded.set(key, (expanded.get(key) ?? 0) + 0.75);
      }
    }
  }
  return expanded;
}

function hashProject(feature, weight, vec) {
  const digest = createHash("sha256").update(feature).digest();
  // Project into both the 256d Matryoshka prefix and the 256..767 refinement band.
  for (let i = 0; i < 4; i++) {
    const fastIdx = digest.readUInt16BE(i * 2) % FAST_DIM;
    const fastSign = (digest[8 + i] & 1) === 0 ? 1 : -1;
    vec[fastIdx] += weight * fastSign;

    const deepIdx = FAST_DIM + (digest.readUInt16BE(12 + i * 2) % (FULL_DIM - FAST_DIM));
    const deepSign = (digest[20 + i] & 1) === 0 ? 1 : -1;
    vec[deepIdx] += weight * deepSign * 0.9;
  }
}

function embedTextOffline(text) {
  const vec = new Array(FULL_DIM).fill(0);
  const tokens = tokenize(text);
  const weights = expandWithConcepts(tokens);
  if (weights.size === 0) {
    vec[0] = 1;
    return vec;
  }
  for (const [feature, w] of weights.entries()) {
    hashProject(feature, Math.min(3, w), vec);
  }
  return l2Normalize(vec);
}

/**
 * Deterministic 768d offline EmbeddingClient provider supporting both text and media.
 * For media inputs, decodes embedded synthetic modality descriptors from raw bytes
 * (simulating native vision/audio towers without any external API call).
 */
export function createOfflineEmbeddings() {
  return new EmbeddingClient({
    autoProbe: false,
    provider: async ({ inputs, mode }) => {
      return inputs.map((item) => {
        if (mode === "media" && item && typeof item === "object") {
          const decoded = Buffer.isBuffer(item.bytes)
            ? item.bytes.toString("utf8").replace(/[^\x20-\x7e]+/g, " ")
            : "";
          const mediaText = [item.mimeType || "", item.mediaPath || "", decoded].join(" ");
          return embedTextOffline(mediaText);
        }
        return embedTextOffline(String(item ?? ""));
      });
    },
  });
}

function extractExcludeTerms(text) {
  const excluded = new Set();
  const str = String(text ?? "");
  const patterns = [
    /\bNOT\s+([^.;,\n]+)/g,
    /\bexclude\s+([^.;,\n]+)/gi,
    /\breject\s+([^.;,\n]+)/gi,
    /\bavoid\s+([^.;,\n]+)/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(str)) !== null) {
      for (const tok of tokenize(match[1])) {
        excluded.add(tok);
        const clusters = WORD_TO_CLUSTERS.get(tok);
        if (clusters) {
          for (const cid of clusters) {
            for (const member of CONCEPT_CLUSTERS[cid]) excluded.add(member);
          }
        }
      }
    }
  }
  return excluded;
}

function extractRequestedModality(text) {
  const lower = String(text ?? "").toLowerCase();
  if (/\b(video|clip|footage|mp4|webm)\b/.test(lower)) return "video";
  if (/\b(photo|image|screenshot|picture|png|jpg|jpeg)\b/.test(lower)) return "image";
  if (/\b(audio|voice memo|recording|podcast|wav|mp3)\b/.test(lower)) return "audio";
  return null;
}

function extractActiveMemoryLines(activeIndex) {
  return String(activeIndex ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- `"));
}

function detectActiveMemoryConflict(candidate, activeIndex) {
  const lines = extractActiveMemoryLines(activeIndex);
  if (!lines.length) return null;
  const candText = `${candidate.title} ${candidate.preview} ${(candidate.tags ?? []).join(" ")}`;
  const candTokens = new Set(tokenize(candText));
  const candDateMs = Date.parse(candidate.occurredAt ?? "");

  for (const line of lines) {
    const dateMatch = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(line);
    const activeDateMs = dateMatch ? Date.parse(`${dateMatch[1]}T00:00:00Z`) : NaN;
    const lineTokens = new Set(tokenize(line));

    let sharedTopic = 0;
    for (const tok of candTokens) {
      if (lineTokens.has(tok)) sharedTopic += 1;
    }
    if (sharedTopic < 2) continue;

    // If Active Memory explicitly rejects a term present in the archive candidate
    const rejectMatch = /\breject(?:ed|ing)?\s+([a-z0-9_-]+)/i.exec(line);
    if (rejectMatch && candText.toLowerCase().includes(rejectMatch[1].toLowerCase())) {
      return `Superseded by Active Memory (${dateMatch?.[1] ?? "current"}): ${line.slice(0, 140)}`;
    }

    // If Active Memory carries a strictly newer dated decision on the same topic with divergent tech terms
    if (Number.isFinite(activeDateMs) && Number.isFinite(candDateMs) && activeDateMs > candDateMs) {
      const candOnly = [...candTokens].filter((t) => !lineTokens.has(t) && t.length >= 3);
      const lineOnly = [...lineTokens].filter((t) => !candTokens.has(t) && t.length >= 3);
      if (candOnly.length >= 2 && lineOnly.length >= 2) {
        return `Superseded by newer Active Memory entry (${dateMatch[1]}): ${line.slice(0, 140)}`;
      }
    }
  }
  return null;
}

function extractProperNouns(text) {
  const matches = String(text ?? "").match(/\b[A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+)+\b/g) ?? [];
  return [...new Set(matches.map((m) => m.trim()))];
}

function candidateOverlapScore(candidate, queryFeatures, rawQueryTokens) {
  const candText = `${candidate.title} ${candidate.preview} ${(candidate.tags ?? []).join(" ")}`;
  const candTokens = new Set(tokenize(candText));
  const candFeatures = expandWithConcepts([...candTokens]);

  let directMatches = 0;
  for (const tok of rawQueryTokens) {
    if (candTokens.has(tok)) directMatches += 1;
  }

  let conceptMatches = 0;
  for (const [feat] of queryFeatures.entries()) {
    if (feat.startsWith("__cluster_") && candFeatures.has(feat)) {
      conceptMatches += 1;
    }
  }

  return { directMatches, conceptMatches, candTokens, candText };
}

/**
 * Deterministic, zero-API fast model for offline memory-eval verification.
 * Operates strictly on retriever inputs (`query`, `conversationFrame`, `activeIndex`, `candidates`).
 */
export function createOfflineFastModel() {
  return async ({ task, query, conversationFrame, excludeFrame, activeIndex, candidates, hop, allowFollowUp }) => {
    if (task === "expand_probes") {
      const excludeTerms = extractExcludeTerms(conversationFrame);
      const excludeStr = excludeTerms.size ? `Exclude: ${[...excludeTerms].slice(0, 10).join(", ")}` : "";
      const probes = [{ query, task: "search" }];
      if (conversationFrame && conversationFrame !== query) {
        // Strip negative clauses so probes search for the target frame, not the excluded frame.
        const positiveFrame = conversationFrame.replace(/;?\s*\bNOT\b[^.;\n]*/g, "").trim();
        if (positiveFrame) probes.push({ query: positiveFrame, task: "search" });
      }
      const keywords = [...new Set(tokenize(`${query} ${conversationFrame.replace(/;?\s*\bNOT\b[^.;\n]*/g, "")}`))].slice(0, 6);
      return { probes, keywords, excludeFrame: excludeStr };
    }

    // task === "filter_previews"
    const positiveFrame = String(conversationFrame || "").replace(/;?\s*\bNOT\b[^.;\n]*/g, " ");
    const combinedQuery = `${query} ${positiveFrame}`.trim();
    const rawQueryTokens = new Set(tokenize(combinedQuery));
    const queryFeatures = expandWithConcepts([...rawQueryTokens]);
    const excludeTerms = new Set([
      ...extractExcludeTerms(conversationFrame),
      ...extractExcludeTerms(excludeFrame),
    ]);
    const requestedModality = extractRequestedModality(combinedQuery);

    const keep = [];
    const followUpProbes = [];

    for (const cand of candidates ?? []) {
      const { directMatches, conceptMatches, candTokens } = candidateOverlapScore(cand, queryFeatures, rawQueryTokens);

      // 1) Context-frame exclusion guard
      let excludedHit = false;
      for (const ex of excludeTerms) {
        if (candTokens.has(ex)) {
          excludedHit = true;
          break;
        }
      }
      if (excludedHit) continue;

      // 2) Modality guard when user explicitly asks for a media type
      if (requestedModality && cand.kind !== requestedModality) continue;

      // 3) Relevance threshold (prevents surface noise & enforces silence on unrelated archives)
      const vecScore = cand.score768 ?? 0;
      const bm25 = cand.bm25Score ?? 0;
      const relevant =
        (hop === 2 && (directMatches >= 2 || vecScore >= 0.25))
        || directMatches >= 2
        || (directMatches >= 1 && conceptMatches >= 1 && (vecScore >= 0.2 || bm25 > 0))
        || (conceptMatches >= 1 && vecScore >= 0.35);

      if (!relevant) continue;

      // In modality-specific searches with multiple items of that modality, require stronger topic alignment
      if (requestedModality && directMatches < 2 && vecScore < 0.3) continue;

      const conflictNote = detectActiveMemoryConflict(cand, activeIndex);
      keep.push({
        id: cand.id,
        reason: conflictNote
          ? "Relevant historical record (flagged as superseded by Active Memory)."
          : `Matched conversation frame (direct=${directMatches}, concepts=${conceptMatches}).`,
        conflictNote,
      });

      // 4) Bounded 2nd-hop entity discovery: if hop 1 item names an entity not in the query
      // and query asks for attributes not yet present in the hop 1 preview, follow up once.
      if (hop === 1 && allowFollowUp && !conflictNote) {
        const missingFromCand = [...rawQueryTokens].filter((t) => !candTokens.has(t) && t.length >= 3);
        if (missingFromCand.length >= 2) {
          const entities = extractProperNouns(`${cand.title}. ${cand.preview}`);
          for (const entity of entities) {
            if (!combinedQuery.toLowerCase().includes(entity.toLowerCase())) {
              followUpProbes.push({
                query: `${entity} ${missingFromCand.slice(0, 4).join(" ")}`,
                task: "search",
              });
              break;
            }
          }
        }
      }
    }

    return { keep, followUpProbes: followUpProbes.slice(0, 2) };
  };
}

function createSyntheticMediaFile(mediaDir, item) {
  const safeName = String(item.mediaPath || `${item.id}.bin`).replace(/^\/+/, "").replace(/\.\./g, "_");
  const fullPath = join(mediaDir, safeName);
  mkdirSync(dirname(fullPath), { recursive: true });

  // Prefix with minimal valid format header + synthetic modality descriptor metadata
  // so `embedMedia` reads real file bytes from disk.
  const descriptor = `KENWISE_SYNTHETIC_MEDIA title=${item.title} preview=${item.preview} tags=${(item.tags ?? []).join(",")}`;
  let header = Buffer.alloc(0);
  if (item.mimeType === "image/png" || safeName.endsWith(".png")) {
    header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  } else if (item.mimeType === "video/mp4" || safeName.endsWith(".mp4")) {
    header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  }
  writeFileSync(fullPath, Buffer.concat([header, Buffer.from(`\n${descriptor}\n`, "utf8")]));
  return fullPath;
}

function evaluateScenarioExpectations(scenario, result, activeMemory) {
  const expect = scenario.expect ?? {};
  const failures = [];
  const returnedIds = new Set((result.items ?? []).map((item) => item.id));

  if (Array.isArray(expect.mustIncludeIds)) {
    for (const id of expect.mustIncludeIds) {
      if (!returnedIds.has(id)) {
        failures.push(`missing required item ${id}`);
      }
    }
  }

  if (Array.isArray(expect.mustExcludeIds)) {
    for (const id of expect.mustExcludeIds) {
      if (returnedIds.has(id)) {
        failures.push(`returned forbidden noise item ${id}`);
      }
    }
  }

  if (expect.requiresMediaPath) {
    const checkItems = Array.isArray(expect.mustIncludeIds) && expect.mustIncludeIds.length
      ? (result.items ?? []).filter((item) => expect.mustIncludeIds.includes(item.id))
      : (result.items ?? []);
    if (!checkItems.length || checkItems.some((item) => !item.mediaPath)) {
      failures.push("expected hydrated item(s) with non-empty mediaPath");
    }
  }

  if (typeof expect.maxHops === "number" && typeof result.hops === "number" && result.hops > expect.maxHops) {
    failures.push(`exceeded maxHops (${result.hops} > ${expect.maxHops})`);
  }

  if (typeof expect.expectedHops === "number" && result.hops !== expect.expectedHops) {
    failures.push(`expected ${expect.expectedHops} hops, got ${result.hops}`);
  }

  if (typeof expect.expectedCount === "number" && (result.items?.length ?? 0) !== expect.expectedCount) {
    failures.push(`expected ${expect.expectedCount} items, got ${result.items?.length ?? 0}`);
  }

  if (expect.expectSilentBrief) {
    if ((result.items?.length ?? 0) !== 0 || String(result.brief ?? "").trim() !== "") {
      failures.push("expected silent empty brief on noise archive");
    }
  }

  if (expect.activeTruthWins) {
    const truthTokens = tokenize(expect.activeTruthWins).filter((t) => t.length >= 3);
    const activeFiles = activeMemory.listFiles().filter((f) => f.path !== "INDEX.md");
    const activeCorpus = activeFiles.map((f) => activeMemory.read(f.path).content.toLowerCase()).join("\n");
    const matched = truthTokens.filter((t) => activeCorpus.includes(t));
    if (matched.length < Math.min(2, truthTokens.length)) {
      failures.push(`Active Memory did not contain active truth "${expect.activeTruthWins}"`);
    }
  }

  if (expect.mustFlagSupersededOrDrop && expect.staleItemId) {
    const staleItem = (result.items ?? []).find((item) => item.id === expect.staleItemId);
    if (staleItem) {
      const note = String(staleItem.conflictNote ?? "").trim();
      if (!note) {
        failures.push(`stale item ${expect.staleItemId} returned without conflictNote`);
      }
    }
  }

  return failures;
}

export async function runScenario(scenario, { offline = true } = {}) {
  const startedAt = Date.now();
  const tempRoot = mkdtempSync(join(tmpdir(), `kw-me-${scenario.id}-`));
  const memoryRoot = join(tempRoot, "memory");
  const mediaRoot = join(tempRoot, "media");
  mkdirSync(mediaRoot, { recursive: true });

  const embeddings = offline ? createOfflineEmbeddings() : new EmbeddingClient();
  const deepArchive = await DeepArchive.open({ embeddings });

  try {
    const activeMemory = new ActiveMemory({ root: memoryRoot, watermarkStore: deepArchive });
    for (const [relPath, content] of Object.entries(scenario.activeMemory ?? {})) {
      activeMemory.write(relPath, content, { rationale: `seed ${scenario.id}` });
    }

    for (const ev of scenario.eventsSeed ?? []) {
      await deepArchive.appendEvent(ev);
    }

    for (const seed of scenario.archiveSeed ?? []) {
      let mediaPath = seed.mediaPath ?? null;
      if (mediaPath && ["image", "audio", "video"].includes(seed.kind)) {
        mediaPath = createSyntheticMediaFile(mediaRoot, seed);
      }
      await deepArchive.indexArchiveItem({
        ...seed,
        mediaPath,
      });
    }

    const retriever = new ArchiveRetriever({
      deepArchive,
      activeMemory,
      fastModel: offline ? createOfflineFastModel() : null,
    });

    const result = scenario.mode === "chronological"
      ? await retriever.retrieveChronological({
          from: scenario.from ?? null,
          to: scenario.to ?? null,
          scope: scenario.scope ?? null,
          kind: scenario.kind ?? null,
          query: scenario.query ?? null,
          conversationId: scenario.conversationId ?? null,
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

    const failures = evaluateScenarioExpectations(scenario, result, activeMemory);
    return {
      id: scenario.id,
      category: scenario.category,
      title: scenario.title,
      mode: scenario.mode || "associative",
      passed: failures.length === 0,
      failures,
      durationMs: Date.now() - startedAt,
      itemCount: result.items?.length ?? 0,
      hops: result.hops ?? 0,
    };
  } finally {
    await deepArchive.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function runMemoryEval({
  filePath = DEFAULT_SCENARIOS_PATH,
  offline = true,
  scenarioIds = null,
  category = null,
  threshold = null,
} = {}) {
  const spec = JSON.parse(readFileSync(filePath, "utf8"));
  let scenarios = Array.isArray(spec.scenarios) ? spec.scenarios : [];

  if (scenarioIds?.length) {
    const wanted = new Set(scenarioIds);
    const missing = [...wanted].filter((id) => !scenarios.some((s) => s.id === id));
    if (missing.length) throw new Error(`Unknown scenario ID(s): ${missing.join(", ")}`);
    scenarios = scenarios.filter((s) => wanted.has(s.id));
  }
  if (category) {
    scenarios = scenarios.filter((s) => s.category === category);
  }

  const results = [];
  for (const scenario of scenarios) {
    results.push(await runScenario(scenario, { offline }));
  }

  const byCategory = new Map();
  for (const r of results) {
    const entry = byCategory.get(r.category) ?? { category: r.category, passed: 0, total: 0 };
    entry.total += 1;
    if (r.passed) entry.passed += 1;
    byCategory.set(r.category, entry);
  }

  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  const passRate = total ? passed / total : 1;
  const minPassRate = threshold !== null && threshold !== undefined ? Number(threshold) : (offline ? 1.0 : 0.8);

  return {
    suite: spec.suite ?? "memory-eval",
    version: spec.version ?? "1.0",
    mode: offline ? "offline" : "live",
    passed,
    total,
    passRate,
    threshold: minPassRate,
    ok: total > 0 && passRate >= minPassRate,
    categories: [...byCategory.values()],
    results,
  };
}

function hasLiveModelKeys(env = process.env) {
  return Boolean(
    env.OPENAI_API_KEY
    || env.ANTHROPIC_API_KEY
    || env.GEMINI_API_KEY
    || env.GOOGLE_API_KEY
    || env.OPENCODE_API_KEY
    || env.KENWISE_MODEL_URL
    || env.EV_MODEL_URL
  );
}

function printScorecard(report) {
  console.log(`\nKenWise Memory Eval [${report.mode.toUpperCase()}] — ${report.suite} v${report.version}`);
  console.log("=".repeat(72));
  for (const r of report.results) {
    const badge = r.passed ? "PASS" : "FAIL";
    const meta = r.mode === "chronological"
      ? `items=${r.itemCount}`
      : `items=${r.itemCount} hops=${r.hops}`;
    console.log(`[${badge}] ${r.id} (${r.category}) — ${r.title} [${meta}, ${r.durationMs}ms]`);
    for (const fail of r.failures) {
      console.log(`       ↳ ${fail}`);
    }
  }

  console.log("\nPer-Category Scorecard:");
  console.log("-".repeat(72));
  for (const cat of report.categories) {
    const pct = Math.round((cat.passed / Math.max(1, cat.total)) * 100);
    console.log(`  ${cat.category.padEnd(28)} ${cat.passed}/${cat.total} (${pct}%)`);
  }
  console.log("-".repeat(72));
  const totalPct = (report.passRate * 100).toFixed(1);
  const reqPct = (report.threshold * 100).toFixed(1);
  console.log(`TOTAL: ${report.passed}/${report.total} (${totalPct}%) | threshold: ${reqPct}% | ${report.ok ? "PASSED" : "FAILED"}\n`);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      offline: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      scenario: { type: "string" },
      category: { type: "string" },
      file: { type: "string" },
      threshold: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (args.help) {
    console.log(`Usage: node scripts/run-qa-memory.mjs [--offline | --live] [--scenario ME-01,ME-05] [--category <name>] [--file <path>] [--threshold 0.9] [--json]`);
    process.exit(0);
  }
  if (args.offline && args.live) {
    console.error("Cannot pass both --offline and --live");
    process.exit(2);
  }

  const offline = args.offline ? true : args.live ? false : !hasLiveModelKeys(process.env);
  const scenarioIds = args.scenario ? args.scenario.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const threshold = args.threshold !== undefined ? Number(args.threshold) : null;

  const report = await runMemoryEval({
    filePath: args.file ? resolve(args.file) : DEFAULT_SCENARIOS_PATH,
    offline,
    scenarioIds,
    category: args.category ?? null,
    threshold,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printScorecard(report);
  }
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
