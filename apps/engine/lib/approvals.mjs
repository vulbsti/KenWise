import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { codedError, parse } from "./store.mjs";

export const APPROVAL_STATUSES = ["pending", "approved", "dismissed", "expired"];
export const APPROVAL_TIERS = ["tier1_confirm", "tier2_standing"];
export const APPROVAL_KINDS = ["file_patch", "node_file_patch", "external_action"];
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_CHARS = 32_768;

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function normalizeRoots(allowedRoots) {
  const raw = typeof allowedRoots === "function" ? allowedRoots() : allowedRoots;
  const list = Array.isArray(raw) ? raw : [];
  const roots = [];
  for (const entry of list) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    try {
      const real = realpathSync(resolve(entry));
      if (lstatSync(real).isDirectory()) roots.push(real);
    } catch {
      // Ignore non-existent roots.
    }
  }
  return [...new Set(roots)];
}

/** Rejects traversal, null bytes, symlink segments, and paths outside allowedRoots. */
export function validatePatchPath(targetPath, allowedRoots) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw codedError("INVALID_PATH", "targetPath must be a non-empty string", { statusCode: 400 });
  }
  if (targetPath.includes("\0")) {
    throw codedError("PATH_ESCAPE", "targetPath contains a null byte", { statusCode: 400 });
  }
  if (targetPath.split(/[\\/]/).some((segment) => segment === "..")) {
    throw codedError("PATH_ESCAPE", "targetPath traversal is denied", { statusCode: 400 });
  }

  const roots = normalizeRoots(allowedRoots);
  if (!roots.length) {
    throw codedError("PATH_ESCAPE", "No writable root is configured for file_patch approvals", { statusCode: 403 });
  }

  let candidate;
  if (isAbsolute(targetPath)) {
    candidate = resolve(targetPath);
  } else if (roots.length === 1) {
    candidate = resolve(roots[0], targetPath);
  } else {
    throw codedError("INVALID_PATH", "targetPath must be absolute when multiple roots exist", { statusCode: 400 });
  }

  const root = roots.find((dir) => isInside(dir, candidate) && candidate !== dir);
  if (!root) {
    throw codedError("PATH_ESCAPE", `targetPath escapes allowed roots: ${targetPath}`, { statusCode: 400 });
  }

  const rel = relative(root, candidate);
  const parts = rel.split(sep).filter(Boolean);
  let current = root;
  let lastExisting = root;

  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error?.code === "ENOENT") break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw codedError("PATH_ESCAPE", "Symlinks are not permitted in patch target paths", { statusCode: 400 });
    }
    const isFinal = i === parts.length - 1;
    if (!isFinal && !stat.isDirectory()) {
      throw codedError("INVALID_PATH", "Patch target parent is not a directory", { statusCode: 400 });
    }
    if (isFinal && !stat.isFile()) {
      throw codedError("NOT_A_FILE", "Patch target must be a regular file", { statusCode: 400 });
    }
    lastExisting = current;
  }

  const realAncestor = realpathSync(lastExisting);
  if (!isInside(root, realAncestor)) {
    throw codedError("PATH_ESCAPE", "Resolved ancestor escapes allowed root", { statusCode: 400 });
  }

  return { root, target: candidate };
}

export function buildPreviewDiff(beforeText, afterText, label = "file") {
  const before = beforeText === null ? [] : String(beforeText).split("\n");
  const after = String(afterText ?? "").split("\n");
  const lines = [`--- a/${label}`, `+++ b/${label}`];
  const max = Math.max(before.length, after.length);
  for (let i = 0; i < max; i++) {
    const a = i < before.length ? before[i] : undefined;
    const b = i < after.length ? after[i] : undefined;
    if (a === b) {
      lines.push(` ${a}`);
    } else {
      if (a !== undefined) lines.push(`-${a}`);
      if (b !== undefined) lines.push(`+${b}`);
    }
  }
  const diff = lines.join("\n");
  return diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... (truncated)` : diff;
}

function applyFilePatchAtomic(targetPath, content, allowedRoots) {
  if (typeof content !== "string") {
    throw codedError("INVALID_PAYLOAD", "file_patch payload.content must be a string", { statusCode: 400 });
  }
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_PATCH_BYTES) {
    throw codedError("PAYLOAD_TOO_LARGE", `file_patch exceeds ${MAX_PATCH_BYTES} byte limit`, { statusCode: 413 });
  }

  const { root, target } = validatePatchPath(targetPath, allowedRoots);
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });

  // Re-validate parent and target after mkdir to guard against TOCTOU symlink swaps.
  const realParent = realpathSync(parent);
  if (!isInside(root, realParent)) {
    throw codedError("PATH_ESCAPE", "Parent directory escapes allowed root", { statusCode: 400 });
  }
  let mode = 0o600;
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink()) throw codedError("PATH_ESCAPE", "Symlink writes are denied", { statusCode: 400 });
    if (!existing.isFile()) throw codedError("NOT_A_FILE", "Patch target is not a regular file", { statusCode: 400 });
    mode = existing.mode & 0o777;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const tmpPath = join(realParent, `.kenwise-patch-${randomUUID()}.tmp`);
  let fd = null;
  try {
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, target);
  } catch (error) {
    if (fd !== null) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }

  return {
    targetPath: target,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function mapApproval(row) {
  if (!row) return null;
  return {
    approvalId: row.approval_id,
    runId: row.run_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    tier: row.tier,
    kind: row.kind,
    status: row.status,
    title: row.title,
    summary: row.summary,
    targetPath: row.target_path ?? undefined,
    previewDiff: row.preview_diff ?? undefined,
    executedCount: row.executed_count,
    executionResult: parse(row.execution_result_json, undefined) ?? undefined,
    decisionNote: row.decision_note ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

export class ApprovalManager {
  constructor({ store, allowedRoots = [], onExecute = null, clock = () => Date.now() }) {
    this.store = store;
    this.allowedRoots = allowedRoots;
    this.onExecute = onExecute;
    this.clock = clock;
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  expireStale() {
    const now = this.nowIso();
    return this.store.tx(() => {
      const stale = this.store.db
        .prepare("SELECT approval_id FROM approvals WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?")
        .all(now);
      if (!stale.length) return 0;
      const update = this.store.db.prepare(
        "UPDATE approvals SET status = 'expired', resolved_at = ? WHERE approval_id = ? AND status = 'pending'"
      );
      for (const row of stale) {
        update.run(now, row.approval_id);
        this.store.event({ type: "approval", data: { approvalId: row.approval_id, status: "expired" } });
      }
      return stale.length;
    });
  }

  propose({
    approvalId = randomUUID(),
    runId = null,
    agentId = null,
    tier = "tier1_confirm",
    kind = "external_action",
    title,
    summary,
    targetPath = null,
    previewDiff = null,
    payload = {},
    expiresAt = null,
  }) {
    if (!APPROVAL_TIERS.includes(tier)) {
      throw codedError("INVALID_APPROVAL", `tier must be one of ${APPROVAL_TIERS.join(", ")}`, { statusCode: 400 });
    }
    if (!APPROVAL_KINDS.includes(kind)) {
      throw codedError("INVALID_APPROVAL", `kind must be one of ${APPROVAL_KINDS.join(", ")}`, { statusCode: 400 });
    }
    const cleanTitle = String(title ?? "").trim();
    const cleanSummary = String(summary ?? "").trim();
    if (!cleanTitle || cleanTitle.length > 240) {
      throw codedError("INVALID_APPROVAL", "title must be 1-240 characters", { statusCode: 400 });
    }
    if (!cleanSummary || cleanSummary.length > 4000) {
      throw codedError("INVALID_APPROVAL", "summary must be 1-4000 characters", { statusCode: 400 });
    }
    if (expiresAt !== null && Number.isNaN(Date.parse(String(expiresAt)))) {
      throw codedError("INVALID_APPROVAL", "expiresAt must be a valid ISO timestamp", { statusCode: 400 });
    }

    const data = payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload } : {};
    let resolvedTarget = targetPath ?? data.targetPath ?? null;
    let diff = previewDiff !== null && previewDiff !== undefined ? String(previewDiff) : null;

    if (kind === "file_patch") {
      if (typeof data.content !== "string" && typeof data.newContent === "string") {
        data.content = data.newContent;
      }
      if (typeof data.content !== "string") {
        throw codedError("INVALID_APPROVAL", "file_patch requires payload.content string", { statusCode: 400 });
      }
      const checked = validatePatchPath(resolvedTarget, this.allowedRoots);
      resolvedTarget = checked.target;
      data.targetPath = resolvedTarget;
      if (diff === null) {
        let before = null;
        try {
          before = readFileSync(resolvedTarget, "utf8");
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
        diff = buildPreviewDiff(before, data.content, basename(resolvedTarget));
      }
    } else if (kind === "node_file_patch") {
      if (typeof data.content !== "string" && typeof data.newContent === "string") {
        data.content = data.newContent;
      }
      if (typeof data.content !== "string") {
        throw codedError("INVALID_APPROVAL", "node_file_patch requires payload.content string", { statusCode: 400 });
      }
      if (!data.nodeId || typeof data.nodeId !== "string") {
        throw codedError("INVALID_APPROVAL", "node_file_patch requires payload.nodeId", { statusCode: 400 });
      }
      if (!resolvedTarget || typeof resolvedTarget !== "string" || resolvedTarget.includes("\0") || resolvedTarget.split(/[\\/]/).some((seg) => seg === "..")) {
        throw codedError("PATH_ESCAPE", "node_file_patch targetPath is invalid", { statusCode: 400 });
      }
      data.targetPath = resolvedTarget;
    }

    const createdAt = this.nowIso();
    return this.store.tx(() => {
      this.store.db.prepare(`
        INSERT INTO approvals (
          approval_id, run_id, agent_id, tier, kind, status, title, summary,
          target_path, preview_diff, payload_json, executed_count, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(
        approvalId,
        runId,
        agentId,
        tier,
        kind,
        cleanTitle,
        cleanSummary,
        resolvedTarget,
        diff,
        JSON.stringify(data),
        expiresAt ? new Date(expiresAt).toISOString() : null,
        createdAt
      );
      this.store.event({ type: "approval", data: { approvalId, status: "pending", kind, title: cleanTitle } });
      return mapApproval(this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
    });
  }

  get(approvalId) {
    this.expireStale();
    const row = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
    return mapApproval(row);
  }

  list({ status = null, limit = 100 } = {}) {
    this.expireStale();
    if (status !== null && !APPROVAL_STATUSES.includes(status)) {
      throw codedError("INVALID_APPROVAL", `status must be one of ${APPROVAL_STATUSES.join(", ")}`, { statusCode: 400 });
    }
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    const rows = status
      ? this.store.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(status, capped)
      : this.store.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC, rowid DESC LIMIT ?").all(capped);
    return rows.map(mapApproval);
  }

  /** Transitions a pending approval card to approved or dismissed; approved cards execute at most once. */
  async decide(approvalId, { decision, note = null } = {}) {
    if (decision !== "approve" && decision !== "dismiss") {
      throw codedError("INVALID_DECISION", "decision must be 'approve' or 'dismiss'", { statusCode: 400 });
    }
    this.expireStale();
    const now = this.nowIso();
    const cleanNote = note !== null && note !== undefined ? String(note).slice(0, 1000) : null;

    const transition = this.store.tx(() => {
      const row = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      if (!row) throw codedError("APPROVAL_NOT_FOUND", `Approval ${approvalId} not found`, { statusCode: 404 });

      if (decision === "dismiss") {
        if (row.status === "dismissed") return { done: true, replayed: true, approval: mapApproval(row) };
        if (row.status !== "pending") {
          throw codedError("APPROVAL_CONFLICT", `Approval ${approvalId} is already ${row.status}`, { statusCode: 409 });
        }
        this.store.db.prepare(
          "UPDATE approvals SET status = 'dismissed', resolved_at = ?, decision_note = ? WHERE approval_id = ? AND status = 'pending'"
        ).run(now, cleanNote, approvalId);
        this.store.event({ type: "approval", data: { approvalId, status: "dismissed" } });
        return {
          done: true,
          replayed: false,
          approval: mapApproval(this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId)),
        };
      }

      if (row.status === "approved") {
        return { done: false, replayed: row.executed_count >= 1, approval: mapApproval(row) };
      }
      if (row.status !== "pending") {
        throw codedError("APPROVAL_CONFLICT", `Approval ${approvalId} is ${row.status} and cannot be approved`, { statusCode: 409 });
      }
      this.store.db.prepare(
        "UPDATE approvals SET status = 'approved', resolved_at = ?, decision_note = ? WHERE approval_id = ? AND status = 'pending'"
      ).run(now, cleanNote, approvalId);
      this.store.event({ type: "approval", data: { approvalId, status: "approved" } });
      return { done: false, replayed: false };
    });

    if (transition.done) {
      return { approval: transition.approval, executed: false, replayed: transition.replayed };
    }
    return this.execute(approvalId);
  }

  /** Enforces TLA+ ApprovalSafety: never executes unless approved, and executes at most once. */
  async execute(approvalId) {
    this.expireStale();

    const claim = this.store.tx(() => {
      const row = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      if (!row) throw codedError("APPROVAL_NOT_FOUND", `Approval ${approvalId} not found`, { statusCode: 404 });
      if (row.status !== "approved") {
        throw codedError("APPROVAL_NOT_APPROVED", `Approval ${approvalId} is ${row.status}; explicit approval is required`, { statusCode: 409 });
      }
      if (row.executed_count >= 1) {
        return { claimed: false, approval: mapApproval(row), executionResult: parse(row.execution_result_json, undefined) };
      }

      const payload = parse(row.payload_json, {});
      if (row.kind === "file_patch") {
        // Run atomic patch inside the transaction so path/symlink rejections leave executed_count = 0.
        const result = applyFilePatchAtomic(row.target_path ?? payload.targetPath, payload.content, this.allowedRoots);
        const updated = this.store.db.prepare(
          "UPDATE approvals SET executed_count = 1, execution_result_json = ? WHERE approval_id = ? AND status = 'approved' AND executed_count = 0"
        ).run(JSON.stringify(result), approvalId);
        if (updated.changes !== 1) {
          const fresh = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
          return { claimed: false, approval: mapApproval(fresh), executionResult: parse(fresh.execution_result_json, undefined) };
        }
        this.store.event({ type: "approval", data: { approvalId, status: "approved", executed: true } });
        const fresh = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
        return { claimed: true, syncDone: true, approval: mapApproval(fresh), executionResult: result };
      }

      // Claim at-most-once execution slot before invoking async external handler.
      const updated = this.store.db.prepare(
        "UPDATE approvals SET executed_count = 1 WHERE approval_id = ? AND status = 'approved' AND executed_count = 0"
      ).run(approvalId);
      if (updated.changes !== 1) {
        const fresh = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
        return { claimed: false, approval: mapApproval(fresh), executionResult: parse(fresh.execution_result_json, undefined) };
      }
      const fresh = this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      return { claimed: true, syncDone: false, approval: mapApproval(fresh), payload };
    });

    if (!claim.claimed) {
      return { approval: claim.approval, executed: false, replayed: true, executionResult: claim.executionResult };
    }
    if (claim.syncDone) {
      return { approval: claim.approval, executed: true, replayed: false, executionResult: claim.executionResult };
    }

    let result;
    try {
      result = this.onExecute ? await this.onExecute(claim.approval, claim.payload) : { ok: true };
    } catch (error) {
      result = { ok: false, error: error?.message ?? String(error) };
    }
    const approval = this.store.tx(() => {
      this.store.db.prepare("UPDATE approvals SET execution_result_json = ? WHERE approval_id = ?")
        .run(JSON.stringify(result ?? { ok: true }), approvalId);
      this.store.event({ type: "approval", data: { approvalId, status: "approved", executed: true } });
      return mapApproval(this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
    });
    return { approval, executed: true, replayed: false, executionResult: result };
  }
}
