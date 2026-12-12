import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../lib/store.mjs";
import { ActiveMemory } from "../lib/active-memory.mjs";
import { DeepArchive } from "../lib/deep-archive.mjs";
import { ProactiveScheduler, computeNextRunAt, parseScheduleExpression } from "../lib/scheduler.mjs";
import { ProjectStore } from "../lib/projects.mjs";
import { AttachmentStore } from "../lib/attachments.mjs";
import { NodeManager } from "../lib/node-manager.mjs";
import { AgentRegistry } from "../lib/agent-registry.mjs";

function makeTempDir(prefix = "kw-proactive-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("ProactiveScheduler: cron/interval/one-shot parsing, silence-by-default triage, and action-card resolve", async () => {
  const dir = makeTempDir();
  const store = openStore({ path: join(dir, "ev.sqlite") });
  const activeMemory = new ActiveMemory({ root: join(dir, "memory") });
  try {
    // 5-field cron calculation: next 08:00 UTC on weekday from Sunday 2026-06-14T07:00:00Z -> Monday 2026-06-15
    const nextCron = computeNextRunAt("0 8 * * 1-5", { from: new Date("2026-06-14T07:00:00.000Z") });
    assert.ok(nextCron);
    const parsedInterval = parseScheduleExpression("every 15m");
    assert.equal(parsedInterval.type, "interval");
    assert.equal(parsedInterval.intervalMs, 15 * 60_000);
    assert.throws(() => parseScheduleExpression("invalid cron"), /Schedule must be/);

    let executedPayload = null;
    const pushedCards = [];
    const nudges = [];
    let nowMs = Date.parse("2026-06-15T08:00:00.000Z");

    const scheduler = new ProactiveScheduler({
      store,
      activeMemory,
      clock: () => nowMs,
      onMorningBrief: async ({ manual }) => {
        if (!manual) return { triage: "ignore", summary: "Nothing new" };
        return {
          triage: "nudge",
          summary: "1 approval waiting",
          cardTitle: "Morning Brief",
          cardSummary: "1 approval waiting",
          nudgeText: "Morning brief: 1 approval waiting",
          cardPayload: { action: "send_prompt", prompt: "Summarize my pending approvals" },
        };
      },
      onNudge: (ev) => nudges.push(ev),
      onActionCard: (card) => pushedCards.push(card),
      onExecuteActionCard: async (card, payload) => {
        executedPayload = { cardId: card.cardId, payload };
        return { ok: true };
      },
    });

    // Silence by default on automatic tick when morning brief returns ignore
    const brief = scheduler.createSchedule({
      name: "Morning Brief",
      kind: "morning_brief",
      cron: "every 10m",
      prompt: "Check priorities",
    });
    nowMs += 11 * 60_000;
    const tickRes = await scheduler.tick();
    assert.equal(tickRes.length, 1);
    assert.equal(tickRes[0].run.triage, "ignore");
    assert.equal(tickRes[0].run.status, "ignored");
    assert.equal(pushedCards.length, 0);
    assert.equal(nudges.length, 0);

    // Manual run emits ActionCard + nudge, and accepting executes action once idempotently
    const manualRes = await scheduler.runNow(brief.scheduleId, { manual: true });
    assert.equal(manualRes.run.triage, "nudge");
    assert.ok(manualRes.actionCard);
    assert.equal(pushedCards.length, 1);
    assert.equal(nudges.length, 1);

    const accepted = await scheduler.resolveActionCard(manualRes.actionCard.cardId, { decision: "accept" });
    assert.equal(accepted.executed, true);
    assert.equal(accepted.card.status, "accepted");
    assert.equal(executedPayload.payload.action, "send_prompt");

    const replayed = await scheduler.resolveActionCard(manualRes.actionCard.cardId, { decision: "accept" });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.executed, false);

    // One-shot reminder auto-disables after running
    const reminder = scheduler.createSchedule({
      name: "Call dentist",
      kind: "reminder",
      runAt: new Date(nowMs - 1_000).toISOString(),
      prompt: "Confirm appointment",
    });
    assert.equal(reminder.oneShot, true);
    await scheduler.tick();
    const afterReminder = scheduler.getSchedule(reminder.scheduleId);
    assert.equal(afterReminder.enabled, false);
    assert.equal(afterReminder.nextRunAt, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ProjectStore: creates explicit projects and auto-seeds ActiveMemory projects/<slug>.md", () => {
  const dir = makeTempDir();
  const store = openStore({ path: join(dir, "ev.sqlite") });
  const activeMemory = new ActiveMemory({ root: join(dir, "memory") });
  try {
    const projects = new ProjectStore({ store, activeMemory });
    const created = projects.create({
      title: "KenWise V2 Launch",
      description: "Ship streaming desktop app and proactive engine",
      folderPath: "/tmp/kenwise",
      specialistId: "ops-lead",
    });
    assert.equal(created.slug, "kenwise-v2-launch");
    assert.equal(created.memoryPath, "projects/kenwise-v2-launch.md");
    assert.equal(created.conversationId, "project:kenwise-v2-launch");

    const mem = activeMemory.read(created.memoryPath);
    assert.match(mem.content, /KenWise V2 Launch/);
    assert.match(activeMemory.index(), /projects\/kenwise-v2-launch\.md/);

    assert.throws(() => projects.create({ title: "KenWise V2 Launch" }), /already exists/);
    const updated = projects.update(created.projectId, { description: "Updated scope" });
    assert.equal(updated.description, "Updated scope");
    const removed = projects.remove(created.slug);
    assert.equal(removed.deleted, true);
    assert.equal(projects.list().length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AttachmentStore: enforces 0o600 permissions, indexes into DeepArchive, and serves back cleanly", async () => {
  const dir = makeTempDir();
  const store = openStore({ path: join(dir, "ev.sqlite") });
  const deepArchive = await DeepArchive.open({ dataDir: ":memory:" });
  try {
    const attachments = new AttachmentStore({
      store,
      mediaRoot: join(dir, "media"),
      ensureArchive: async () => ({ deepArchive }),
      maxBytes: 1024,
    });

    // Reject oversize upload
    await assert.rejects(
      () => attachments.save({ filename: "big.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(2048) }),
      /exceeds limit/
    );

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const saved = await attachments.save({
      conversationId: "conv-1",
      filename: "diagram.png",
      mimeType: "image/png",
      dataBase64: pngHeader.toString("base64"),
      text: "Architecture diagram of KenWise two-plane memory",
      awaitArchive: true,
    });

    assert.equal(saved.kind, "image");
    assert.equal(saved.bytes, pngHeader.length);
    assert.ok(saved.archiveItemId);
    assert.equal(statSync(saved.mediaPath).mode & 0o777, 0o600);

    const { buffer } = attachments.readFile(saved.attachmentId);
    assert.deepEqual(buffer, pngHeader);

    const archived = await deepArchive.searchChronological({ kind: "image", query: "KenWise" });
    assert.equal(archived.items.length, 1);
    assert.equal(archived.items[0].id, saved.archiveItemId);

    const removed = await attachments.remove(saved.attachmentId);
    assert.equal(removed.deleted, true);
    assert.equal(attachments.get(saved.attachmentId), null);
  } finally {
    await deepArchive.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NodeManager.dispatchAndWait: auto-selects online node, completes reactively, and queues paused_offline when offline", async () => {
  const dir = makeTempDir();
  const store = openStore({ path: join(dir, "ev.sqlite") });
  try {
    const manager = new NodeManager({ store });
    const { node } = manager.pair({ nodeId: "laptop-1", name: "My Laptop", mode: "personal_sandbox" });

    // Offline node -> queues immediately as paused_offline (non-blocking)
    const offlineRes = await manager.dispatchAndWait({
      action: "read_file",
      payload: { path: "notes.md" },
      timeoutMs: 2_000,
    });
    assert.equal(offlineRes.offline, true);
    assert.equal(offlineRes.queued, true);
    assert.equal(offlineRes.status, "paused_offline");
    assert.equal(offlineRes.nodeId, node.nodeId);

    // Heartbeat brings node online and resumes paused_offline task
    const beat = manager.heartbeat(node.nodeId);
    assert.equal(beat.resumedTasks.length, 1);
    assert.equal(beat.resumedTasks[0].taskId, offlineRes.task.taskId);
    manager.completeTask(node.nodeId, offlineRes.task.taskId, { status: "completed", summary: "Done" });

    // Online node -> dispatchAndWait waits reactively for completion
    const waitPromise = manager.dispatchAndWait({
      action: "read_file",
      payload: { path: "README.md" },
      timeoutMs: 3_000,
    });
    setTimeout(() => {
      const running = manager.listTasks(node.nodeId, { status: "running" });
      assert.equal(running.length, 1);
      manager.completeTask(node.nodeId, running[0].taskId, {
        status: "completed",
        summary: "Read README.md",
        output: { content: "hello kenwise" },
      });
    }, 20);

    const onlineRes = await waitPromise;
    assert.equal(onlineRes.offline, false);
    assert.equal(onlineRes.status, "completed");
    assert.equal(onlineRes.result.output.content, "hello kenwise");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRegistry: exposes git history with diffs and 1-click revert by commitSha", () => {
  const dir = makeTempDir();
  const store = openStore({ path: join(dir, "ev.sqlite") });
  try {
    const registry = new AgentRegistry({ store, agentsRoot: join(dir, "agents") });
    registry.create({
      agentId: "finance-lead",
      name: "Finance Lead",
      description: "Tracks runway and burn",
      soul: "# Finance Lead\n\nInitial soul v1.",
    });

    const evo = registry.queueEvolution("finance-lead", {
      rationale: "Lead with causality and deltas",
      files: { "SOUL.md": "# Finance Lead\n\nLead with causality and decision-relevant deltas." },
    });
    assert.equal(evo.status, "applied");

    const hist = registry.history("finance-lead", { includeDiff: true });
    assert.ok(hist.length >= 2);
    assert.equal(hist[0].sha, evo.commitSha);
    assert.ok(hist[0].files.includes("SOUL.md"));
    assert.match(hist[0].diff, /causality and decision-relevant deltas/);

    const reverted = registry.revert("finance-lead", evo.commitSha);
    assert.equal(reverted.revertedCommitSha, evo.commitSha);
    assert.equal(reverted.agent.version, 3);
    const ctx = registry.readSpecialistContext("finance-lead");
    assert.match(ctx.soul, /Initial soul v1/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
