import { randomUUID } from "node:crypto";
import { codedError, parse } from "./store.mjs";

export const SCHEDULE_KINDS = ["morning_brief", "reminder", "routine", "consolidation"];
export const TRIAGE_DECISIONS = ["ignore", "note", "prep", "nudge"];
export const ACTION_CARD_STATUSES = ["pending", "accepted", "dismissed"];

const SAFE_CONV_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const CRON_ALIASES = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@morning": "0 8 * * *",
};

const INTERVAL_RE = /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;

function parseCronField(expr, min, max, { mapSevenToZero = false } = {}) {
  const allowed = new Set();
  const parts = String(expr ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw codedError("INVALID_SCHEDULE", `Empty cron field`, { statusCode: 400 });

  const normalizeVal = (n) => (mapSevenToZero && n === 7 ? 0 : n);

  for (const part of parts) {
    const [rangePart, stepPart] = part.split("/");
    if (part.split("/").length > 2) {
      throw codedError("INVALID_SCHEDULE", `Invalid cron segment "${part}"`, { statusCode: 400 });
    }
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) {
      throw codedError("INVALID_SCHEDULE", `Invalid cron step "${part}"`, { statusCode: 400 });
    }

    let start = min;
    let end = max;
    if (rangePart === "*") {
      // full range
    } else if (rangePart.includes("-")) {
      const [aStr, bStr] = rangePart.split("-");
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
        throw codedError("INVALID_SCHEDULE", `Cron range "${part}" out of bounds (${min}-${max})`, { statusCode: 400 });
      }
      start = a;
      end = b;
    } else {
      const single = Number(rangePart);
      if (!Number.isInteger(single) || single < min || single > max) {
        throw codedError("INVALID_SCHEDULE", `Cron value "${part}" out of bounds (${min}-${max})`, { statusCode: 400 });
      }
      if (stepPart === undefined) {
        allowed.add(normalizeVal(single));
        continue;
      }
      start = single;
      end = max;
    }

    for (let v = start; v <= end; v += step) {
      allowed.add(normalizeVal(v));
    }
  }
  return allowed;
}

export function parseScheduleExpression(rawCron, { runAt = null } = {}) {
  const trimmed = String(rawCron ?? "").trim();

  // Explicit one-shot via runAt or "once" / "at:<iso>"
  if (runAt || trimmed.toLowerCase() === "once" || trimmed.toLowerCase().startsWith("at:")) {
    const rawIso = runAt || (trimmed.toLowerCase().startsWith("at:") ? trimmed.slice(3).trim() : null);
    if (!rawIso) {
      throw codedError("INVALID_SCHEDULE", "One-shot schedule requires runAt ISO timestamp", { statusCode: 400 });
    }
    const ts = Date.parse(String(rawIso));
    if (!Number.isFinite(ts)) {
      throw codedError("INVALID_SCHEDULE", `Invalid one-shot timestamp: ${rawIso}`, { statusCode: 400 });
    }
    const iso = new Date(ts).toISOString();
    return { type: "once", normalized: `at:${iso}`, runAt: iso, oneShot: true };
  }

  if (!trimmed) {
    throw codedError("INVALID_SCHEDULE", "cron or runAt is required", { statusCode: 400 });
  }

  // Interval expression: "every 30m", "every 6h", "every 1d"
  const intervalMatch = INTERVAL_RE.exec(trimmed);
  if (intervalMatch) {
    const amount = Number(intervalMatch[1]);
    const unit = intervalMatch[2].toLowerCase()[0];
    if (!Number.isInteger(amount) || amount < 1) {
      throw codedError("INVALID_SCHEDULE", `Interval must be positive: ${trimmed}`, { statusCode: 400 });
    }
    const unitMs = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    const ms = amount * unitMs;
    if (ms < 5_000 || ms > 365 * 86_400_000) {
      throw codedError("INVALID_SCHEDULE", `Interval must be between 5s and 365d (got "${trimmed}")`, { statusCode: 400 });
    }
    return { type: "interval", normalized: `every ${amount}${unit}`, intervalMs: ms, oneShot: false };
  }

  // Standard 5-field cron (or @alias)
  const aliased = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = aliased.split(/\s+/);
  if (fields.length !== 5) {
    throw codedError(
      "INVALID_SCHEDULE",
      `Schedule must be a 5-field cron (min hr dom mon dow), @alias, "every <N><s|m|h|d>", or "at:<ISO>" (got "${trimmed}")`,
      { statusCode: 400 }
    );
  }

  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const daysOfMonth = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const daysOfWeek = parseCronField(fields[4], 0, 7, { mapSevenToZero: true });
  const domWildcard = fields[2] === "*";
  const dowWildcard = fields[4] === "*";

  return {
    type: "cron",
    normalized: aliased,
    oneShot: false,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard,
    dowWildcard,
  };
}

export function cronMatchesDate(parsed, date) {
  if (parsed.type !== "cron") return false;
  const min = date.getMinutes();
  const hr = date.getHours();
  const dom = date.getDate();
  const mon = date.getMonth() + 1;
  const dow = date.getDay();
  if (!parsed.minutes.has(min) || !parsed.hours.has(hr) || !parsed.months.has(mon)) return false;
  const domMatch = parsed.daysOfMonth.has(dom);
  const dowMatch = parsed.daysOfWeek.has(dow);
  if (!parsed.domWildcard && !parsed.dowWildcard) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

export function computeNextRunAt(rawCron, { runAt = null, from = new Date() } = {}) {
  const parsed = typeof rawCron === "object" && rawCron?.type ? rawCron : parseScheduleExpression(rawCron, { runAt });
  const base = from instanceof Date ? from : new Date(from);

  if (parsed.type === "once") {
    return parsed.runAt;
  }
  if (parsed.type === "interval") {
    return new Date(base.getTime() + parsed.intervalMs).toISOString();
  }

  // Advance to the next whole minute strictly after `base`.
  const probe = new Date(base.getTime());
  probe.setSeconds(0, 0);
  probe.setMinutes(probe.getMinutes() + 1);

  const maxMinutes = 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    const mon = probe.getMonth() + 1;
    if (!parsed.months.has(mon)) {
      probe.setMonth(probe.getMonth() + 1, 1);
      probe.setHours(0, 0, 0, 0);
      continue;
    }
    const dom = probe.getDate();
    const dow = probe.getDay();
    const dayOk = (!parsed.domWildcard && !parsed.dowWildcard)
      ? (parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow))
      : (parsed.daysOfMonth.has(dom) && parsed.daysOfWeek.has(dow));
    if (!dayOk) {
      probe.setDate(probe.getDate() + 1);
      probe.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(probe.getHours())) {
      probe.setHours(probe.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (parsed.minutes.has(probe.getMinutes())) {
      return probe.toISOString();
    }
    probe.setMinutes(probe.getMinutes() + 1);
  }
  return null;
}

function mapSchedule(row) {
  if (!row) return null;
  return {
    scheduleId: row.schedule_id,
    name: row.name,
    kind: row.kind,
    cron: row.cron,
    prompt: row.prompt,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    conversationId: row.conversation_id,
    enabled: row.enabled === 1,
    oneShot: row.one_shot === 1,
    ...(row.run_at ? { runAt: row.run_at } : {}),
    ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
    ...(row.next_run_at ? { nextRunAt: row.next_run_at } : {}),
    ...(row.last_outcome ? { lastOutcome: row.last_outcome } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRun(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    scheduleId: row.schedule_id,
    startedAt: row.started_at,
    ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    status: row.status,
    ...(row.triage ? { triage: row.triage } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.action_card_id ? { actionCardId: row.action_card_id } : {}),
    ...(row.work_id ? { workId: row.work_id } : {}),
  };
}

function mapActionCard(row) {
  if (!row) return null;
  return {
    cardId: row.card_id,
    conversationId: row.conversation_id,
    ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}),
    title: row.title,
    summary: row.summary,
    kind: row.kind,
    actionLabel: row.action_label,
    payloadJson: row.payload_json,
    payload: parse(row.payload_json, {}),
    status: row.status,
    ...(row.decision_note ? { decisionNote: row.decision_note } : {}),
    ...(row.execution_result_json ? { executionResult: parse(row.execution_result_json, undefined) } : {}),
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  };
}

export class ProactiveScheduler {
  constructor({
    store,
    activeMemory = null,
    onConsolidate = null,
    onRoutine = null,
    onMorningBrief = null,
    onNudge = null,
    onActionCard = null,
    onExecuteActionCard = null,
    clock = () => Date.now(),
  }) {
    this.store = store;
    this.db = store.db;
    this.activeMemory = activeMemory;
    this.onConsolidate = onConsolidate;
    this.onRoutine = onRoutine;
    this.onMorningBrief = onMorningBrief;
    this.onNudge = onNudge;
    this.onActionCard = onActionCard;
    this.onExecuteActionCard = onExecuteActionCard;
    this.clock = clock;
    this.timer = null;
    this.inFlight = new Set();
    this.ticking = false;
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  start({ pollIntervalMs = 15_000 } = {}) {
    if (this.timer) return this;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, Math.max(500, Number(pollIntervalMs) || 15_000));
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  listSchedules({ enabled = null, kind = null, projectId = null } = {}) {
    const where = [];
    const args = [];
    if (enabled !== null && enabled !== undefined) {
      where.push("enabled = ?");
      args.push(enabled ? 1 : 0);
    }
    if (kind) {
      where.push("kind = ?");
      args.push(String(kind));
    }
    if (projectId) {
      where.push("project_id = ?");
      args.push(String(projectId));
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM schedules ${clause} ORDER BY created_at DESC, rowid DESC`)
      .all(...args)
      .map(mapSchedule);
  }

  getSchedule(scheduleId) {
    return mapSchedule(this.db.prepare("SELECT * FROM schedules WHERE schedule_id = ?").get(String(scheduleId ?? "")));
  }

  createSchedule({
    scheduleId = randomUUID(),
    name,
    kind = "routine",
    cron = null,
    runAt = null,
    prompt = "",
    agentId = null,
    projectId = null,
    conversationId = "default",
    enabled = true,
  } = {}) {
    const cleanName = String(name ?? "").trim().slice(0, 140);
    if (!cleanName) throw codedError("INVALID_SCHEDULE", "name is required", { statusCode: 400 });
    if (!SCHEDULE_KINDS.includes(kind)) {
      throw codedError("INVALID_SCHEDULE", `kind must be one of ${SCHEDULE_KINDS.join(", ")}`, { statusCode: 400 });
    }
    const cleanConv = String(conversationId || "default").trim();
    if (!SAFE_CONV_RE.test(cleanConv)) {
      throw codedError("INVALID_SCHEDULE", "conversationId contains unsafe characters", { statusCode: 400 });
    }
    const parsed = parseScheduleExpression(cron ?? (runAt ? "once" : ""), { runAt });
    const nowDate = new Date(this.clock());
    const now = nowDate.toISOString();
    const isEnabled = enabled !== false;
    const nextRunAt = isEnabled ? computeNextRunAt(parsed, { from: nowDate }) : null;
    const cleanPrompt = String(prompt ?? "").trim().slice(0, 4000);
    const cleanAgent = agentId ? String(agentId).trim().toLowerCase().slice(0, 64) : null;
    const cleanProject = projectId ? String(projectId).trim().slice(0, 128) : null;

    return this.store.tx(() => {
      this.db.prepare(`
        INSERT INTO schedules (
          schedule_id, name, kind, cron, prompt, agent_id, project_id, conversation_id,
          enabled, one_shot, run_at, next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        scheduleId,
        cleanName,
        kind,
        parsed.normalized,
        cleanPrompt,
        cleanAgent,
        cleanProject,
        cleanConv,
        isEnabled ? 1 : 0,
        parsed.oneShot ? 1 : 0,
        parsed.runAt ?? null,
        nextRunAt,
        now,
        now
      );
      this.store.event({ type: "schedule", conversationId: cleanConv, data: { scheduleId, action: "created", kind } });
      return mapSchedule(this.db.prepare("SELECT * FROM schedules WHERE schedule_id = ?").get(scheduleId));
    });
  }

  updateSchedule(scheduleId, patch = {}) {
    const existing = this.getSchedule(scheduleId);
    if (!existing) throw codedError("SCHEDULE_NOT_FOUND", `Schedule ${scheduleId} not found`, { statusCode: 404 });

    const name = patch.name !== undefined ? String(patch.name ?? "").trim().slice(0, 140) : existing.name;
    if (!name) throw codedError("INVALID_SCHEDULE", "name cannot be empty", { statusCode: 400 });
    const kind = patch.kind !== undefined ? String(patch.kind) : existing.kind;
    if (!SCHEDULE_KINDS.includes(kind)) {
      throw codedError("INVALID_SCHEDULE", `kind must be one of ${SCHEDULE_KINDS.join(", ")}`, { statusCode: 400 });
    }
    const prompt = patch.prompt !== undefined ? String(patch.prompt ?? "").trim().slice(0, 4000) : existing.prompt;
    const agentId = patch.agentId !== undefined
      ? (patch.agentId ? String(patch.agentId).trim().toLowerCase().slice(0, 64) : null)
      : (existing.agentId ?? null);
    const projectId = patch.projectId !== undefined
      ? (patch.projectId ? String(patch.projectId).trim().slice(0, 128) : null)
      : (existing.projectId ?? null);
    const conversationId = patch.conversationId !== undefined
      ? String(patch.conversationId || "default").trim()
      : existing.conversationId;
    if (!SAFE_CONV_RE.test(conversationId)) {
      throw codedError("INVALID_SCHEDULE", "conversationId contains unsafe characters", { statusCode: 400 });
    }
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;

    const cronInput = patch.cron !== undefined ? patch.cron : existing.cron;
    const runAtInput = patch.runAt !== undefined ? patch.runAt : (patch.cron !== undefined ? null : (existing.runAt ?? null));
    const parsed = parseScheduleExpression(cronInput, { runAt: runAtInput });
    const nowDate = new Date(this.clock());
    const now = nowDate.toISOString();
    const recompute = patch.cron !== undefined || patch.runAt !== undefined || (enabled && !existing.enabled);
    const nextRunAt = enabled ? (recompute ? computeNextRunAt(parsed, { from: nowDate }) : (existing.nextRunAt ?? computeNextRunAt(parsed, { from: nowDate }))) : null;

    return this.store.tx(() => {
      this.db.prepare(`
        UPDATE schedules
        SET name = ?, kind = ?, cron = ?, prompt = ?, agent_id = ?, project_id = ?, conversation_id = ?,
            enabled = ?, one_shot = ?, run_at = ?, next_run_at = ?, updated_at = ?
        WHERE schedule_id = ?
      `).run(
        name,
        kind,
        parsed.normalized,
        prompt,
        agentId,
        projectId,
        conversationId,
        enabled ? 1 : 0,
        parsed.oneShot ? 1 : 0,
        parsed.runAt ?? null,
        nextRunAt,
        now,
        existing.scheduleId
      );
      this.store.event({ type: "schedule", conversationId, data: { scheduleId: existing.scheduleId, action: "updated", enabled } });
      return mapSchedule(this.db.prepare("SELECT * FROM schedules WHERE schedule_id = ?").get(existing.scheduleId));
    });
  }

  deleteSchedule(scheduleId) {
    const existing = this.getSchedule(scheduleId);
    if (!existing) throw codedError("SCHEDULE_NOT_FOUND", `Schedule ${scheduleId} not found`, { statusCode: 404 });
    return this.store.tx(() => {
      this.db.prepare("DELETE FROM schedules WHERE schedule_id = ?").run(existing.scheduleId);
      this.store.event({ type: "schedule", conversationId: existing.conversationId, data: { scheduleId: existing.scheduleId, action: "deleted" } });
      return { deleted: true, scheduleId: existing.scheduleId };
    });
  }

  listRuns(scheduleId, { limit = 25 } = {}) {
    const capped = Math.max(1, Math.min(200, Number(limit) || 25));
    return this.db
      .prepare("SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(String(scheduleId ?? ""), capped)
      .map(mapRun);
  }

  listActionCards({ status = null, conversationId = null, limit = 100 } = {}) {
    if (status !== null && !ACTION_CARD_STATUSES.includes(status)) {
      throw codedError("INVALID_ACTION_CARD", `status must be one of ${ACTION_CARD_STATUSES.join(", ")}`, { statusCode: 400 });
    }
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    const where = [];
    const args = [];
    if (status) {
      where.push("status = ?");
      args.push(status);
    }
    if (conversationId) {
      where.push("conversation_id = ?");
      args.push(String(conversationId));
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM action_cards ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...args, capped)
      .map(mapActionCard);
  }

  getActionCard(cardId) {
    return mapActionCard(this.db.prepare("SELECT * FROM action_cards WHERE card_id = ?").get(String(cardId ?? "")));
  }

  createActionCard({
    cardId = randomUUID(),
    conversationId = "default",
    scheduleId = null,
    title,
    summary,
    kind = "nudge",
    actionLabel = "Accept",
    payload = {},
  } = {}) {
    const cleanTitle = String(title ?? "").trim().slice(0, 240);
    const cleanSummary = String(summary ?? "").trim().slice(0, 4000);
    if (!cleanTitle || !cleanSummary) {
      throw codedError("INVALID_ACTION_CARD", "title and summary are required", { statusCode: 400 });
    }
    const cleanConv = String(conversationId || "default").trim();
    const createdAt = this.nowIso();
    const payloadJson = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});

    const card = this.store.tx(() => {
      this.db.prepare(`
        INSERT INTO action_cards (
          card_id, conversation_id, schedule_id, title, summary, kind, action_label, payload_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(cardId, cleanConv, scheduleId ?? null, cleanTitle, cleanSummary, String(kind || "nudge"), String(actionLabel || "Accept").slice(0, 64), payloadJson, createdAt);
      this.store.event({
        type: "action_card",
        conversationId: cleanConv,
        data: { cardId, status: "pending", kind: String(kind || "nudge"), title: cleanTitle },
      });
      return mapActionCard(this.db.prepare("SELECT * FROM action_cards WHERE card_id = ?").get(cardId));
    });

    try { this.onActionCard?.(card); } catch {}
    return card;
  }

  async resolveActionCard(cardId, { decision, note = null } = {}) {
    const normalized = decision === "accept" || decision === "accepted"
      ? "accepted"
      : decision === "dismiss" || decision === "dismissed"
        ? "dismissed"
        : null;
    if (!normalized) {
      throw codedError("INVALID_DECISION", "decision must be 'accept' or 'dismiss'", { statusCode: 400 });
    }
    const now = this.nowIso();
    const cleanNote = note !== null && note !== undefined ? String(note).slice(0, 1000) : null;

    const transition = this.store.tx(() => {
      const row = this.db.prepare("SELECT * FROM action_cards WHERE card_id = ?").get(String(cardId ?? ""));
      if (!row) throw codedError("ACTION_CARD_NOT_FOUND", `Action card ${cardId} not found`, { statusCode: 404 });
      if (row.status !== "pending") {
        return { replayed: true, alreadyResolved: true, card: mapActionCard(row) };
      }
      this.db.prepare(`
        UPDATE action_cards
        SET status = ?, decision_note = ?, resolved_at = ?
        WHERE card_id = ? AND status = 'pending'
      `).run(normalized, cleanNote, now, row.card_id);
      this.store.event({
        type: "action_card",
        conversationId: row.conversation_id,
        data: { cardId: row.card_id, status: normalized },
      });
      return {
        replayed: false,
        alreadyResolved: false,
        card: mapActionCard(this.db.prepare("SELECT * FROM action_cards WHERE card_id = ?").get(row.card_id)),
      };
    });

    if (transition.alreadyResolved || normalized === "dismissed") {
      return { card: transition.card, executed: false, replayed: transition.replayed };
    }

    let executionResult = { ok: true };
    if (typeof this.onExecuteActionCard === "function") {
      try {
        executionResult = await this.onExecuteActionCard(transition.card, transition.card.payload) ?? { ok: true };
      } catch (error) {
        executionResult = { ok: false, error: error?.message ?? String(error) };
      }
    }

    const updated = this.store.tx(() => {
      this.db.prepare("UPDATE action_cards SET execution_result_json = ? WHERE card_id = ?")
        .run(JSON.stringify(executionResult), transition.card.cardId);
      this.store.event({
        type: "action_card",
        conversationId: transition.card.conversationId,
        data: { cardId: transition.card.cardId, status: "accepted", executed: true },
      });
      return mapActionCard(this.db.prepare("SELECT * FROM action_cards WHERE card_id = ?").get(transition.card.cardId));
    });

    return { card: updated, executed: true, replayed: false, executionResult };
  }

  async runNow(scheduleId, { manual = false } = {}) {
    const schedule = this.getSchedule(scheduleId);
    if (!schedule) throw codedError("SCHEDULE_NOT_FOUND", `Schedule ${scheduleId} not found`, { statusCode: 404 });
    if (this.inFlight.has(schedule.scheduleId)) {
      throw codedError("SCHEDULE_BUSY", `Schedule "${schedule.name}" is already running`, { statusCode: 409 });
    }
    this.inFlight.add(schedule.scheduleId);

    const runId = randomUUID();
    const startedDate = new Date(this.clock());
    const startedAt = startedDate.toISOString();
    this.db.prepare(`
      INSERT INTO schedule_runs (run_id, schedule_id, started_at, status)
      VALUES (?, ?, ?, 'running')
    `).run(runId, schedule.scheduleId, startedAt);

    let triage = "ignore";
    let status = "completed";
    let summary = "";
    let errorMsg = null;
    let actionCard = null;
    let workId = null;

    try {
      const outcome = await this._executeKind(schedule, { runId, manual });
      triage = TRIAGE_DECISIONS.includes(outcome?.triage) ? outcome.triage : "ignore";
      summary = String(outcome?.summary ?? "").trim();
      workId = outcome?.workId ?? null;

      if (triage === "ignore") {
        status = "ignored";
        summary = summary || "Nothing actionable; stayed silent.";
      } else if (triage === "note") {
        if (outcome?.memoryNote && this.activeMemory) {
          this.activeMemory.remember({
            path: outcome.memoryPath || "notes/proactive.md",
            entry: outcome.memoryNote,
            rationale: `schedule(${schedule.name}): quiet note`,
          });
        }
        summary = summary || "Updated Active Memory quietly.";
      } else if (triage === "prep" || triage === "nudge") {
        if (outcome?.card !== false) {
          actionCard = this.createActionCard({
            conversationId: schedule.conversationId,
            scheduleId: schedule.scheduleId,
            title: outcome?.cardTitle || schedule.name,
            summary: outcome?.cardSummary || summary || schedule.prompt || `Scheduled ${schedule.kind}: ${schedule.name}`,
            kind: outcome?.cardKind || schedule.kind,
            actionLabel: outcome?.actionLabel || (schedule.kind === "reminder" ? "Done" : schedule.kind === "morning_brief" ? "Open brief" : "Run"),
            payload: outcome?.cardPayload ?? {
              scheduleId: schedule.scheduleId,
              kind: schedule.kind,
              prompt: schedule.prompt,
              agentId: schedule.agentId ?? null,
              projectId: schedule.projectId ?? null,
              workId,
            },
          });
        }
        if (triage === "nudge" && outcome?.nudgeText && typeof this.onNudge === "function") {
          await this.onNudge({
            schedule,
            runId,
            conversationId: schedule.conversationId,
            text: outcome.nudgeText,
            actionCard,
          });
        }
      }
    } catch (error) {
      status = "failed";
      triage = "ignore";
      errorMsg = error?.message ?? String(error);
      summary = `Failed: ${errorMsg}`;
    } finally {
      this.inFlight.delete(schedule.scheduleId);
    }

    const endedDate = new Date(this.clock());
    const endedAt = endedDate.toISOString();
    const stillEnabled = schedule.oneShot ? false : schedule.enabled;
    const nextRunAt = stillEnabled
      ? computeNextRunAt(schedule.cron, { runAt: schedule.runAt ?? null, from: endedDate })
      : null;
    const lastOutcome = `${triage}: ${summary}`.slice(0, 300);

    const updated = this.store.tx(() => {
      this.db.prepare(`
        UPDATE schedule_runs
        SET ended_at = ?, status = ?, triage = ?, summary = ?, error = ?, action_card_id = ?, work_id = ?
        WHERE run_id = ?
      `).run(endedAt, status, triage, summary || null, errorMsg, actionCard?.cardId ?? null, workId, runId);
      this.db.prepare(`
        UPDATE schedules
        SET enabled = ?, last_run_at = ?, next_run_at = ?, last_outcome = ?, updated_at = ?
        WHERE schedule_id = ?
      `).run(stillEnabled ? 1 : 0, endedAt, nextRunAt, lastOutcome, endedAt, schedule.scheduleId);
      this.store.event({
        type: "schedule",
        conversationId: schedule.conversationId,
        data: { scheduleId: schedule.scheduleId, runId, status, triage, actionCardId: actionCard?.cardId ?? null },
      });
      return {
        schedule: mapSchedule(this.db.prepare("SELECT * FROM schedules WHERE schedule_id = ?").get(schedule.scheduleId)),
        run: mapRun(this.db.prepare("SELECT * FROM schedule_runs WHERE run_id = ?").get(runId)),
      };
    });

    return {
      ...updated,
      ...(actionCard ? { actionCard } : {}),
    };
  }

  async _executeKind(schedule, { runId, manual }) {
    if (schedule.kind === "consolidation") {
      if (typeof this.onConsolidate === "function") {
        const res = await this.onConsolidate({ schedule, runId, manual });
        const processed = Number(res?.processedEvents ?? 0);
        const updatedFiles = res?.updatedFiles ?? [];
        if (processed === 0 && !updatedFiles.length) {
          return { triage: "ignore", summary: "No new events since last consolidation watermark." };
        }
        return {
          triage: "note",
          summary: `Consolidated ${processed} event(s) into ${updatedFiles.length} Active Memory file(s).`,
        };
      }
      return { triage: "ignore", summary: "Consolidation handler not configured." };
    }

    if (schedule.kind === "reminder") {
      const body = schedule.prompt || schedule.name;
      return {
        triage: "nudge",
        summary: body,
        cardTitle: `Reminder: ${schedule.name}`,
        cardSummary: body,
        cardKind: "reminder",
        actionLabel: "Acknowledge",
        nudgeText: `Reminder — ${schedule.name}${schedule.prompt && schedule.prompt !== schedule.name ? `: ${schedule.prompt}` : ""}`,
        cardPayload: { action: "acknowledge", scheduleId: schedule.scheduleId, prompt: schedule.prompt },
      };
    }

    if (schedule.kind === "morning_brief") {
      if (typeof this.onMorningBrief === "function") {
        return await this.onMorningBrief({ schedule, runId, manual });
      }
      const indexText = this.activeMemory ? this.activeMemory.index().trim() : "";
      const summary = schedule.prompt || (indexText ? `Morning brief ready from Active Memory.` : "");
      if (!summary && !manual) {
        return { triage: "ignore", summary: "Nothing new for morning brief." };
      }
      return {
        triage: "nudge",
        summary: summary || `Morning brief: ${schedule.name}`,
        cardTitle: schedule.name || "Morning Brief",
        cardSummary: summary || "Your morning brief is ready to review.",
        cardKind: "morning_brief",
        actionLabel: "Review Brief",
        nudgeText: `Morning brief ready: ${summary || schedule.name}`,
        cardPayload: { action: "send_prompt", prompt: schedule.prompt || "Give me my morning brief based on Active Memory and active work." },
      };
    }

    // kind === "routine"
    if (typeof this.onRoutine === "function") {
      return await this.onRoutine({ schedule, runId, manual });
    }
    if (!schedule.prompt && !manual) {
      return { triage: "ignore", summary: "Routine has no prompt; staying silent." };
    }
    return {
      triage: "nudge",
      summary: schedule.prompt || `Routine triggered: ${schedule.name}`,
      cardTitle: schedule.name,
      cardSummary: schedule.prompt || `Routine "${schedule.name}" is ready to run.`,
      cardKind: "routine",
      actionLabel: "Run routine",
      cardPayload: {
        action: "send_prompt",
        prompt: schedule.prompt || schedule.name,
        agentId: schedule.agentId ?? null,
        projectId: schedule.projectId ?? null,
      },
    };
  }

  async tick() {
    if (this.ticking) return [];
    this.ticking = true;
    const results = [];
    try {
      const now = this.nowIso();
      const due = this.db
        .prepare("SELECT schedule_id FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC")
        .all(now);
      for (const row of due) {
        if (this.inFlight.has(row.schedule_id)) continue;
        try {
          const res = await this.runNow(row.schedule_id, { manual: false });
          results.push(res);
        } catch {}
      }
    } finally {
      this.ticking = false;
    }
    return results;
  }
}
