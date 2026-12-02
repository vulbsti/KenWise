import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../lib/store.mjs";
import { ApprovalManager } from "../lib/approvals.mjs";

test("ApprovalSafety: never executes without approval and executes at most once under concurrent approvals", async () => {
  const store = openStore();
  let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  let executions = 0;
  const approvals = new ApprovalManager({
    store,
    clock: () => nowMs,
    onExecute: async (card) => {
      executions += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { applied: card.approvalId };
    },
  });

  const pending = approvals.propose({
    title: "Send release email",
    summary: "Send v1 announcement to beta list",
    payload: { to: "beta@example.com" },
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.executedCount, 0);

  // Pending card cannot execute without explicit approval.
  await assert.rejects(() => approvals.execute(pending.approvalId), { code: "APPROVAL_NOT_APPROVED" });
  assert.equal(executions, 0);

  // Concurrent approve calls must execute the side effect at most once.
  const [first, second, third] = await Promise.all([
    approvals.decide(pending.approvalId, { decision: "approve" }),
    approvals.decide(pending.approvalId, { decision: "approve" }),
    approvals.decide(pending.approvalId, { decision: "approve" }),
  ]);
  assert.equal(executions, 1);
  assert.equal([first, second, third].filter((r) => r.executed).length, 1);
  assert.equal([first, second, third].filter((r) => r.replayed).length, 2);
  assert.equal(approvals.get(pending.approvalId).executedCount, 1);

  // Dismissed and expired cards never execute and cannot be approved later.
  const toDismiss = approvals.propose({ title: "Delete branch", summary: "Remove old branch" });
  const dismissed = await approvals.decide(toDismiss.approvalId, { decision: "dismiss", note: "Keep it" });
  assert.equal(dismissed.approval.status, "dismissed");
  assert.equal(dismissed.executed, false);
  await assert.rejects(() => approvals.decide(toDismiss.approvalId, { decision: "approve" }), { code: "APPROVAL_CONFLICT" });
  await assert.rejects(() => approvals.execute(toDismiss.approvalId), { code: "APPROVAL_NOT_APPROVED" });

  const toExpire = approvals.propose({
    title: "Temporary token",
    summary: "Short-lived action",
    expiresAt: new Date(nowMs + 1_000).toISOString(),
  });
  nowMs += 2_000;
  assert.equal(approvals.get(toExpire.approvalId).status, "expired");
  await assert.rejects(() => approvals.decide(toExpire.approvalId, { decision: "approve" }), { code: "APPROVAL_CONFLICT" });
  await assert.rejects(() => approvals.execute(toExpire.approvalId), { code: "APPROVAL_NOT_APPROVED" });
  assert.equal(executions, 1);

  // Database CHECK constraint enforces ApprovalSafety even against raw SQL mutations.
  assert.throws(() => {
    store.db.prepare("UPDATE approvals SET executed_count = 1 WHERE approval_id = ?").run(toDismiss.approvalId);
  });
  assert.throws(() => {
    store.db.prepare("UPDATE approvals SET executed_count = 2 WHERE approval_id = ?").run(pending.approvalId);
  });

  store.close();
});

test("Diff & Apply: previews diff, atomically patches on approval, and rejects path escapes and symlinks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kenwise-approvals-"));
  const allowedDir = join(dir, "allowed");
  const outsideFile = join(dir, "outside.txt");
  const targetFile = join(allowedDir, "notes.txt");
  const symlinkPath = join(allowedDir, "link.txt");
  const toctouFile = join(allowedDir, "swap.txt");

  try {
    const store = openStore();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(allowedDir, { recursive: true });
    writeFileSync(outsideFile, "secret\n", "utf8");
    writeFileSync(targetFile, "hello\nworld\n", "utf8");
    writeFileSync(toctouFile, "original\n", "utf8");
    symlinkSync(outsideFile, symlinkPath);

    const approvals = new ApprovalManager({ store, allowedRoots: [allowedDir] });

    // Reject path traversal, outside root, and symlink targets.
    assert.throws(() => approvals.propose({
      kind: "file_patch",
      title: "Escape",
      summary: "Traversal attempt",
      targetPath: join(allowedDir, "../outside.txt"),
      payload: { content: "pwned" },
    }), { code: "PATH_ESCAPE" });

    assert.throws(() => approvals.propose({
      kind: "file_patch",
      title: "Outside",
      summary: "Outside allowed root",
      targetPath: outsideFile,
      payload: { content: "pwned" },
    }), { code: "PATH_ESCAPE" });

    assert.throws(() => approvals.propose({
      kind: "file_patch",
      title: "Symlink",
      summary: "Symlink attempt",
      targetPath: symlinkPath,
      payload: { content: "pwned" },
    }), { code: "PATH_ESCAPE" });

    // Valid file_patch generates a diff preview and does not write before approval (supports content or newContent).
    const card = approvals.propose({
      kind: "file_patch",
      title: "Update notes",
      summary: "Replace world with KenWise",
      targetPath: targetFile,
      payload: { newContent: "hello\nKenWise\n" },
    });
    assert.match(card.previewDiff, /-world/);
    assert.match(card.previewDiff, /\+KenWise/);
    assert.equal(readFileSync(targetFile, "utf8"), "hello\nworld\n");

    // Approving applies atomically once; replaying does not overwrite later edits.
    const decided = await approvals.decide(card.approvalId, { decision: "approve" });
    assert.equal(decided.executed, true);
    assert.equal(decided.approval.executedCount, 1);
    assert.equal(readFileSync(targetFile, "utf8"), "hello\nKenWise\n");

    writeFileSync(targetFile, "manual edit\n", "utf8");
    const replay = await approvals.decide(card.approvalId, { decision: "approve" });
    assert.equal(replay.replayed, true);
    assert.equal(replay.executed, false);
    assert.equal(readFileSync(targetFile, "utf8"), "manual edit\n");

    // TOCTOU guard: swapping target to a symlink between propose and approve is rejected.
    const toctouCard = approvals.propose({
      kind: "file_patch",
      title: "Swap test",
      summary: "Guard against symlink swap",
      targetPath: toctouFile,
      payload: { content: "overwritten\n" },
    });
    unlinkSync(toctouFile);
    symlinkSync(outsideFile, toctouFile);
    await assert.rejects(() => approvals.decide(toctouCard.approvalId, { decision: "approve" }), { code: "PATH_ESCAPE" });
    assert.equal(readFileSync(outsideFile, "utf8"), "secret\n");
    assert.equal(approvals.get(toctouCard.approvalId).executedCount, 0);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
