import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { codedError, parse } from "./store.mjs";

export const APPROVAL_STATUSES = ["pending", "approved", "dismissed", "expired"];
export const APPROVAL_TIERS = ["tier1_confirm", "tier2_standing"];
export const APPROVAL_KINDS = ["file_patch", "node_file_patch", "external_action"];
export const MANDATE_STATUSES = ["active", "revoked", "expired"];
export const MANDATE_KINDS = ["file_patch", "node_file_patch", "external_action", "*"];
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_CHARS = 32_768;
const SPEND_EPSILON = 1e-9;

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

function mapMandate(row) {
  if (!row) return null;
  return {
    mandateId: row.mandate_id,
    title: row.title,
    description: row.description,
    kind: row.kind,
    agentId: row.agent_id ?? undefined,
    scopePrefix: row.scope_prefix ?? undefined,
    maxRunsPerWindow: row.max_runs_per_window,
    windowMs: row.window_ms,
    maxSpendUsd: row.max_spend_usd ?? undefined,
    spentUsd: row.spent_usd,
    status: row.status,
    expiresAt: row.expires_at ?? undefined,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? undefined,
  };
}

function mapMandateAudit(row) {
  if (!row) return null;
  return {
    auditId: row.audit_id,
    mandateId: row.mandate_id,
    approvalId: row.approval_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    kind: row.kind,
    targetPath: row.target_path ?? undefined,
    spendUsd: row.spend_usd,
    outcome: row.outcome,
    detail: parse(row.detail_json, {}),
    at: row.at,
  };
}

function normalizeSpendUsd(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  const val = Number(raw);
  if (!Number.isFinite(val) || val < 0) {
    throw codedError("INVALID_APPROVAL", "spendUsd must be a non-negative finite number", { statusCode: 400 });
  }
  return val;
}

function normalizePathPrefix(prefix) {
  const clean = String(prefix).replace(/\\/g, "/").replace(/\/+$/, "");
  return clean || "/";
}

function matchesMandateScope(mandateRow, { kind, targetPath = null, scope = null }) {
  const prefix = mandateRow.scope_prefix;
  if (!prefix) return true;

  if (kind === "file_patch" || kind === "node_file_patch") {
    const candidate = targetPath ?? scope ?? null;
    if (typeof candidate !== "string" || !candidate.trim()) return false;
    if (candidate.includes("\0") || candidate.split(/[\\/]/).some((seg) => seg === "..")) return false;

    if (kind === "file_patch" && isAbsolute(prefix)) {
      let resolvedPrefix;
      try {
        resolvedPrefix = realpathSync(resolve(prefix));
      } catch {
        resolvedPrefix = resolve(prefix);
      }
      const resolvedCandidate = resolve(candidate);
      return isInside(resolvedPrefix, resolvedCandidate);
    }

    const normPrefix = normalizePathPrefix(prefix);
    const normCandidate = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normPrefix === "/") return normCandidate.startsWith("/");
    return normCandidate === normPrefix || normCandidate.startsWith(`${normPrefix}/`);
  }

  const candidate = scope ?? targetPath ?? null;
  if (typeof candidate !== "string" || !candidate.trim()) return false;
  return candidate === prefix || candidate.startsWith(prefix);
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

  expireStaleMandates() {
    const now = this.nowIso();
    return this.store.tx(() => {
      const stale = this.store.db
        .prepare("SELECT mandate_id FROM standing_mandates WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?")
        .all(now);
      if (!stale.length) return 0;
      const update = this.store.db.prepare(
        "UPDATE standing_mandates SET status = 'expired' WHERE mandate_id = ? AND status = 'active'"
      );
      for (const row of stale) {
        update.run(row.mandate_id);
        this.store.event({ type: "mandate", data: { mandateId: row.mandate_id, status: "expired" } });
      }
      return stale.length;
    });
  }

  expireStale() {
    this.expireStaleMandates();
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

  createMandate({
    mandateId = randomUUID(),
    title,
    description = "",
    kind = "external_action",
    agentId = null,
    scopePrefix = null,
    maxRunsPerWindow = 10,
    windowMs = 3_600_000,
    maxSpendUsd = null,
    expiresAt = null,
  } = {}) {
    if (!MANDATE_KINDS.includes(kind)) {
      throw codedError("INVALID_MANDATE", `kind must be one of ${MANDATE_KINDS.join(", ")}`, { statusCode: 400 });
    }
    const cleanTitle = String(title ?? "").trim();
    if (!cleanTitle || cleanTitle.length > 240) {
      throw codedError("INVALID_MANDATE", "title must be 1-240 characters", { statusCode: 400 });
    }
    const cleanDesc = String(description ?? "").trim().slice(0, 2000);
    const cleanAgentId = agentId !== null && agentId !== undefined && String(agentId).trim() ? String(agentId).trim() : null;
    let cleanScope = scopePrefix !== null && scopePrefix !== undefined && String(scopePrefix).trim() ? String(scopePrefix).trim() : null;
    if (cleanScope) {
      if (cleanScope.includes("\0") || cleanScope.split(/[\\/]/).some((seg) => seg === "..")) {
        throw codedError("INVALID_MANDATE", "scopePrefix must not contain null bytes or traversal segments", { statusCode: 400 });
      }
    }
    const maxRuns = Number(maxRunsPerWindow);
    if (!Number.isInteger(maxRuns) || maxRuns < 1) {
      throw codedError("INVALID_MANDATE", "maxRunsPerWindow must be an integer >= 1", { statusCode: 400 });
    }
    const winMs = Number(windowMs);
    if (!Number.isInteger(winMs) || winMs < 1_000) {
      throw codedError("INVALID_MANDATE", "windowMs must be an integer >= 1000", { statusCode: 400 });
    }
    let cleanMaxSpend = null;
    if (maxSpendUsd !== null && maxSpendUsd !== undefined && maxSpendUsd !== "") {
      const val = Number(maxSpendUsd);
      if (!Number.isFinite(val) || val < 0) {
        throw codedError("INVALID_MANDATE", "maxSpendUsd must be a non-negative finite number", { statusCode: 400 });
      }
      cleanMaxSpend = val;
    }
    let cleanExpires = null;
    if (expiresAt !== null && expiresAt !== undefined && String(expiresAt).trim()) {
      const parsed = Date.parse(String(expiresAt));
      if (Number.isNaN(parsed)) {
        throw codedError("INVALID_MANDATE", "expiresAt must be a valid ISO timestamp", { statusCode: 400 });
      }
      cleanExpires = new Date(parsed).toISOString();
    }

    const createdAt = this.nowIso();
    return this.store.tx(() => {
      this.store.db.prepare(`
        INSERT INTO standing_mandates (
          mandate_id, title, description, kind, agent_id, scope_prefix,
          max_runs_per_window, window_ms, max_spend_usd, spent_usd, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)
      `).run(
        mandateId,
        cleanTitle,
        cleanDesc,
        kind,
        cleanAgentId,
        cleanScope,
        maxRuns,
        winMs,
        cleanMaxSpend,
        cleanExpires,
        createdAt
      );
      this.store.event({
        type: "mandate",
        data: { mandateId, status: "active", kind, title: cleanTitle, agentId: cleanAgentId, scopePrefix: cleanScope },
      });
      return mapMandate(this.store.db.prepare("SELECT * FROM standing_mandates WHERE mandate_id = ?").get(mandateId));
    });
  }

  getMandate(mandateId) {
    this.expireStaleMandates();
    const row = this.store.db.prepare("SELECT * FROM standing_mandates WHERE mandate_id = ?").get(mandateId);
    return mapMandate(row);
  }

  listMandates({ status = null, limit = 100 } = {}) {
    this.expireStaleMandates();
    if (status !== null && !MANDATE_STATUSES.includes(status)) {
      throw codedError("INVALID_MANDATE", `status must be one of ${MANDATE_STATUSES.join(", ")}`, { statusCode: 400 });
    }
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    const rows = status
      ? this.store.db.prepare("SELECT * FROM standing_mandates WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(status, capped)
      : this.store.db.prepare("SELECT * FROM standing_mandates ORDER BY created_at DESC, rowid DESC LIMIT ?").all(capped);
    return rows.map(mapMandate);
  }

  revokeMandate(mandateId, { reason = null } = {}) {
    const now = this.nowIso();
    return this.store.tx(() => {
      const row = this.store.db.prepare("SELECT * FROM standing_mandates WHERE mandate_id = ?").get(mandateId);
      if (!row) {
        throw codedError("MANDATE_NOT_FOUND", `Standing mandate ${mandateId} not found`, { statusCode: 404 });
      }
      if (row.status !== "revoked") {
        this.store.db.prepare(
          "UPDATE standing_mandates SET status = 'revoked', revoked_at = ? WHERE mandate_id = ?"
        ).run(now, mandateId);
        this.store.db.prepare(`
          INSERT INTO mandate_audit_log (
            audit_id, mandate_id, approval_id, agent_id, kind, target_path, spend_usd, outcome, detail_json, at
          ) VALUES (?, ?, NULL, ?, ?, NULL, 0, 'revoked', ?, ?)
        `).run(
          randomUUID(),
          mandateId,
          row.agent_id ?? null,
          row.kind,
          JSON.stringify(reason ? { reason: String(reason).slice(0, 500) } : {}),
          now
        );
        this.store.event({
          type: "mandate",
          data: { mandateId, status: "revoked", revokedAt: now },
        });
      }
      return mapMandate(this.store.db.prepare("SELECT * FROM standing_mandates WHERE mandate_id = ?").get(mandateId));
    });
  }

  listMandateAudit(mandateId = null, { limit = 100 } = {}) {
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    const rows = mandateId
      ? this.store.db.prepare("SELECT * FROM mandate_audit_log WHERE mandate_id = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(mandateId, capped)
      : this.store.db.prepare("SELECT * FROM mandate_audit_log ORDER BY at DESC, rowid DESC LIMIT ?").all(capped);
    return rows.map(mapMandateAudit);
  }

  _findMatchingMandateRowInTx({ kind, agentId = null, targetPath = null, scope = null, spendUsd = 0 }) {
    const nowMs = this.clock();
    const nowIso = new Date(nowMs).toISOString();
    const spend = normalizeSpendUsd(spendUsd);

    const rows = this.store.db.prepare(`
      SELECT * FROM standing_mandates
      WHERE status = 'active'
        AND (expires_at IS NULL OR expires_at > ?)
        AND (kind = ? OR kind = '*')
        AND (agent_id IS NULL OR agent_id = ?)
      ORDER BY
        CASE WHEN kind = ? THEN 0 ELSE 1 END ASC,
        CASE WHEN agent_id IS NOT NULL THEN 0 ELSE 1 END ASC,
        LENGTH(COALESCE(scope_prefix, '')) DESC,
        created_at ASC,
        rowid ASC
    `).all(nowIso, kind, agentId ?? null, kind);

    for (const row of rows) {
      if (!matchesMandateScope(row, { kind, targetPath, scope })) continue;
      if (row.max_spend_usd !== null && row.max_spend_usd !== undefined) {
        if (row.spent_usd + spend > row.max_spend_usd + SPEND_EPSILON) continue;
      }
      const cutoffIso = new Date(nowMs - row.window_ms).toISOString();
      const used = this.store.db.prepare(`
        SELECT COUNT(*) AS cnt FROM mandate_audit_log
        WHERE mandate_id = ?
          AND outcome IN ('approved', 'executed', 'execution_failed')
          AND at > ?
      `).get(row.mandate_id, cutoffIso)?.cnt ?? 0;
      if (used >= row.max_runs_per_window) continue;
      return row;
    }
    return null;
  }

  findMatchingMandate({ kind, agentId = null, targetPath = null, scope = null, spendUsd = 0 } = {}) {
    if (!APPROVAL_KINDS.includes(kind)) {
      throw codedError("INVALID_APPROVAL", `kind must be one of ${APPROVAL_KINDS.join(", ")}`, { statusCode: 400 });
    }
    this.expireStaleMandates();
    const row = this._findMatchingMandateRowInTx({ kind, agentId, targetPath, scope, spendUsd });
    return mapMandate(row);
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
    autoApproveTier2 = false,
    scope = null,
    spendUsd = null,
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
    const actionScope = scope ?? data.scope ?? null;
    const actionSpendUsd = normalizeSpendUsd(spendUsd ?? data.spendUsd ?? 0);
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
      let matchedMandate = null;
      if (autoApproveTier2) {
        // Expire stale mandates atomically inside the same transaction before matching.
        const stale = this.store.db
          .prepare("SELECT mandate_id FROM standing_mandates WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?")
          .all(createdAt);
        for (const row of stale) {
          this.store.db.prepare("UPDATE standing_mandates SET status = 'expired' WHERE mandate_id = ? AND status = 'active'").run(row.mandate_id);
          this.store.event({ type: "mandate", data: { mandateId: row.mandate_id, status: "expired" } });
        }
        matchedMandate = this._findMatchingMandateRowInTx({
          kind,
          agentId,
          targetPath: resolvedTarget,
          scope: actionScope,
          spendUsd: actionSpendUsd,
        });
      }

      const finalTier = matchedMandate ? "tier2_standing" : (autoApproveTier2 ? "tier1_confirm" : tier);
      const finalStatus = matchedMandate ? "approved" : "pending";
      const resolvedAt = matchedMandate ? createdAt : null;
      const decisionNote = matchedMandate
        ? `Auto-approved by standing mandate ${matchedMandate.mandate_id}: ${matchedMandate.title}`
        : null;

      this.store.db.prepare(`
        INSERT INTO approvals (
          approval_id, run_id, agent_id, tier, kind, status, title, summary,
          target_path, preview_diff, payload_json, executed_count, decision_note, expires_at, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      `).run(
        approvalId,
        runId,
        agentId,
        finalTier,
        kind,
        finalStatus,
        cleanTitle,
        cleanSummary,
        resolvedTarget,
        diff,
        JSON.stringify(data),
        decisionNote,
        expiresAt ? new Date(expiresAt).toISOString() : null,
        createdAt,
        resolvedAt
      );

      if (matchedMandate) {
        if (actionSpendUsd > 0) {
          this.store.db.prepare(
            "UPDATE standing_mandates SET spent_usd = spent_usd + ? WHERE mandate_id = ? AND status = 'active'"
          ).run(actionSpendUsd, matchedMandate.mandate_id);
        }
        const auditId = randomUUID();
        this.store.db.prepare(`
          INSERT INTO mandate_audit_log (
            audit_id, mandate_id, approval_id, agent_id, kind, target_path, spend_usd, outcome, detail_json, at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)
        `).run(
          auditId,
          matchedMandate.mandate_id,
          approvalId,
          agentId,
          kind,
          resolvedTarget,
          actionSpendUsd,
          JSON.stringify({ title: cleanTitle, ...(actionScope ? { scope: actionScope } : {}) }),
          createdAt
        );
        this.store.event({
          type: "mandate",
          data: {
            mandateId: matchedMandate.mandate_id,
            action: "matched",
            approvalId,
            auditId,
            spendUsd: actionSpendUsd,
          },
        });
      }

      this.store.event({
        type: "approval",
        data: {
          approvalId,
          status: finalStatus,
          tier: finalTier,
          kind,
          title: cleanTitle,
          ...(matchedMandate ? { mandateId: matchedMandate.mandate_id } : {}),
        },
      });
      const mapped = mapApproval(this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
      return matchedMandate ? { ...mapped, mandateId: matchedMandate.mandate_id } : mapped;
    });
  }

  /**
   * Proposes an action with Tier 2 Standing Mandate evaluation.
   * If a matching active mandate exists within rate & spend caps, executes immediately at-most-once.
   * Otherwise safely falls back to a pending Tier 1 confirmation card without executing.
   */
  async proposeAndMaybeExecute(opts) {
    const proposed = this.propose({ ...opts, autoApproveTier2: true });
    if (proposed.status !== "approved" || !proposed.mandateId) {
      return {
        approval: proposed,
        executed: false,
        replayed: false,
        autoApproved: false,
        mandateId: null,
      };
    }

    const mandateId = proposed.mandateId;
    const execResult = await this.execute(proposed.approvalId);
    const outcome = execResult.executionResult?.ok === false ? "execution_failed" : "executed";
    this.store.tx(() => {
      this.store.db.prepare(
        "UPDATE mandate_audit_log SET outcome = ? WHERE mandate_id = ? AND approval_id = ? AND outcome = 'approved'"
      ).run(outcome, mandateId, proposed.approvalId);
    });
    return {
      ...execResult,
      autoApproved: true,
      mandateId,
    };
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
      return { approval: claim.approval, executed: true, executionState: "verified", replayed: false, executionResult: claim.executionResult };
    }

    let result;
    if (!this.onExecute) {
      result = {
        ok: false,
        state: "unsupported",
        code: "UNSUPPORTED_EXECUTOR",
        error: `No executor is configured for approval kind "${claim.approval.kind}"`,
      };
    } else {
      try {
        const raw = await this.onExecute(claim.approval, claim.payload);
        result = raw && typeof raw === "object" ? raw : { ok: false, state: "unknown", error: "Executor returned no result" };
      } catch (error) {
        result = {
          ok: false,
          state: error?.code === "UNSUPPORTED_EXECUTOR" ? "unsupported" : "failed",
          code: error?.code ?? "EXECUTION_FAILED",
          error: error?.message ?? String(error),
        };
      }
    }

    const ok = result.ok !== false
      && result.state !== "unsupported"
      && result.state !== "failed"
      && result.state !== "queued_offline";
    const executionState = result.state || (ok ? "verified" : "failed");
    const persisted = { ...result, ok, state: executionState };

    const approval = this.store.tx(() => {
      this.store.db.prepare("UPDATE approvals SET execution_result_json = ? WHERE approval_id = ?")
        .run(JSON.stringify(persisted), approvalId);
      this.store.event({
        type: "approval",
        data: { approvalId, status: "approved", executed: ok, executionState },
      });
      return mapApproval(this.store.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
    });
    return { approval, executed: ok, executionState, replayed: false, executionResult: persisted };
  }
}
