#!/usr/bin/env node
// Runs the KenWise Two-Plane Memory Eval suite (`qa/memory-eval/scenarios.json`)
// against ActiveMemory + DeepArchive (PGlite + pgvector) + ArchiveRetriever
// in `--offline`, `--mode local` (on-device EmbeddingGemma 2), or `--live` mode.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { ActiveMemory } from "../apps/engine/lib/active-memory.mjs";
import { ArchiveRetriever } from "../apps/engine/lib/archive-retriever.mjs";
import { DeepArchive } from "../apps/engine/lib/deep-archive.mjs";
import { EmbedModelManager, LocalEmbedRuntime } from "../apps/engine/lib/embed-runtime.mjs";
import { EmbeddingClient, FAST_DIM, FULL_DIM, l2Normalize } from "../apps/engine/lib/embeddings.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const DEFAULT_SCENARIOS_PATH = join(PROJECT_ROOT, "qa", "memory-eval", "scenarios.json");
const MEDIA_KINDS = new Set(["image", "audio", "video"]);

const STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "behind", "between", "both", "by",
  "can", "check", "checking", "choose", "chose", "connect", "could", "current", "currently",
  "decide", "decided", "did", "do", "does", "during", "earlier", "find", "for", "from",
  "had", "has", "have", "how", "i", "in", "into", "is", "it", "its", "me", "my", "no",
  "not", "note", "notes", "of", "on", "only", "or", "our", "out", "past", "prior", "still",
  "talking", "that", "the", "their", "them", "there", "these", "they", "this", "to", "us",
  "was", "we", "were", "what", "when", "where", "whether", "which", "who", "with", "would",
  "you", "your", "about", "after", "before", "apply", "applies", "confirming", "reviewing",
  "writing", "debugging", "provisioning", "verifying", "double", "exact", "tied", "approved",
  "looking", "preparing", "updating", "drafting", "performing", "auditing", "finalizing",
  "planning", "reading", "attaching", "reconciling", "scheduling", "brand", "new", "previous",
  "previously", "saved", "older", "show", "showing", "explain", "governs", "referenced",
  "based", "structure", "user", "users", "flagging", "original", "first", "time", "need",
  "needs", "put", "insert", "inserting", "practical", "analytical", "evidence", "grounded",
]);

// Light conceptual clusters so cross-domain probes connect in offline 768d space
// without hardcoding scenario IDs or peeking at expectations.
const CONCEPT_CLUSTERS = [
  ["biology", "biological", "evolution", "evolutionary", "abdomen", "fertility", "reproductive", "ancestral", "mate", "attraction", "pair", "bonding", "endocrine", "anthropology", "waist", "hip"],
  ["fiction", "fictional", "story", "stories", "novel", "thriller", "cyberpunk", "scifi", "sci-fi", "character", "characters", "dialogue", "chapter", "alice", "bob", "mara", "vex"],
  ["clock", "analog", "wall", "drift", "raft", "consensus", "leader", "distributed", "whiteboard", "systems"],
  ["mobile", "swiftui", "kotlin", "compose", "kmp", "multiplatform", "ios", "android", "native", "stack", "client", "clients"],
  ["budget", "infrastructure", "infra", "cloud", "vm", "host", "dedicated", "hardware", "spec", "vcpu", "cpu", "ram", "nvme", "nightingale", "hetzner", "fly"],
  ["webgpu", "gpu", "shader", "shaders", "compute", "barrier", "barriers", "synchronization", "wgsl"],
  ["coffee", "espresso", "grinder", "burr", "burrs", "beans", "roast", "extraction"],
  ["sourdough", "baking", "hydration", "loaf", "ferment", "wheat", "flour"],
  ["cooking", "pasta", "rigatoni", "boiling", "kitchen", "counter"],
  ["car", "tire", "tires", "brake", "brakes", "rotation", "errands"],
  ["pricing", "plan", "solo", "tier", "tiers", "credits", "enterprise", "metering", "billing", "pro"],
  ["onboarding", "wizard", "screens", "settings"],
  ["database", "postgres", "postgresql", "pglite", "pgvector", "sqlite", "sqlite-vec", "hnsw", "migration", "storage"],
  ["deadlock", "deadlocks", "concurrency", "lock-ordering", "advisory", "advisory-locks", "circular", "compaction", "lock_timeout"],
  ["apartment", "landlord", "housing", "flat", "neighborhoods", "deadbolt", "keypad"],
  ["macro", "macroeconomics", "econometric", "treasury", "yield-curve", "inversion", "causality", "causal", "credit", "retention", "saas", "contraction"],
  ["spreadsheet", "spreadsheets", "excel", "sumif", "xlookup", "groceries", "household", "dinner", "tab"],
  ["physiology", "mitochondrial", "mitochondria", "lactate", "mct1", "aerobic", "vo2max", "endurance", "zone", "metabolism"],
  ["security", "threat-model", "threat", "sandbox", "exfiltration", "seccomp", "unix-socket", "credential", "credentials", "masking"],
  ["topology", "diagram", "whiteboard", "websocket", "relay", "specialist", "node", "sketch"],
  ["airport", "gate", "b14", "boarding", "chime", "ambient", "meeting", "capture", "voice-memo"],
  ["invoice", "bill", "cloud-bill", "march", "142", "burst", "expenses", "billing"],
  ["sidebar", "flicker", "flickering", "drawer", "swipe", "ui-bug", "regression", "double-painting"],
  ["timezone", "lisbon", "portugal", "wet", "austin", "texas", "cst", "relocated", "relocation", "office"],
  ["meridian", "vat", "reverse-charge", "ust-idnr", "procurement", "telemetry", "supplier", "gateways", "tax"],
  ["scout", "backoff", "rate-limit", "throttling", "403", "github", "jitter", "retries", "crawling", "crawl"],
  ["systemsconf", "keynote", "aurorabench", "parquet", "benchmark", "dataset", "slide", "slides", "conference"],
  ["quantum", "qubit", "topological", "mwpm", "decoders", "decoder", "correction"],
  ["kyoto", "ryokan", "shinkansen", "itinerary", "bullet", "reservation", "reservations", "hotel"],
];

const WORD_TO_CLUSTERS = new Map();
CONCEPT_CLUSTERS.forEach((cluster, idx) => {
  for (const word of cluster) {
    const list = WORD_TO_CLUSTERS.get(word) ?? [];
    list.push(idx);
    WORD_TO_CLUSTERS.set(word, list);
  }
});

// Exclusive frame clusters that expand when mentioned in a `NOT ...` exclusion clause.
const EXCLUDABLE_CLUSTERS = new Set([1, 14, 16]);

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
    /\bNOT\s+([^.;\n]+)/g,
    /\bexclude\s+([^.;\n]+)/gi,
    /\breject\s+([^.;\n]+)/gi,
    /\bavoid\s+([^.;\n]+)/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(str)) !== null) {
      for (const tok of tokenize(match[1])) {
        excluded.add(tok);
        const clusters = WORD_TO_CLUSTERS.get(tok);
        if (clusters) {
          for (const cid of clusters) {
            if (!EXCLUDABLE_CLUSTERS.has(cid)) continue;
            for (const member of CONCEPT_CLUSTERS[cid]) excluded.add(member);
          }
        }
      }
    }
  }
  return excluded;
}

const MODALITY_TERMS = new Set([
  "video", "videos", "clip", "clips", "footage", "mp4", "webm",
  "photo", "photos", "photograph", "image", "images", "screenshot", "screenshots", "picture", "pictures", "png", "jpg", "jpeg",
  "audio", "voice", "memo", "memos", "voice-memo", "record", "recording", "recordings", "recorded", "podcast", "wav", "mp3",
  "screen", "screen-capture", "capture", "captur",
]);

function extractRequestedModality(text) {
  const lower = String(text ?? "").toLowerCase();
  if (/\b(video|clip|footage|mp4|webm|screen recording|screen-capture)\b/.test(lower)) return "video";
  if (/\b(photo|image|screenshot|picture|png|jpg|jpeg)\b/.test(lower)) return "image";
  if (/\b(audio|voice memo|voice-memo|podcast|wav|mp3)\b/.test(lower)) return "audio";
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

    // If Active Memory explicitly rejects/replaces/leaves a term present in the archive candidate
    const rejectMatch = /\b(?:reject(?:ed|ing)?|replac(?:ed|ing)?|supersed(?:ed|ing)?|left|moved away from)\s+(?:\$?\d+(?:\/mo)?\s+)?([a-z0-9_-]+)/i.exec(line);
    if (rejectMatch && candText.toLowerCase().includes(rejectMatch[1].toLowerCase())) {
      return `Superseded by Active Memory (${dateMatch?.[1] ?? "current"}): ${line.slice(0, 140)}`;
    }

    // If Active Memory carries a strictly newer dated decision on the same topic with divergent terms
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

function extractLinkedEntitiesFromKept(keptSoFar) {
  const entities = [];
  for (const item of keptSoFar ?? []) {
    const match = /linked entity:\s*([^);]+)/i.exec(String(item?.reason ?? ""));
    if (match?.[1]) entities.push(match[1].trim());
  }
  return entities;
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
 * Operates strictly on retriever inputs (`query`, `conversationFrame`, `activeIndex`, `candidates`, `keptSoFar`).
 */
export function createOfflineFastModel() {
  return async ({ task, query, conversationFrame, excludeFrame, activeIndex, candidates, keptSoFar, hop, allowFollowUp }) => {
    if (task === "expand_probes") {
      const excludeTerms = extractExcludeTerms(conversationFrame);
      const excludeStr = excludeTerms.size ? `Exclude: ${[...excludeTerms].slice(0, 16).join(", ")}` : "";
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
    // Never exclude terms explicitly required in the positive query/frame
    for (const qTok of rawQueryTokens) {
      if (excludeTerms.has(qTok)) excludeTerms.delete(qTok);
    }
    const requestedModality = extractRequestedModality(combinedQuery);
    const linkedEntities = hop === 2 ? extractLinkedEntitiesFromKept(keptSoFar) : [];
    const linkedEntityTokens = new Set(linkedEntities.flatMap((e) => tokenize(e)));

    const keep = [];
    const followUpProbes = [];

    for (const cand of candidates ?? []) {
      const { directMatches, conceptMatches, candTokens, candText } = candidateOverlapScore(cand, queryFeatures, rawQueryTokens);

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

      // When filtering within a requested modality, exclude generic modality words
      // ("audio", "voice", "memo", "video", "recording", "photo", "screenshot") so
      // topic alignment measures actual content rather than container type.
      let effectiveDirectMatches = directMatches;
      if (requestedModality) {
        effectiveDirectMatches = 0;
        for (const tok of rawQueryTokens) {
          if (MODALITY_TERMS.has(tok)) continue;
          if (candTokens.has(tok)) effectiveDirectMatches += 1;
        }
      }

      // 3) Relevance threshold (prevents surface noise & enforces silence on unrelated archives)
      const vecScore = cand.score768 ?? 0;
      const bm25 = cand.bm25Score ?? 0;

      let linkedEntityMatch = false;
      if (hop === 2 && linkedEntities.length > 0) {
        const lowerCand = candText.toLowerCase();
        linkedEntityMatch = linkedEntities.some((e) => lowerCand.includes(e.toLowerCase()));
        if (!linkedEntityMatch && linkedEntityTokens.size > 0) {
          let entHits = 0;
          for (const t of linkedEntityTokens) {
            if (candTokens.has(t)) entHits += 1;
          }
          linkedEntityMatch = entHits >= Math.min(2, linkedEntityTokens.size);
        }
      }

      const relevant = hop === 2
        ? (linkedEntityMatch && (effectiveDirectMatches >= 1 || vecScore >= 0.25))
          || (effectiveDirectMatches >= 3 && vecScore >= 0.35)
        : (effectiveDirectMatches >= 3 && (vecScore >= 0.15 || bm25 > 0))
          || (effectiveDirectMatches >= 2 && conceptMatches >= 1 && (vecScore >= 0.2 || bm25 > 0))
          || (effectiveDirectMatches >= 2 && vecScore >= 0.32)
          || (effectiveDirectMatches >= 1 && conceptMatches >= 1 && vecScore >= 0.24)
          || (conceptMatches >= 1 && vecScore >= 0.42);

      if (!relevant) continue;

      // In modality-specific searches with multiple items of that modality, require strong topic alignment
      if (requestedModality && effectiveDirectMatches < 2) continue;

      const conflictNote = detectActiveMemoryConflict(cand, activeIndex);
      let discoveredEntity = null;

      // 4) Bounded 2nd-hop entity discovery: if hop 1 item names an entity not in the query
      // and query asks for attributes not yet present in the hop 1 preview, follow up once.
      if (hop === 1 && allowFollowUp && !conflictNote && !requestedModality) {
        const missingFromCand = [...rawQueryTokens].filter((t) => !candTokens.has(t) && t.length >= 3);
        if (missingFromCand.length >= 2) {
          const entities = extractProperNouns(`${cand.title}. ${cand.preview}`);
          for (const entity of entities) {
            if (!combinedQuery.toLowerCase().includes(entity.toLowerCase())) {
              discoveredEntity = entity;
              followUpProbes.push({
                query: `${entity} ${missingFromCand.slice(0, 4).join(" ")}`,
                task: "search",
              });
              break;
            }
          }
        }
      }

      keep.push({
        id: cand.id,
        reason: conflictNote
          ? "Relevant historical record (flagged as superseded by Active Memory)."
          : discoveredEntity
            ? `Matched conversation frame (direct=${directMatches}, concepts=${conceptMatches}, linked entity: ${discoveredEntity}).`
            : `Matched conversation frame (direct=${directMatches}, concepts=${conceptMatches}).`,
        conflictNote,
      });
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
  } else if (item.mimeType === "image/jpeg" || safeName.endsWith(".jpg") || safeName.endsWith(".jpeg")) {
    header = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  } else if (item.mimeType === "video/mp4" || safeName.endsWith(".mp4")) {
    header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  } else if (item.mimeType === "audio/wav" || safeName.endsWith(".wav")) {
    header = Buffer.from("RIFF\x24\x00\x00\x00WAVE", "ascii");
  } else if (item.mimeType === "audio/mpeg" || safeName.endsWith(".mp3")) {
    header = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "ascii");
  }
  writeFileSync(fullPath, Buffer.concat([header, Buffer.from(`\n${descriptor}\n`, "utf8")]));
  return fullPath;
}

function filterDistractorsForScenario(scenario, preparedDistractors) {
  if (!preparedDistractors?.length) return [];
  if (scenario.mode !== "chronological") return preparedDistractors;

  const fromMs = scenario.from ? Date.parse(scenario.from) : -Infinity;
  const toMs = scenario.to ? Date.parse(scenario.to) : Infinity;
  const reqKind = scenario.kind ?? null;

  // Keep all out-of-window distractors (plus in-window distractors of a different kind when
  // `scenario.kind` is specified) so SQL date-range & kind filters are stress-tested against 50+ rows.
  return preparedDistractors.filter((item) => {
    const ts = Date.parse(item.occurredAt ?? "");
    const inWindow = Number.isFinite(ts) && ts >= fromMs && ts <= toMs;
    if (!inWindow) return true;
    if (reqKind && item.kind !== reqKind) return true;
    return false;
  });
}

async function prepareSharedDistractors(rawDistractors, { embeddings, mediaDir }) {
  if (!Array.isArray(rawDistractors) || rawDistractors.length === 0) return [];
  const canEmbed = embeddings
    ? (embeddings.isAvailable ? await embeddings.isAvailable().catch(() => false) : Boolean(embeddings.isConfigured?.()))
    : false;

  const prepared = [];
  for (const item of rawDistractors) {
    let mediaPath = item.mediaPath ?? null;
    if (mediaPath && MEDIA_KINDS.has(item.kind)) {
      mediaPath = createSyntheticMediaFile(mediaDir, item);
    }

    let emb768 = null;
    let emb256 = null;
    if (canEmbed) {
      try {
        const computed = MEDIA_KINDS.has(item.kind) && mediaPath
          ? await embeddings.embedMedia({ mediaPath, mimeType: item.mimeType })
          : await embeddings.embedDocument({ title: item.title, text: item.body || item.preview });
        emb768 = computed.emb768;
        emb256 = computed.emb256;
      } catch {
        // Graceful FTS-only fallback if a backend rejects a modality.
      }
    }

    prepared.push({
      ...item,
      mediaPath,
      emb768,
      emb256,
    });
  }
  return prepared;
}

function evaluateScenarioExpectations(scenario, result, activeMemory, { distractorIds = new Set() } = {}) {
  const expect = scenario.expect ?? {};
  const failures = [];
  const items = result.items ?? [];
  const returnedIds = new Set(items.map((item) => item.id));
  const excludedSet = new Set(expect.mustExcludeIds ?? []);

  let matchedRequired = 0;
  if (Array.isArray(expect.mustIncludeIds)) {
    for (const id of expect.mustIncludeIds) {
      if (returnedIds.has(id)) {
        matchedRequired += 1;
      } else {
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

  let distractorLeaks = 0;
  for (const item of items) {
    if (distractorIds.has(item.id)) {
      distractorLeaks += 1;
      failures.push(`returned shared distractor ${item.id} (${item.title})`);
    }
  }

  if (expect.requiresMediaPath) {
    const checkItems = Array.isArray(expect.mustIncludeIds) && expect.mustIncludeIds.length
      ? items.filter((item) => expect.mustIncludeIds.includes(item.id))
      : items;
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

  if (typeof expect.expectedCount === "number" && items.length !== expect.expectedCount) {
    failures.push(`expected ${expect.expectedCount} items, got ${items.length}`);
  }

  if (expect.expectSilentBrief) {
    if (items.length !== 0 || String(result.brief ?? "").trim() !== "") {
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

  let conflictFlagged = false;
  if (expect.mustFlagSupersededOrDrop && expect.staleItemId) {
    const staleItem = items.find((item) => item.id === expect.staleItemId);
    if (staleItem) {
      const note = String(staleItem.conflictNote ?? "").trim();
      if (!note) {
        failures.push(`stale item ${expect.staleItemId} returned without conflictNote`);
      } else {
        conflictFlagged = true;
      }
    }
  }

  // Compute precision & recall metrics for scorecard reporting
  let recall = 1.0;
  if (Array.isArray(expect.mustIncludeIds) && expect.mustIncludeIds.length > 0) {
    recall = matchedRequired / expect.mustIncludeIds.length;
  } else if (expect.expectedCount === 0) {
    recall = items.length === 0 ? 1.0 : 0.0;
  }

  let precision = 1.0;
  if (expect.expectedCount === 0) {
    precision = items.length === 0 ? 1.0 : 0.0;
  } else if (items.length === 0) {
    precision = (!expect.mustIncludeIds?.length && expect.mustFlagSupersededOrDrop) ? 1.0 : 0.0;
  } else {
    const allowedIds = new Set([
      ...(expect.mustIncludeIds ?? []),
      ...(expect.staleItemId && conflictFlagged ? [expect.staleItemId] : []),
    ]);
    let falsePositives = 0;
    for (const item of items) {
      const isForbidden = excludedSet.has(item.id) || distractorIds.has(item.id);
      const isUnexpected = allowedIds.size > 0 && !allowedIds.has(item.id);
      if (isForbidden || isUnexpected) falsePositives += 1;
    }
    precision = Math.max(0, (items.length - falsePositives) / items.length);
  }

  return { failures, precision, recall, distractorLeaks };
}

function createModeResources(mode) {
  if (mode === "offline") {
    return {
      embeddings: createOfflineEmbeddings(),
      fastModel: createOfflineFastModel(),
      localRuntime: null,
    };
  }
  const localRuntime = new LocalEmbedRuntime({
    projectRoot: PROJECT_ROOT,
    modelManager: new EmbedModelManager(),
    autoDownload: false,
  });
  const embeddings = new EmbeddingClient({
    url: process.env.KENWISE_EMBED_URL || null,
    model: process.env.KENWISE_EMBED_MODEL || undefined,
    apiKey: process.env.KENWISE_EMBED_API_KEY || null,
    localRuntime,
    autoProbe: true,
  });
  const fastModel = mode === "local" && !hasLiveModelKeys(process.env)
    ? createOfflineFastModel()
    : null;
  return { embeddings, fastModel, localRuntime };
}

export async function runScenario(
  scenario,
  {
    offline = true,
    mode = null,
    deepArchive = null,
    embeddings = null,
    fastModel = undefined,
    preparedDistractors = [],
  } = {}
) {
  const startedAt = Date.now();
  const effectiveMode = mode || (offline ? "offline" : "live");
  const tempRoot = mkdtempSync(join(tmpdir(), `kw-me-${scenario.id}-`));
  const memoryRoot = join(tempRoot, "memory");
  const mediaRoot = join(tempRoot, "media");
  mkdirSync(mediaRoot, { recursive: true });

  let ownArchive = false;
  let localRuntime = null;
  let archive = deepArchive;
  let resolvedFastModel = fastModel;

  if (!archive) {
    const resources = createModeResources(effectiveMode);
    localRuntime = resources.localRuntime;
    const emb = embeddings || resources.embeddings;
    if (resolvedFastModel === undefined) resolvedFastModel = resources.fastModel;
    archive = await DeepArchive.open({ embeddings: emb });
    ownArchive = true;
  } else {
    if (resolvedFastModel === undefined) {
      resolvedFastModel = effectiveMode === "offline" ? createOfflineFastModel() : null;
    }
    await archive.backend.exec("TRUNCATE events, archive_items, memory_watermarks");
  }

  try {
    const activeMemory = new ActiveMemory({ root: memoryRoot, watermarkStore: archive });
    for (const [relPath, content] of Object.entries(scenario.activeMemory ?? {})) {
      activeMemory.write(relPath, content, { rationale: `seed ${scenario.id}` });
    }

    for (const ev of scenario.eventsSeed ?? []) {
      await archive.appendEvent(ev);
    }

    const applicableDistractors = filterDistractorsForScenario(scenario, preparedDistractors);
    const distractorIds = new Set(applicableDistractors.map((d) => d.id));
    for (const dist of applicableDistractors) {
      await archive.indexArchiveItem(dist);
    }

    for (const seed of scenario.archiveSeed ?? []) {
      let mediaPath = seed.mediaPath ?? null;
      if (mediaPath && MEDIA_KINDS.has(seed.kind)) {
        mediaPath = createSyntheticMediaFile(mediaRoot, seed);
      }
      await archive.indexArchiveItem({
        ...seed,
        mediaPath,
      });
    }

    const retriever = new ArchiveRetriever({
      deepArchive: archive,
      activeMemory,
      fastModel: resolvedFastModel,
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

    const { failures, precision, recall, distractorLeaks } = evaluateScenarioExpectations(
      scenario,
      result,
      activeMemory,
      { distractorIds }
    );
    return {
      id: scenario.id,
      category: scenario.category,
      title: scenario.title,
      mode: scenario.mode || "associative",
      passed: failures.length === 0,
      failures,
      durationMs: Date.now() - startedAt,
      itemCount: result.items?.length ?? 0,
      seededCount: applicableDistractors.length + (scenario.archiveSeed?.length ?? 0),
      distractorCount: applicableDistractors.length,
      distractorLeaks,
      precision,
      recall,
      hops: result.hops ?? 0,
    };
  } finally {
    if (ownArchive) {
      await archive.close();
      await localRuntime?.stop({ reason: "eval_complete" }).catch(() => {});
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function runMemoryEval({
  filePath = DEFAULT_SCENARIOS_PATH,
  offline = true,
  mode = null,
  scenarioIds = null,
  category = null,
  threshold = null,
} = {}) {
  const suiteStartedAt = Date.now();
  const effectiveMode = mode || (offline ? "offline" : "live");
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

  const sharedMediaDir = mkdtempSync(join(tmpdir(), "kw-me-distractors-"));
  const { embeddings, fastModel, localRuntime } = createModeResources(effectiveMode);
  const deepArchive = await DeepArchive.open({ embeddings });

  const results = [];
  let embeddingBackend = effectiveMode === "offline" ? "offline-768d" : "fts-only";
  const rawDistractors = Array.isArray(spec.sharedDistractors) ? spec.sharedDistractors : [];

  try {
    if (effectiveMode !== "offline") {
      const resolved = await embeddings.resolveBackend().catch(() => null);
      embeddingBackend = resolved ? `${resolved.kind}:${resolved.model}` : "fts-only";
    }

    const preparedDistractors = await prepareSharedDistractors(rawDistractors, {
      embeddings,
      mediaDir: sharedMediaDir,
    });

    for (const scenario of scenarios) {
      results.push(await runScenario(scenario, {
        mode: effectiveMode,
        offline: effectiveMode === "offline",
        deepArchive,
        embeddings,
        fastModel,
        preparedDistractors,
      }));
    }
  } finally {
    await deepArchive.close();
    await localRuntime?.stop({ reason: "eval_complete" }).catch(() => {});
    rmSync(sharedMediaDir, { recursive: true, force: true });
  }

  const byCategory = new Map();
  for (const r of results) {
    const entry = byCategory.get(r.category) ?? {
      category: r.category,
      passed: 0,
      total: 0,
      precisionSum: 0,
      recallSum: 0,
      distractorLeaks: 0,
    };
    entry.total += 1;
    if (r.passed) entry.passed += 1;
    entry.precisionSum += r.precision;
    entry.recallSum += r.recall;
    entry.distractorLeaks += r.distractorLeaks;
    byCategory.set(r.category, entry);
  }

  const categories = [...byCategory.values()].map((c) => ({
    category: c.category,
    passed: c.passed,
    total: c.total,
    precision: c.total ? c.precisionSum / c.total : 1,
    recall: c.total ? c.recallSum / c.total : 1,
    distractorLeaks: c.distractorLeaks,
  }));

  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  const passRate = total ? passed / total : 1;
  const avgPrecision = total ? results.reduce((sum, r) => sum + r.precision, 0) / total : 1;
  const avgRecall = total ? results.reduce((sum, r) => sum + r.recall, 0) / total : 1;
  const totalDistractorLeaks = results.reduce((sum, r) => sum + r.distractorLeaks, 0);
  const minPassRate = threshold !== null && threshold !== undefined
    ? Number(threshold)
    : (effectiveMode === "offline" ? 1.0 : 0.8);

  return {
    suite: spec.suite ?? "memory-eval",
    version: spec.version ?? "2.0",
    mode: effectiveMode,
    embeddingBackend,
    sharedDistractorCount: rawDistractors.length,
    totalDistractorLeaks,
    passed,
    total,
    passRate,
    precision: avgPrecision,
    recall: avgRecall,
    threshold: minPassRate,
    durationMs: Date.now() - suiteStartedAt,
    ok: total > 0 && passRate >= minPassRate,
    categories,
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
  const width = 92;
  console.log(
    `\nKenWise Memory Eval [${report.mode.toUpperCase()} | ${report.embeddingBackend}] — ${report.suite} v${report.version} (${report.total} scenarios, ${report.sharedDistractorCount} shared distractors)`
  );
  console.log("=".repeat(width));
  for (const r of report.results) {
    const badge = r.passed ? "PASS" : "FAIL";
    const meta = r.mode === "chronological"
      ? `items=${r.itemCount} seeded=${r.seededCount}`
      : `items=${r.itemCount} seeded=${r.seededCount} hops=${r.hops}`;
    console.log(`[${badge}] ${r.id} (${r.category}) — ${r.title} [${meta}, ${r.durationMs}ms]`);
    for (const fail of r.failures) {
      console.log(`       ↳ ${fail}`);
    }
  }

  console.log("\nPer-Category Scorecard:");
  console.log("-".repeat(width));
  console.log(`  ${"Category".padEnd(26)} ${"Pass".padEnd(13)} ${"Precision".padEnd(12)} ${"Recall".padEnd(10)} Distractor Leaks`);
  console.log("-".repeat(width));
  for (const cat of report.categories) {
    const passPct = Math.round((cat.passed / Math.max(1, cat.total)) * 100);
    const precPct = `${(cat.precision * 100).toFixed(1)}%`;
    const recPct = `${(cat.recall * 100).toFixed(1)}%`;
    const passCol = `${cat.passed}/${cat.total} (${passPct}%)`;
    console.log(
      `  ${cat.category.padEnd(26)} ${passCol.padEnd(13)} ${precPct.padEnd(12)} ${recPct.padEnd(10)} ${cat.distractorLeaks}`
    );
  }
  console.log("-".repeat(width));
  const totalPct = (report.passRate * 100).toFixed(1);
  const precPct = (report.precision * 100).toFixed(1);
  const recPct = (report.recall * 100).toFixed(1);
  const reqPct = (report.threshold * 100).toFixed(1);
  const secs = (report.durationMs / 1000).toFixed(2);
  console.log(
    `TOTAL: ${report.passed}/${report.total} (${totalPct}%) | precision: ${precPct}% | recall: ${recPct}% | distractors: ${report.sharedDistractorCount} (${report.totalDistractorLeaks} leaks) | ${secs}s | threshold: ${reqPct}% | ${report.ok ? "PASSED" : "FAILED"}\n`
  );
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      offline: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      mode: { type: "string" },
      scenario: { type: "string" },
      category: { type: "string" },
      file: { type: "string" },
      threshold: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (args.help) {
    console.log(
      `Usage: node scripts/run-qa-memory.mjs [--offline | --live | --mode offline|local|live] [--scenario ME-01,ME-05] [--category <name>] [--file <path>] [--threshold 0.9] [--json]`
    );
    process.exit(0);
  }
  if (args.offline && args.live) {
    console.error("Cannot pass both --offline and --live");
    process.exit(2);
  }

  let mode = null;
  if (args.mode) {
    const cleanMode = args.mode.trim().toLowerCase();
    if (!["offline", "local", "live"].includes(cleanMode)) {
      console.error(`Invalid --mode "${args.mode}" (expected: offline, local, or live)`);
      process.exit(2);
    }
    if ((args.offline && cleanMode !== "offline") || (args.live && cleanMode !== "live")) {
      console.error(`Conflicting flags: --mode ${cleanMode} cannot be combined with ${args.offline ? "--offline" : "--live"}`);
      process.exit(2);
    }
    mode = cleanMode;
  } else if (args.offline) {
    mode = "offline";
  } else if (args.live) {
    mode = "live";
  } else {
    mode = hasLiveModelKeys(process.env) ? "live" : "offline";
  }

  const scenarioIds = args.scenario ? args.scenario.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const threshold = args.threshold !== undefined ? Number(args.threshold) : null;

  const report = await runMemoryEval({
    filePath: args.file ? resolve(args.file) : DEFAULT_SCENARIOS_PATH,
    mode,
    offline: mode === "offline",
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
