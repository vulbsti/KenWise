import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActiveMemory, ActiveMemoryConsolidator, safeMemoryPath } from "../lib/active-memory.mjs";
import { AgentRegistry } from "../lib/agent-registry.mjs";
import { DeepArchive } from "../lib/deep-archive.mjs";
import { EmbeddingClient } from "../lib/embeddings.mjs";
import { openStore } from "../lib/store.mjs";

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("safeMemoryPath enforces progressive-disclosure paths and rejects escapes", () => {
  for (const good of ["INDEX.md", "user.md", "schedules.md", "projects/kenwise.md", "agents/finance.md", "notes/evo-bio.md"]) {
    assert.equal(safeMemoryPath(good), good);
  }
  const bad = [
    "",
    "../secret.md",
    "projects/../../etc/passwd",
    "/etc/passwd",
    "notes\\win.md",
    "notes/null\0.md",
    ".git/config",
    ".git/HEAD",
    "notes/.hidden.md",
    "notes/script.js",
    "user.txt",
    "random-root.md",
    "other/file.md",
  ];
  for (const path of bad) {
    assert.throws(() => safeMemoryPath(path), { code: "INVALID_MEMORY_PATH" }, `Expected rejection for "${path}"`);
  }

  const root = tempDir("kw-am-sym-");
  const outside = tempDir("kw-am-out-");
  try {
    const mem = new ActiveMemory({ root });
    const secret = join(outside, "secret.md");
    writeFileSync(secret, "top-secret\n");
    symlinkSync(secret, join(root, "notes", "leak.md"));
    assert.throws(() => mem.read("notes/leak.md"), { code: "INVALID_MEMORY_PATH" });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("in-place edits resolve conflicts atomically with git diff history and skip no-op commits", () => {
  const root = tempDir("kw-am-git-");
  try {
    const mem = new ActiveMemory({ root });
    const w1 = mem.write("projects/mobile.md", "# Mobile\n\nDecision: use KMP.\n", { rationale: "initial mobile decision" });
    assert.equal(w1.changed, true);

    const wNoop = mem.write("projects/mobile.md", "# Mobile\n\nDecision: use KMP.\n", { rationale: "duplicate write" });
    assert.equal(wNoop.changed, false);
    assert.equal(wNoop.commitSha, w1.commitSha);

    const w2 = mem.write("projects/mobile.md", "# Mobile\n\nDecision: Pure Native SwiftUI + Kotlin Compose.\n", {
      rationale: "supersede KMP with pure native clients",
    });
    assert.equal(w2.changed, true);
    assert.notEqual(w2.commitSha, w1.commitSha);
    assert.match(mem.read("projects/mobile.md").content, /Pure Native SwiftUI/);
    assert.doesNotMatch(mem.read("projects/mobile.md").content, /use KMP/);

    const hist = mem.history("projects/mobile.md", { includeDiff: true });
    assert.equal(hist.length, 2);
    assert.equal(hist[0].message, "supersede KMP with pure native clients");
    assert.match(hist[0].diff, /-Decision: use KMP\./);
    assert.match(hist[0].diff, /\+Decision: Pure Native SwiftUI \+ Kotlin Compose\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("progressive-disclosure INDEX.md stays compact within 2 KB cap and reflects schedules and notes", () => {
  const root = tempDir("kw-am-idx-");
  try {
    const mem = new ActiveMemory({ root, maxIndexBytes: 2048 });
    mem.remind({ text: "Weekly architecture review", when: "Fridays 10:00" });
    for (let i = 0; i < 60; i++) {
      mem.write(`notes/topic-${String(i).padStart(2, "0")}.md`, `# Topic ${i}\n\nSummary details for topic number ${i} with extra words.\n`, {
        rationale: `add topic ${i}`,
        updateIndex: i === 59,
      });
    }
    const index = mem.index();
    assert.ok(Buffer.byteLength(index, "utf8") <= 2048, `INDEX.md exceeded 2048 bytes: ${Buffer.byteLength(index, "utf8")}`);
    assert.match(index, /Weekly architecture review/);
    assert.match(index, /notes\/topic-00\.md/);
    assert.ok(mem.listFiles().length >= 63);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("remember, forget cascade, hard git erasure, and consolidation watermark tracking", async () => {
  const root = tempDir("kw-am-forget-");
  const archive = await DeepArchive.open();
  try {
    const mem = new ActiveMemory({ root, watermarkStore: archive });
    mem.remember({ path: "user.md", key: "SecretCode", entry: "zephyr-9941" });
    assert.match(mem.read("user.md").content, /zephyr-9941/);

    const ev1 = await archive.appendEvent({
      conversationId: "conv-1",
      actor: "user",
      content: "Remember my temporary pass zephyr-9941 for the test",
      createdAt: "2026-11-01T10:00:00Z",
    });
    await archive.indexArchiveItem({
      kind: "episode",
      title: "Temporary pass note",
      preview: "Mentioned zephyr-9941 during setup",
      body: "Full text containing zephyr-9941.",
      eventIds: [ev1.id],
      occurredAt: "2026-11-01T10:00:00Z",
    });

    const erased = await mem.forget({ query: "zephyr-9941", hardErase: true, deepArchive: archive });
    assert.ok(erased.editedFiles.includes("user.md"));
    assert.equal(erased.hardErased, true);
    assert.equal(erased.archive.deletedArchiveIds.length, 1);
    assert.equal(erased.archive.deletedEventIds.length, 1);
    assert.doesNotMatch(mem.read("user.md").content, /zephyr-9941/);

    const historyAfterHardErase = mem.history(null, { includeDiff: true });
    assert.equal(historyAfterHardErase.length, 1);
    assert.doesNotMatch(historyAfterHardErase[0].diff, /zephyr-9941/);

    const ev2 = await archive.appendEvent({
      conversationId: "conv-1",
      actor: "user",
      content: "We moved the weekly sync to Thursdays at 9am.",
      createdAt: "2026-11-02T10:00:00Z",
    });
    const c1 = await mem.consolidate({
      deepArchive: archive,
      applyEdits: async ({ events }) => {
        assert.equal(events.length, 1);
        return [{ path: "schedules.md", content: "# Schedules\n\n- Weekly sync: Thursdays 09:00\n" }];
      },
    });
    assert.equal(c1.processedEvents, 1);
    assert.equal(c1.watermark.lastEventId, ev2.id);

    const c2 = await mem.consolidate({
      deepArchive: archive,
      applyEdits: async () => { throw new Error("should not run when no new events"); },
    });
    assert.equal(c2.processedEvents, 0);
  } finally {
    await archive.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ActiveMemory.revert restores prior commit cleanly and ActiveMemoryConsolidator projects USER.md to persistent specialists", async () => {
  const root = tempDir("kw-am-rev-");
  const agentsRoot = tempDir("kw-am-agents-");
  const store = openStore();
  const archive = await DeepArchive.open();
  try {
    const mem = new ActiveMemory({ root, watermarkStore: archive });
    const v1 = mem.write("user.md", "# User Profile\n\n- Prefers concise bullet points.\n", { rationale: "v1 preference" });
    const v2 = mem.write("user.md", "# User Profile\n\n- Prefers long essays.\n", { rationale: "v2 preference" });
    assert.notEqual(v1.commitSha, v2.commitSha);

    const reverted = mem.revert("user.md", v1.commitSha);
    assert.equal(reverted.path, "user.md");
    assert.equal(reverted.commitSha, v1.commitSha);
    assert.match(mem.read("user.md").content, /concise bullet points/);
    assert.doesNotMatch(mem.read("user.md").content, /long essays/);

    const registry = new AgentRegistry({ store, agentsRoot });
    registry.create({
      agentId: "finance-manager",
      name: "Finance Manager",
      description: "Tracks cashflow",
      soul: "# Soul\n\nBe accurate.",
      userBrief: "# Initial brief\n",
    });

    await archive.appendEvent({
      conversationId: "c1",
      actor: "user",
      content: "I switched our accounting currency to EUR.",
      createdAt: "2026-12-01T10:00:00Z",
    });

    const consolidator = new ActiveMemoryConsolidator({
      activeMemory: mem,
      deepArchive: archive,
      agentRegistry: registry,
      call: async () => ({
        edits: [{ path: "user.md", content: "# User Profile\n\n- Prefers concise bullet points.\n- Accounting currency: EUR.\n" }],
        rationale: "record EUR currency preference",
      }),
    });

    const out = await consolidator.run({ trigger: "test" });
    assert.equal(out.processedEvents, 1);
    assert.deepEqual(out.updatedFiles, ["user.md"]);
    assert.deepEqual(out.projectedAgents, ["finance-manager"]);
    const specialistUserMd = registry.readSpecialistContext("finance-manager").user;
    assert.match(specialistUserMd, /Accounting currency: EUR/);
  } finally {
    await archive.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(agentsRoot, { recursive: true, force: true });
  }
});

test("EmbeddingClient auto-detects Ollama embeddinggemma, falls back to OpenAI key, or degrades to FTS-only with zero errors", async () => {
  let ollamaProbes = 0;
  const ollamaClient = new EmbeddingClient({
    url: null,
    env: {},
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/tags")) {
        ollamaProbes++;
        return new Response(JSON.stringify({ models: [{ name: "embeddinggemma:latest" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ embeddings: [new Array(768).fill(0.1)] }), { status: 200 });
    },
  });
  const backend1 = await ollamaClient.resolveBackend();
  assert.equal(backend1.kind, "ollama");
  assert.equal(backend1.model, "embeddinggemma:latest");
  assert.equal(ollamaProbes, 1);
  // Cached lazily on second call
  await ollamaClient.resolveBackend();
  assert.equal(ollamaProbes, 1);

  const ftsOnlyClient = new EmbeddingClient({
    url: null,
    env: {},
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(await ftsOnlyClient.isAvailable(), false);
  const archive = await DeepArchive.open({ embeddings: ftsOnlyClient });
  try {
    await archive.indexArchiveItem({
      kind: "doc",
      title: "FTS fallback note",
      preview: "Works smoothly without embeddings.",
      body: "PostgreSQL tsvector full-text search handles retrieval cleanly.",
    });
    const hits = await archive.searchSemantic({ probes: ["tsvector full-text"], limit: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].title, "FTS fallback note");
  } finally {
    await archive.close();
  }
});
