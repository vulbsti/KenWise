import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActiveMemory } from "../lib/active-memory.mjs";
import { ArchiveRetriever, BackgroundScout } from "../lib/archive-retriever.mjs";
import { DeepArchive } from "../lib/deep-archive.mjs";
import {
  EmbeddingClient,
  FAST_DIM,
  FULL_DIM,
  cosineSimilarity,
  formatEmbeddingInput,
  l2Normalize,
  truncateAndNormalize,
} from "../lib/embeddings.mjs";

function makeBasisVector(weights) {
  const vec = new Array(FULL_DIM).fill(0);
  for (const [idx, val] of Object.entries(weights)) vec[Number(idx)] = val;
  return l2Normalize(vec);
}

test("Matryoshka 768d -> 256d truncation re-normalizes to unit L2 norm and prefixes are asymmetric", () => {
  const raw = new Array(FULL_DIM).fill(0);
  raw[0] = 3;
  raw[1] = 4;
  raw[400] = 12; // sits outside the 256d prefix so raw slice norm != 1

  const v768 = l2Normalize(raw);
  const v256 = truncateAndNormalize(v768, FAST_DIM);

  assert.equal(v768.length, 768);
  assert.equal(v256.length, 256);

  const norm256 = Math.sqrt(v256.reduce((sum, x) => sum + x * x, 0));
  assert.ok(Math.abs(norm256 - 1.0) < 1e-6, `Expected unit L2 norm, got ${norm256}`);
  assert.ok(Math.abs(v256[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(v256[1] - 0.8) < 1e-6);

  assert.equal(formatEmbeddingInput({ mode: "document", title: "Bio", text: "Abdomen study" }), "title: Bio | text: Abdomen study");
  assert.equal(formatEmbeddingInput({ mode: "query", text: "pair bonding", task: "search" }), "task: search result | query: pair bonding");
  assert.equal(formatEmbeddingInput({ mode: "query", text: "HNSW index", task: "code" }), "task: code retrieval | query: HNSW index");
  const rawMedia = { mediaPath: "clip.mp4", mimeType: "video/mp4" };
  assert.deepEqual(formatEmbeddingInput({ mode: "media", media: rawMedia }), rawMedia);
});

test("PGlite pgvector two-stage 256d HNSW -> 768d rescore, BM25 tsvector, chronological lookup, and watermarks", async () => {
  const archive = await DeepArchive.open();
  try {
    assert.equal(archive.engine, "pglite");

    // Two items share the exact same 256d prefix (score256 == 1.0), but item B aligns in dims 256..767.
    const queryVec = makeBasisVector({ 0: 0.7, 300: 0.7 });
    const itemAVec = makeBasisVector({ 0: 0.85, 300: -0.5 });
    const itemBVec = makeBasisVector({ 0: 0.7, 300: 0.7 });

    const itemA = await archive.indexArchiveItem({
      kind: "doc",
      title: "Surface match only",
      preview: "Matches coarse 256d cluster but diverges in full 768d space.",
      body: "Full body A should NOT be returned by searchSemantic previews.",
      occurredAt: "2026-11-24T10:00:00Z",
      emb768: itemAVec,
    });
    const itemB = await archive.indexArchiveItem({
      kind: "doc",
      title: "Deep 768d match",
      preview: "Aligns in both 256d Matryoshka prefix and full 768d representation.",
      body: "Full body B with evolutionary biology details.",
      occurredAt: "2026-11-24T15:00:00Z",
      emb768: itemBVec,
    });
    const itemC = await archive.indexArchiveItem({
      kind: "episode",
      title: "Wednesday database notes",
      preview: "PostgreSQL pgvector migration check on Wednesday.",
      body: "Verified pgvector HNSW index creation.",
      occurredAt: "2026-11-25T11:00:00Z",
      emb768: makeBasisVector({ 10: 1 }),
    });

    const sem = await archive.searchSemantic({
      probes: [{ query: "deep representation", emb768: queryVec }],
      limit: 5,
    });
    assert.equal(sem[0].id, itemB.id);
    assert.ok(sem[0].score768 > sem.find((x) => x.id === itemA.id).score768);
    assert.ok(Math.abs(sem[0].score768 - cosineSimilarity(queryVec, itemBVec)) < 1e-4);
    assert.equal("body" in sem[0], false, "searchSemantic must return compact previews without full body");

    const bm25Only = await archive.searchSemantic({ probes: ["pgvector migration"], limit: 5 });
    assert.equal(bm25Only[0].id, itemC.id);
    assert.ok(bm25Only[0].bm25Score > 0);

    const tuesday = await archive.searchChronological({
      from: "2026-11-24T00:00:00Z",
      to: "2026-11-24T23:59:59Z",
    });
    assert.deepEqual(tuesday.items.map((i) => i.id), [itemB.id, itemA.id]);

    const wm = await archive.setWatermark("episode_chunker", { lastEventTime: "2026-11-24T15:00:00Z" });
    assert.equal(wm.jobName, "episode_chunker");
    assert.equal((await archive.getWatermark("episode_chunker")).lastEventTime, "2026-11-24T15:00:00.000Z");
  } finally {
    await archive.close();
  }
});

test("ArchiveRetriever enforces context-frame filtering, Active Memory conflict checks, max-2-hop bound, and quiet BackgroundScout", async () => {
  const scenarios = JSON.parse(readFileSync(new URL("../../../qa/memory-eval/scenarios.json", import.meta.url), "utf8"));
  assert.ok(scenarios.scenarios.length >= 6);

  const root = mkdtempSync(join(tmpdir(), "kw-ret-"));
  const seenInputs = [];
  const embeddings = new EmbeddingClient({
    provider: async ({ inputs }) => {
      seenInputs.push(...inputs);
      return inputs.map((input) => {
        const text = String(input).toLowerCase();
        if (text.includes("abdomen") || text.includes("attraction") || text.includes("evolution") || text.includes("relationship")) {
          return makeBasisVector({ 1: 0.9, 2: text.includes("alice") ? -0.2 : 0.4 });
        }
        if (text.includes("nightingale") && text.includes("hardware")) return makeBasisVector({ 5: 1 });
        if (text.includes("budget") || text.includes("nightingale")) return makeBasisVector({ 4: 1 });
        return makeBasisVector({ 50: 1 });
      });
    },
  });

  const archive = await DeepArchive.open({ embeddings });
  try {
    const activeMemory = new ActiveMemory({ root });
    activeMemory.write("projects/mobile-clients.md", "# Mobile Clients\n\n- Pure Native SwiftUI + Kotlin Compose (KMP rejected).\n", {
      rationale: "seed active truth",
    });

    // Seed ME-01 (evolutionary biology vs Alice & Bob fiction) and ME-05 (2-hop Project Nightingale)
    const me01 = scenarios.scenarios.find((s) => s.id === "ME-01");
    const me05 = scenarios.scenarios.find((s) => s.id === "ME-05");
    for (const item of [...me01.archiveSeed, ...me05.archiveSeed]) {
      await archive.indexArchiveItem(item);
    }
    assert.ok(seenInputs.some((i) => i.startsWith("title: ")), "indexed text must use asymmetric document prefix");

    // 1) Frame filtering: accepts evolutionary biology note, rejects Alice & Bob fiction
    const retriever = new ArchiveRetriever({
      deepArchive: archive,
      activeMemory,
      fastModel: async ({ task, candidates, hop }) => {
        if (task === "expand_probes") {
          return {
            probes: [{ query: "evolutionary biology human attraction", task: "search" }],
            keywords: ["evolution", "relationship"],
            excludeFrame: "Reject fictional character relationship stories like Alice and Bob.",
          };
        }
        assert.equal(hop, 1);
        assert.equal("body" in candidates[0], false, "filter step must only inspect compact previews");
        const bio = candidates.find((c) => c.title.toLowerCase().includes("abdomen"));
        return { keep: bio ? [{ id: bio.id, reason: "Analytical evolutionary biology evidence matching essay frame." }] : [], followUpProbes: [] };
      },
    });

    const res1 = await retriever.retrieveAssociative({
      query: me01.query,
      conversationFrame: me01.conversationFrame,
    });
    assert.equal(res1.hops, 1);
    assert.deepEqual(res1.items.map((i) => i.id), me01.expect.mustIncludeIds);
    assert.ok(res1.items[0].body.includes("waist-to-hip ratio"), "kept item must be hydrated with full body");
    assert.ok(seenInputs.some((i) => i.startsWith("task: search result | query: ")), "search probe must use asymmetric query prefix");

    // 2) Multi-hop chain with strict max-2-hop bound even if hop 2 asks for a 3rd hop
    let filterCalls = 0;
    const multiHopRetriever = new ArchiveRetriever({
      deepArchive: archive,
      activeMemory,
      fastModel: async ({ task, candidates, hop }) => {
        if (task === "expand_probes") {
          return { probes: [{ query: "Q4 infrastructure budget", task: "search" }], keywords: ["budget"], excludeFrame: "" };
        }
        filterCalls++;
        if (hop === 1) {
          const budget = candidates.find((c) => c.title.includes("budget"));
          return {
            keep: budget ? [{ id: budget.id, reason: "Approved $180/mo for Project Nightingale" }] : [],
            followUpProbes: [{ query: "Project Nightingale hardware spec", task: "search" }],
          };
        }
        const spec = candidates.find((c) => c.title.includes("hardware spec"));
        return {
          keep: spec ? [{ id: spec.id, reason: "Linked Project Nightingale VM hardware spec" }] : [],
          followUpProbes: [{ query: "attempt forbidden hop 3", task: "search" }],
        };
      },
    });

    const res2 = await multiHopRetriever.retrieveAssociative({
      query: me05.query,
      conversationFrame: me05.conversationFrame,
      maxHops: 5, // must still clamp to hard max 2
    });
    assert.equal(res2.hops, 2);
    assert.equal(filterCalls, 2);
    assert.deepEqual(res2.items.map((i) => i.id), me05.expect.mustIncludeIds);

    // 3) Quiet BackgroundScout: ignores trivial chatter, buffers gems asynchronously, stays silent on noise
    const scout = new BackgroundScout({ retriever, cooldownMs: 0 });
    assert.equal(scout.notify({ conversationId: "c1", message: "ok" }).scheduled, false);
    assert.equal(scout.notify({ conversationId: "c1", message: me01.query, conversationFrame: me01.conversationFrame }).scheduled, true);
    await scout.whenIdle();
    const gems = scout.drain("c1");
    assert.equal(gems.length, 1);
    assert.deepEqual(gems[0].items.map((i) => i.id), me01.expect.mustIncludeIds);
    assert.equal(scout.drain("c1").length, 0);

    const silentRetriever = new ArchiveRetriever({
      deepArchive: archive,
      fastModel: async ({ task }) => (task === "expand_probes" ? { probes: [{ query: "WebGPU compute shader", task: "code" }] } : { keep: [], followUpProbes: [] }),
    });
    const quietScout = new BackgroundScout({ retriever: silentRetriever, cooldownMs: 0 });
    quietScout.notify({ conversationId: "c2", message: "Debugging WebGPU compute shader memory barriers right now" });
    await quietScout.whenIdle();
    assert.equal(quietScout.drain("c2").length, 0);
  } finally {
    await archive.close();
    rmSync(root, { recursive: true, force: true });
  }
});
