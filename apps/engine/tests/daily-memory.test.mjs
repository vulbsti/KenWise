import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActiveMemory } from "../lib/active-memory.mjs";
import { AgentRegistry } from "../lib/agent-registry.mjs";
import { ApprovalManager } from "../lib/approvals.mjs";
import { DailyCompiler } from "../lib/daily-compiler.mjs";
import { DeepArchive } from "../lib/deep-archive.mjs";
import { FULL_DIM, l2Normalize } from "../lib/embeddings.mjs";
import { ScopedMcpServer } from "../lib/mcp-server.mjs";
import { RawLogStore } from "../lib/raw-logs.mjs";
import { openStore } from "../lib/store.mjs";

function makeBasisVector(weights) {
  const vec = new Array(FULL_DIM).fill(0);
  for (const [idx, val] of Object.entries(weights)) vec[Number(idx)] = val;
  return l2Normalize(vec);
}

test("RawLogStore: crash-safe durable append, listDays, Codex-style readLog, bounded grepLogs, and atomic eraseMatching", () => {
  const root = mkdtempSync(join(tmpdir(), "kw-rawlogs-"));
  try {
    const logsDir = join(root, "logs");
    const rawLogs = new RawLogStore({ root: logsDir });

    assert.equal(statSync(logsDir).mode & 0o777, 0o700);

    const a1 = rawLogs.append({
      ts: "2026-12-13T09:15:00.000Z",
      conversationId: "default",
      actor: "user",
      content: "We decided to use PostgreSQL with pgvector for Deep Archive.",
    });
    const a2 = rawLogs.append({
      ts: "2026-12-13T09:16:00.000Z",
      conversationId: "default",
      actor: "kenwise",
      content: "Noted — single schema on PGlite locally and PostgreSQL in cloud.",
    });
    const a3 = rawLogs.append({
      ts: "2026-12-13T14:22:00.000Z",
      conversationId: "work-1",
      actor: "agent:coder",
      kind: "agent_run",
      content: "Completed migration script with SECRET_TOKEN_ALPHA redacted test marker.",
    });
    const longText = "x".repeat(2150);
    const a4 = rawLogs.append({
      ts: "2026-12-14T11:05:00.000Z",
      conversationId: "default",
      actor: "user",
      content: `Long note: ${longText}`,
    });

    assert.equal(a1.date, "2026-12-13");
    assert.equal(a1.line, 1);
    assert.equal(a2.line, 2);
    assert.equal(a3.line, 3);
    assert.equal(a4.date, "2026-12-14");
    assert.equal(a4.line, 1);

    const day13File = join(logsDir, "2026-12-13.jsonl");
    assert.equal(statSync(day13File).mode & 0o777, 0o600);
    assert.equal(readFileSync(day13File, "utf8").trim().split("\n").length, 3);

    // listDays newest-first
    const days = rawLogs.listDays();
    assert.deepEqual(days.map((d) => d.date), ["2026-12-14", "2026-12-13"]);
    assert.equal(days[1].lines, 3);
    assert.equal(days[1].firstTs, "2026-12-13T09:15:00.000Z");
    assert.equal(days[1].lastTs, "2026-12-13T14:22:00.000Z");
    assert.deepEqual(days[1].actors, ["agent:coder", "kenwise", "user"]);

    // readLog with line range, pagination, and Codex-style formatting
    const page1 = rawLogs.readLog({ date: "2026-12-13", fromLine: 1, limit: 2 });
    assert.equal(page1.totalLines, 3);
    assert.equal(page1.returned, 2);
    assert.equal(page1.hasMore, true);
    assert.match(page1.formatted, /^\[L1 09:15\] \(default\) user: We decided to use PostgreSQL/);
    assert.match(page1.formatted, /\[L2 09:16\] \(default\) kenwise: Noted/);

    const filtered = rawLogs.readLog({ date: "2026-12-13", conversationId: "work-1" });
    assert.equal(filtered.returned, 1);
    assert.equal(filtered.entries[0].line, 3);
    assert.match(filtered.formatted, /\[L3 14:22\] \(work-1\) agent:coder \[agent_run\]:/);

    const truncated = rawLogs.readLog({ date: "2026-12-14" });
    assert.match(truncated.formatted, /\[truncated \d+ chars\]$/);

    // grepLogs across multiple days, date bounds, literal & safe regex, and ReDoS rejection
    const grepAll = rawLogs.grepLogs({ pattern: "pgvector|Long note" });
    assert.equal(grepAll.totalMatches, 2);
    assert.deepEqual(grepAll.hits.map((h) => `${h.date}:${h.line}`), ["2026-12-14:1", "2026-12-13:1"]);

    const grepBounded = rawLogs.grepLogs({ pattern: "pgvector|Long note", from: "2026-12-13", to: "2026-12-13" });
    assert.equal(grepBounded.totalMatches, 1);
    assert.equal(grepBounded.hits[0].date, "2026-12-13");

    assert.throws(() => rawLogs.grepLogs({ pattern: "(a+)+$" }), { code: "UNSAFE_GREP_PATTERN" });

    // Atomic eraseMatching removes matching lines completely and preserves 0o600
    const erased = rawLogs.eraseMatching({ queries: ["secret_token_alpha"] });
    assert.deepEqual(erased, { filesUpdated: 1, linesRemoved: 1 });
    assert.equal(statSync(day13File).mode & 0o777, 0o600);
    assert.equal(readFileSync(day13File, "utf8").toLowerCase().includes("secret_token_alpha"), false);
    assert.equal(rawLogs.grepLogs({ pattern: "SECRET_TOKEN_ALPHA" }).totalMatches, 0);

    // Subsequent append picks up accurate 1-based line number after rewrite
    const afterErase = rawLogs.append({
      ts: "2026-12-13T18:00:00.000Z",
      actor: "user",
      content: "Clean follow-up line.",
    });
    assert.equal(afterErase.line, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("DailyCompiler: compiles multi-topic day with Active Memory context, updates in place idempotently, projects USER.md, and avoids head-of-line blocking", async () => {
  const root = mkdtempSync(join(tmpdir(), "kw-compiler-"));
  const store = openStore({ path: ":memory:" });
  const deepArchive = await DeepArchive.open();
  try {
    const rawLogs = new RawLogStore({ root: join(root, "logs") });
    const activeMemory = new ActiveMemory({ root: join(root, "memory") });
    activeMemory.write("user.md", "# User Profile\n\n- Prefers crisp architectural summaries.\n", { rationale: "seed user" });
    activeMemory.write("projects/kenwise.md", "# KenWise\n\n- Status: migrating from mechanical chunking to daily compiler.\n", { rationale: "seed project" });

    const agentRegistry = new AgentRegistry({ store, agentsRoot: join(root, "agents") });
    agentRegistry.create({
      agentId: "researcher",
      name: "Research Specialist",
      archetype: "openclaw_specialist",
      description: "Deep technical researcher",
    });

    // Seed 2026-12-13 (rich multi-topic day: chat + agent_run + media)
    rawLogs.append({
      ts: "2026-12-13T09:00:00.000Z",
      conversationId: "default",
      actor: "user",
      content: "Let's finalize the Daily Intelligence Compiler design and drop 10-turn chunking.",
    });
    rawLogs.append({
      ts: "2026-12-13T09:05:00.000Z",
      conversationId: "default",
      actor: "kenwise",
      content: "Agreed: compile full days into journals, typed archive units, and Active Memory updates.",
    });
    rawLogs.append({
      ts: "2026-12-13T11:30:00.000Z",
      conversationId: "work-9",
      actor: "agent:coder",
      kind: "agent_run",
      content: "Implemented RawLogStore with 0o600 append-only daily logs and atomic erasure.",
    });
    rawLogs.append({
      ts: "2026-12-13T15:10:00.000Z",
      conversationId: "default",
      actor: "user",
      kind: "media",
      content: "Whiteboard diagram showing Two-Plane Memory + Daily Compiler flow.",
      metadata: { mediaPath: "/tmp/whiteboard.png", mimeType: "image/png", title: "Memory Architecture Whiteboard" },
    });

    // Seed 2026-12-12 (earlier day) and 2026-12-14 ("today" according to clock)
    rawLogs.append({
      ts: "2026-12-12T10:00:00.000Z",
      actor: "user",
      content: "Discussed latency targets for local PGlite vector search.",
    });
    rawLogs.append({
      ts: "2026-12-14T08:30:00.000Z",
      actor: "user",
      content: "In-progress work for today that should not be auto-compiled until forced or includeToday.",
    });

    const enqueued = [];
    const seenContexts = [];
    let compileCalls = 0;

    const compiler = new DailyCompiler({
      rawLogs,
      activeMemory,
      deepArchive,
      agentRegistry,
      embeddingQueue: { enqueue: (item) => enqueued.push({ itemId: item.itemId, kind: item.kind, title: item.title, text: item.text }) },
      journalsRoot: join(root, "journals"),
      clock: () => Date.parse("2026-12-14T16:00:00.000Z"),
      compile: async ({ date, entries, activeMemory: memCtx }) => {
        compileCalls++;
        seenContexts.push({ date, count: entries.length, memCtx });
        return {
          journalMarkdown: `# Daily Journal — ${date}\n\n## Highlights\n- Finalized Daily Compiler architecture [L1-L2].\n- Shipped RawLogStore [L3] and captured whiteboard [L4].\n`,
          memoryUnits: [
            {
              kind: "decision",
              slug: "daily-compiler-design",
              title: "Adopted Daily Intelligence Compiler over 10-turn chunking",
              preview: "Replaced mechanical 10-turn chunking with context-aware daily compilation.",
              body: `Entries compiled: ${entries.length}. Compile pass #${compileCalls}.`,
              tags: ["memory", "architecture"],
              lineRange: [1, 2],
            },
            {
              kind: "work_outcome",
              slug: "raw-log-store",
              title: "Shipped crash-safe RawLogStore",
              preview: "Append-only 0o600 daily logs with atomic hard erasure.",
              body: "Agent coder implemented RawLogStore.",
              tags: ["storage"],
              lineRange: [3, 3],
            },
            {
              kind: "media_anchor",
              slug: "whiteboard-diagram",
              title: "Memory Architecture Whiteboard",
              preview: "Whiteboard photo showing Two-Plane Memory + Daily Compiler flow.",
              body: "Whiteboard reference.",
              tags: ["diagram"],
              lineRange: [4, 4],
            },
          ],
          activeMemoryEdits: [
            { path: "INDEX.md", content: "# MUST BE IGNORED" },
            {
              path: "projects/kenwise.md",
              content: "# KenWise\n\n- Status: Daily Intelligence Compiler and RawLogStore shipped.\n",
            },
          ],
        };
      },
    });

    // First compile of 2026-12-13
    const first = await compiler.compileDay("2026-12-13");
    assert.equal(first.compiled, true);
    assert.equal(first.lines, 4);
    assert.equal(first.memoryUnits.length, 3);
    assert.deepEqual(first.memoryUnits.map((u) => u.kind), ["decision", "work_outcome", "media_anchor"]);
    assert.equal(first.memoryUnits[2].mediaPath, "/tmp/whiteboard.png");
    assert.equal(enqueued.length, 3);
    assert.equal(enqueued[0].itemId, first.memoryUnits[0].id);
    assert.equal(typeof enqueued[0].text, "string");

    // Compiler received Active Memory context (INDEX, user.md, projects/kenwise.md)
    assert.match(seenContexts[0].memCtx.user, /crisp architectural summaries/);
    assert.equal(seenContexts[0].memCtx.projects.some((p) => p.path === "projects/kenwise.md"), true);

    // Journal written with 0o600 permissions & readable via readJournal/listJournals
    assert.equal(statSync(first.journalPath).mode & 0o777, 0o600);
    const journal = compiler.readJournal("2026-12-13");
    assert.equal(journal.exists, true);
    assert.match(journal.content, /Finalized Daily Compiler architecture/);
    assert.deepEqual(compiler.listJournals().map((j) => j.date), ["2026-12-13"]);

    // Active Memory updated in place, INDEX.md protected, specialist USER.md projection queued
    assert.deepEqual(first.activeMemoryUpdated, ["projects/kenwise.md"]);
    assert.match(activeMemory.read("projects/kenwise.md").content, /Daily Intelligence Compiler and RawLogStore shipped/);
    assert.equal(activeMemory.index().includes("MUST BE IGNORED"), false);
    assert.deepEqual(first.projectedAgents, ["researcher"]);
    const specialistUser = agentRegistry.readSpecialistContext("researcher").user;
    assert.match(specialistUser, /Daily Intelligence Compiler and RawLogStore shipped/);
    assert.match(specialistUser, /crisp architectural summaries/);

    // Second compile with no new lines -> skipped cleanly (idempotent, no extra model calls)
    const second = await compiler.compileDay("2026-12-13");
    assert.equal(second.compiled, false);
    assert.equal(second.skipped, "up_to_date");
    assert.equal(compileCalls, 1);

    // New line arrives on 2026-12-13 -> re-compiles & updates existing DeepArchive IDs in place (ZERO duplicates)
    rawLogs.append({
      ts: "2026-12-13T19:00:00.000Z",
      actor: "user",
      content: "Also added deterministic UUIDs so re-compilation updates cleanly in place.",
    });
    const third = await compiler.compileDay("2026-12-13");
    assert.equal(third.compiled, true);
    assert.equal(third.lines, 5);
    assert.deepEqual(third.memoryUnits.map((u) => u.id), first.memoryUnits.map((u) => u.id));
    const storedDay13 = await deepArchive.searchChronological({
      from: "2026-12-13T00:00:00.000Z",
      to: "2026-12-13T23:59:59.999Z",
    });
    assert.equal(storedDay13.items.length, 3, "re-compiling same day must update in place without duplicates");
    assert.match(storedDay13.items.find((i) => i.kind === "decision").body, /Compile pass #2/);

    // compilePendingDays skips today (2026-12-14) and up-to-date 2026-12-13, compiles uncompiled 2026-12-12
    const pending = await compiler.compilePendingDays({ includeToday: false });
    assert.deepEqual(pending.compiledDays, ["2026-12-12"]);
    assert.equal(pending.skippedDays.some((s) => s.date === "2026-12-14" && s.reason === "today_or_future"), true);
    assert.equal(pending.skippedDays.some((s) => s.date === "2026-12-13" && s.reason === "up_to_date"), true);

    // Offline / failing compiler falls back cleanly to deterministic extractive compilation without blocking other days
    const offlineCompiler = new DailyCompiler({
      rawLogs,
      activeMemory,
      deepArchive,
      journalsRoot: join(root, "journals"),
      clock: () => Date.parse("2026-12-14T16:00:00.000Z"),
      call: async () => { throw new Error("network offline"); },
      log: () => {},
    });
    const todayRes = await offlineCompiler.compileDay("2026-12-14");
    assert.equal(todayRes.compiled, true);
    assert.equal(todayRes.usedFallback, true);
    assert.ok(todayRes.memoryUnits.length >= 1);
    assert.equal(todayRes.memoryUnits[0].kind, "daily_digest");

    // Per-day independence: an unexpected error on one day never blocks other days in compilePendingDays
    rawLogs.append({ ts: "2026-12-10T10:00:00.000Z", actor: "user", content: "Day 10 independent activity." });
    rawLogs.append({ ts: "2026-12-11T10:00:00.000Z", actor: "user", content: "Day 11 independent activity." });
    const flakyArchive = {
      getWatermark: (k) => deepArchive.getWatermark(k),
      setWatermark: (k, v) => deepArchive.setWatermark(k, v),
      indexArchiveItem: async (item) => {
        if (String(item.occurredAt).startsWith("2026-12-10")) throw new Error("simulated day 10 DB failure");
        return deepArchive.indexArchiveItem(item);
      },
    };
    const independentCompiler = new DailyCompiler({
      rawLogs,
      activeMemory,
      deepArchive: flakyArchive,
      journalsRoot: join(root, "journals"),
      clock: () => Date.parse("2026-12-14T16:00:00.000Z"),
      call: null,
      log: () => {},
    });
    const batch = await independentCompiler.compilePendingDays({ includeToday: false });
    assert.deepEqual(batch.compiledDays, ["2026-12-11"]);
    assert.equal(batch.errors.length, 1);
    assert.equal(batch.errors[0].date, "2026-12-10");
  } finally {
    await deepArchive.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("DeepArchive: listUnembeddedItems and updateItemEmbeddings backfill enables vector search", async () => {
  const archive = await DeepArchive.open();
  try {
    const older = await archive.indexArchiveItem({
      kind: "research",
      title: "Earlier unembedded note",
      preview: "Initial benchmark of Matryoshka truncation latency.",
      body: "Detailed latency measurements for 256d HNSW.",
      occurredAt: "2026-12-10T10:00:00.000Z",
    });
    const newer = await archive.indexArchiveItem({
      kind: "decision",
      title: "Use Daily Intelligence Compiler",
      preview: "Compile full days into journals and typed memory units.",
      body: "Avoids fragmented 10-turn chunks and global watermark blocking.",
      occurredAt: "2026-12-13T10:00:00.000Z",
    });

    const unembedded = await archive.listUnembeddedItems({ limit: 10 });
    assert.deepEqual(unembedded.map((i) => i.id), [newer.id, older.id]);

    const queryVec = makeBasisVector({ 7: 0.8, 320: 0.6 });
    const otherVec = makeBasisVector({ 12: 1.0 });

    const updatedNewer = await archive.updateItemEmbeddings(newer.id, { emb768: queryVec });
    assert.equal(updatedNewer.id, newer.id);
    await archive.updateItemEmbeddings(older.id, { emb768: otherVec });

    assert.equal((await archive.listUnembeddedItems({ limit: 10 })).length, 0);

    const hits = await archive.searchSemantic({
      probes: [{ query: "unrelated lexical probe", emb768: queryVec }],
      limit: 5,
    });
    assert.equal(hits[0].id, newer.id);
    assert.ok(hits[0].score768 > 0.99);
  } finally {
    await archive.close();
  }
});

test("ScopedMcpServer request_approval: auto-executes under Tier 2 Standing Mandate within cap and falls back to Tier 1 on cap exceeded or revoke", async () => {
  const store = openStore({ path: ":memory:" });
  try {
    const executedActions = [];
    const approvals = new ApprovalManager({
      store,
      onExecute: async (card) => {
        executedActions.push(card.title);
        return { ok: true, applied: card.title };
      },
    });
    const mcp = new ScopedMcpServer({ approvals });
    const { token } = mcp.issueScope({
      taskId: "task-t2",
      runId: "run-t2",
      agentId: "bot-deployer",
      allowedTools: ["request_approval"],
    });
    const scope = mcp.authenticateToken(token);

    const mandate = approvals.createMandate({
      title: "Auto-deploy staging previews",
      kind: "external_action",
      agentId: "bot-deployer",
      scopePrefix: "deploy:staging",
      maxRunsPerWindow: 2,
      windowMs: 3_600_000,
      maxSpendUsd: 5.0,
    });

    const callApproval = async (id, args) => {
      const res = await mcp.handleRpc({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "request_approval", arguments: args },
      }, scope);
      assert.equal(res.payload.result.isError, false);
      return JSON.parse(res.payload.result.content[0].text);
    };

    // 1) Within run & spend cap -> auto-approved & executed under Tier 2 mandate
    const r1 = await callApproval(1, {
      title: "Deploy PR #101",
      summary: "Push staging preview build",
      scope: "deploy:staging/pr-101",
      spendUsd: 2.0,
    });
    assert.equal(r1.tier, "tier2_standing");
    assert.equal(r1.status, "approved");
    assert.equal(r1.executed, true);
    assert.equal(r1.mandateId, mandate.mandateId);
    assert.deepEqual(executedActions, ["Deploy PR #101"]);

    const audit1 = approvals.listMandateAudit(mandate.mandateId);
    assert.equal(audit1.length, 1);
    assert.equal(audit1[0].outcome, "executed");
    assert.equal(audit1[0].spendUsd, 2.0);

    // 2) Exceeds remaining spend cap ($2 + $4 > $5) -> falls back to Tier 1 pending without executing
    const r2 = await callApproval(2, {
      title: "Deploy heavy GPU preview",
      summary: "Exceeds remaining spend cap",
      scope: "deploy:staging/pr-102",
      spendUsd: 4.0,
    });
    assert.equal(r2.tier, "tier1_confirm");
    assert.equal(r2.status, "pending");
    assert.equal(r2.executed, false);
    assert.equal(r2.mandateId, null);
    assert.equal(executedActions.length, 1);

    // 3) Instant revoke -> subsequent within-cap request immediately falls back to Tier 1 pending
    approvals.revokeMandate(mandate.mandateId, { reason: "Pause staging deploys" });
    const r3 = await callApproval(3, {
      title: "Deploy PR #103",
      summary: "After mandate revocation",
      scope: "deploy:staging/pr-103",
      spendUsd: 1.0,
    });
    assert.equal(r3.tier, "tier1_confirm");
    assert.equal(r3.status, "pending");
    assert.equal(r3.executed, false);
    assert.equal(r3.mandateId, null);
    assert.equal(executedActions.length, 1);
    assert.equal(approvals.list({ status: "pending" }).length, 2);
  } finally {
    store.close();
  }
});
