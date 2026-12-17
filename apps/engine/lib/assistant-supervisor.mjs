import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { ensurePrivateDirectorySync, securePrivateTreeSync } from "./file-permissions.mjs";
import { codedError, parse } from "./store.mjs";

const ACTIVE_RUN_STATES = Object.freeze(["running", "verifying"]);
const RESTING = Object.freeze(["held", "completed"]);
const LIVE = Object.freeze(["step", "now"]);
const STATE_CHANGES = Object.freeze(["created", "leased", "started", "verifying", "revision_requested", "input_needed", "held", "completed", "recovered", "interrupted", "instruction", "carried_on"]);

async function verifyReceipt(artifactRoot, receipt) {
  let handle;
  try {
    if (!receipt || typeof receipt.artifactId !== "string" || !receipt.artifactId ||
      typeof receipt.relativePath !== "string" || !receipt.relativePath ||
      typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
      !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 0) throw new Error("bad receipt");
    const root = await realpath(artifactRoot);
    const requested = resolve(root, receipt.relativePath);
    if (requested !== root && !requested.startsWith(`${root}${sep}`)) throw new Error("outside artifact root");
    const absolute = await realpath(requested);
    if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) throw new Error("outside artifact root");
    handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size !== receipt.bytes) throw new Error("size mismatch");
    const contents = await handle.readFile();
    const digest = createHash("sha256").update(contents).digest("hex");
    if (digest !== receipt.sha256) throw new Error("hash mismatch");
    return contents;
  } catch {
    throw codedError("ARTIFACT_RECEIPT_INVALID", `Artifact receipt is invalid: ${receipt?.relativePath ?? "unknown"}`);
  } finally {
    await handle?.close();
  }
}

function receiptOf(row) {
  return { artifactId: row.file_id, ...(row.title ? { title: row.title } : {}), relativePath: row.path, sha256: row.sha256, bytes: row.bytes };
}

export class AssistantSupervisor {
  static async open({ store, artifactRoot }) {
    ensurePrivateDirectorySync(artifactRoot);
    securePrivateTreeSync(artifactRoot);
    return new AssistantSupervisor({ store, artifactRoot });
  }

  constructor({ store, artifactRoot }) {
    this.store = store;
    this.db = store.db;
    this.artifactRoot = artifactRoot;
  }

  close() {}

  _change(taskId, type, data, set = {}) {
    const { at } = this.store.event({ type, workId: taskId, data });
    const revision = this.store.bump("work");
    const columns = Object.keys(set);
    this.db.prepare(`UPDATE work SET ${[...columns.map((column) => `${column} = ?`), "updated_at = ?", "revision = ?"].join(", ")} WHERE work_id = ?`)
      .run(...columns.map((column) => set[column]), at, revision, taskId);
  }

  _row(taskId) {
    return this.db.prepare("SELECT * FROM work WHERE work_id = ?").get(taskId);
  }

  _requireRow(taskId) {
    const row = this._row(taskId);
    if (!row) throw codedError("TASK_NOT_FOUND", `Unknown task: ${taskId}`);
    return row;
  }

  _taskFromRow(row) {
    const result = this.db.prepare("SELECT * FROM results WHERE work_id = ? ORDER BY at DESC, rowid DESC LIMIT 1").get(row.work_id);
    return {
      taskId: row.work_id,
      input: parse(row.input_json),
      status: row.status,
      lease: row.lease_id ? { leaseId: row.lease_id, fencingToken: row.fencing_token, fencingGeneration: row.lease_generation, generation: row.lease_generation, workerId: row.worker_id } : null,
      run: row.run_id ? { runId: row.run_id, workerId: row.worker_id, startedAt: row.started_at } : null,
      result: result ? parse(result.result_json) : null,
      artifacts: result ? this.db.prepare("SELECT * FROM files WHERE result_id = ? ORDER BY rowid").all(result.result_id).map(receiptOf) : [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: row.revision,
      history: this.store.events({ workId: row.work_id, except: LIVE }).map(({ eventId, seq, type, at, data }) => ({ eventId, sequence: seq, type, at, ...data }))
    };
  }

  _task(taskId) {
    return this._taskFromRow(this._requireRow(taskId));
  }

  _assertToken(row, fencingToken) {
    if (!row.fencing_token || row.fencing_token !== fencingToken) throw codedError("STALE_FENCING_TOKEN", "The worker lease is no longer current");
  }

  _assertRun(row, fencingToken, runId, what) {
    this._assertToken(row, fencingToken);
    if (!ACTIVE_RUN_STATES.includes(row.status) || row.run_id !== runId) throw codedError("INVALID_TASK_TRANSITION", `Only the current run can ${what}`);
  }

  insertTask({ taskId, input }) {
    if (typeof taskId !== "string" || !taskId) throw codedError("INVALID_TASK_ID", "taskId is required");
    const encoded = JSON.stringify(input ?? null);
    this.store.tx(() => {
      const existing = this._row(taskId);
      if (existing) {
        if (existing.input_json !== encoded) throw codedError("TASK_ALREADY_EXISTS", `Task ${taskId} already exists`);
        return;
      }
      const at = this.store.now();
      this.db.prepare("INSERT INTO work (work_id, conversation_id, parent_id, input_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)")
        .run(taskId, input?.metadata?.conversationId ?? null, input?.metadata?.parentTaskId ?? null, encoded, at, at);
      this._change(taskId, "created", {});
    });
  }

  async createTask({ taskId, input }) {
    this.insertTask({ taskId, input });
    return this._task(taskId);
  }

  async leaseTask({ taskId, workerId }) {
    if (typeof workerId !== "string" || !workerId) throw codedError("INVALID_WORKER_ID", "workerId is required");
    return this.store.tx(() => {
      const row = this._requireRow(taskId);
      if (row.status !== "queued") throw codedError("TASK_NOT_QUEUED", `Task ${taskId} is ${row.status}`);
      const fencingGeneration = row.lease_generation + 1;
      const lease = { leaseId: randomUUID(), fencingToken: randomUUID(), fencingGeneration, generation: fencingGeneration, workerId };
      this._change(taskId, "leased", { workerId, leaseId: lease.leaseId, fencingGeneration }, {
        status: "leased", lease_id: lease.leaseId, fencing_token: lease.fencingToken, lease_generation: fencingGeneration, worker_id: workerId, run_id: null, started_at: null
      });
      return lease;
    });
  }

  async startTask({ taskId, runId, fencingToken }) {
    if (typeof runId !== "string" || !runId) throw codedError("INVALID_RUN_ID", "runId is required");
    this.store.tx(() => {
      const row = this._requireRow(taskId);
      this._assertToken(row, fencingToken);
      if (row.status === "running" && row.run_id === runId) return;
      if (row.status !== "leased") throw codedError("INVALID_TASK_TRANSITION", `Cannot start task in ${row.status}`);
      this._change(taskId, "started", { runId }, { status: "running", run_id: runId, started_at: this.store.now() });
    });
    return this._task(taskId);
  }

  async completeTask({ taskId, runId, fencingToken, result = null, artifacts = [] }) {
    if (!Array.isArray(artifacts)) throw codedError("INVALID_ARTIFACTS", "artifacts must be an array");
    const current = this._requireRow(taskId);
    this._assertToken(current, fencingToken);
    if (current.status === "completed" && current.run_id === runId) return this._taskFromRow(current);
    this._assertRun(current, fencingToken, runId, "complete");
    for (const receipt of artifacts) await verifyReceipt(this.artifactRoot, receipt);
    this.store.tx(() => {
      const row = this._requireRow(taskId);
      if (row.status === "completed" && row.run_id === runId) return;
      this._assertRun(row, fencingToken, runId, "complete");
      const resultId = randomUUID();
      this.db.prepare("INSERT INTO results (result_id, work_id, run_id, result_json, at) VALUES (?, ?, ?, ?, ?)").run(resultId, taskId, runId, JSON.stringify(result), this.store.now());
      const file = this.db.prepare("INSERT INTO files (file_id, result_id, work_id, title, path, sha256, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const receipt of artifacts) file.run(receipt.artifactId, resultId, taskId, receipt.title ?? null, receipt.relativePath, receipt.sha256, receipt.bytes);
      this._change(taskId, "completed", { runId, resultId }, { status: "completed" });
    });
    return this._task(taskId);
  }

  async recordProgress({ taskId, runId, fencingToken, type = "progress", data = {} }) {
    if (!["review", "usage", "instructions_applied"].includes(type)) throw codedError("INVALID_EVENT_TYPE", "Unsupported progress event");
    this.store.tx(() => {
      this._assertRun(this._requireRow(taskId), fencingToken, runId, "record progress");
      this._change(taskId, type, data);
    });
    return this._task(taskId);
  }

  recordLive({ taskId, runId, fencingToken, steps = [], now = null }) {
    if (!steps.length && !now) return;
    this.store.tx(() => {
      this._assertRun(this._requireRow(taskId), fencingToken, runId, "record its steps");
      for (const step of steps) this.store.event({ type: "step", workId: taskId, data: step });
      if (now) this.store.event({ type: "now", workId: taskId, data: now });
    });
  }

  steps(taskId, { before = Number.MAX_SAFE_INTEGER, limit = 60 } = {}) {
    this._requireRow(taskId);
    const rows = this.db.prepare("SELECT seq, at, data_json FROM events WHERE work_id = ? AND type = 'step' AND seq < ? ORDER BY seq DESC LIMIT ?").all(taskId, before, limit + 1);
    const earlier = rows.length > limit;
    return { steps: rows.slice(0, limit).reverse().map((row) => ({ taskId, seq: row.seq, ...parse(row.data_json, {}) })), earlier };
  }

  live(taskId) {
    const row = this._requireRow(taskId);
    const changed = this.db.prepare(`SELECT seq, at FROM events WHERE work_id = ? AND type IN (${STATE_CHANGES.map(() => "?").join(", ")}) ORDER BY seq DESC LIMIT 1`).get(taskId, ...STATE_CHANGES);
    const now = this.db.prepare("SELECT seq, at, data_json FROM events WHERE work_id = ? AND type = 'now' ORDER BY seq DESC LIMIT 1").get(taskId);
    const fresh = now && (!changed || now.seq > changed.seq) ? parse(now.data_json, {}) : null;
    const round = this.db.prepare("SELECT MAX(CAST(json_extract(data_json, '$.round') AS INTEGER)) AS round FROM events WHERE work_id = ? AND type IN ('verifying', 'revision_requested')").get(taskId).round ?? 1;
    const model = this.db.prepare("SELECT json_extract(data_json, '$.model') AS model FROM events WHERE work_id = ? AND type = 'now' AND json_extract(data_json, '$.model') IS NOT NULL ORDER BY seq DESC LIMIT 1").get(taskId)?.model ?? null;
    const through = this.db.prepare("SELECT CAST(json_extract(data_json, '$.through') AS INTEGER) AS through FROM events WHERE work_id = ? AND type = 'instructions_applied' ORDER BY seq DESC LIMIT 1").get(taskId)?.through ?? 0;
    const queued = this.db.prepare("SELECT json_extract(data_json, '$.source') AS source FROM events WHERE work_id = ? AND type = 'instruction' AND seq > ? ORDER BY seq").all(taskId, through).map((event) => event.source).filter(Boolean);
    return {
      taskId,
      state: row.status,
      since: changed?.at ?? row.created_at,
      round,
      now: fresh?.text ?? null,
      nowAt: fresh ? now.at : null,
      step: fresh?.step ?? null,
      model,
      queued,
      ...(fresh?.liveViewUrl ? { liveViewUrl: fresh.liveViewUrl } : {}),
      ...(fresh?.browserUrl ? { browserUrl: fresh.browserUrl } : {}),
    };
  }

  async beginVerification({ taskId, runId, fencingToken, round = 1 }) {
    return this._moveRun({ taskId, runId, fencingToken, from: "running", to: "verifying", event: "verifying", data: { round } });
  }

  async resumeAfterReview({ taskId, runId, fencingToken, round = 1 }) {
    return this._moveRun({ taskId, runId, fencingToken, from: "verifying", to: "running", event: "revision_requested", data: { round } });
  }

  _moveRun({ taskId, runId, fencingToken, from, to, event, data }) {
    this.store.tx(() => {
      const row = this._requireRow(taskId);
      this._assertToken(row, fencingToken);
      if (row.run_id !== runId) throw codedError("INVALID_TASK_TRANSITION", "Only the current run can change state");
      if (row.status === to) return;
      if (row.status !== from) throw codedError("INVALID_TASK_TRANSITION", `Cannot move task from ${row.status} to ${to}`);
      this._change(taskId, event, data, { status: to });
    });
    return this._task(taskId);
  }

  async waitForInput({ taskId, runId, fencingToken, question, state = {} }) {
    this.store.tx(() => {
      this._assertRun(this._requireRow(taskId), fencingToken, runId, "wait for input");
      this._change(taskId, "input_needed", { question, state }, { status: "waiting", lease_id: null, fencing_token: null, worker_id: null, run_id: null, started_at: null });
    });
    return this._task(taskId);
  }

  instruct({ taskId, text, source = null }) {
    return this.store.tx(() => {
      const row = this._requireRow(taskId);
      const status = row.status === "waiting" || RESTING.includes(row.status) ? "queued" : row.status;
      this._change(taskId, "instruction", { text, source, ...(RESTING.includes(row.status) ? { reopened: row.status } : {}) }, { status });
      return status;
    });
  }

  async addInstruction({ taskId, text, source = null }) {
    this.instruct({ taskId, text, source });
    return this._task(taskId);
  }

  hold(taskId, data) {
    return this.store.tx(() => {
      const row = this._requireRow(taskId);
      if (RESTING.includes(row.status)) return false;
      this._change(taskId, "held", data, { status: "held", lease_id: null, fencing_token: null, worker_id: null, run_id: null, started_at: null });
      return true;
    });
  }

  carryOn(taskId, data = {}) {
    return this.store.tx(() => {
      const row = this._requireRow(taskId);
      if (row.status !== "held") return false;
      this._change(taskId, "carried_on", data, { status: "queued" });
      return true;
    });
  }

  async commandTask({ taskId, commandId, type, expectedRevision = null, reason = null }) {
    if (typeof commandId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(commandId)) throw codedError("INVALID_COMMAND_ID", "A safe commandId is required");
    if (type !== "hold" && type !== "carry_on") throw codedError("UNSUPPORTED_TASK_COMMAND", `Unsupported task command: ${type}`);
    const replayed = this.store.tx(() => {
      const earlier = this.db.prepare("SELECT work_id FROM events WHERE type = 'command' AND json_extract(data_json, '$.commandId') = ?").get(commandId);
      if (earlier) {
        if (earlier.work_id !== taskId) throw codedError("COMMAND_ID_CONFLICT", "commandId was already used for another command");
        return true;
      }
      const row = this._requireRow(taskId);
      if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || row.revision !== expectedRevision)) {
        throw codedError("TASK_REVISION_CONFLICT", `Expected task revision ${expectedRevision}, found ${row.revision}`);
      }
      this.store.event({ type: "command", workId: taskId, data: { commandId, type, expectedRevision, reason } });
      if (type === "hold") this.hold(taskId, { reason, commandId });
      else this.carryOn(taskId, { commandId });
      return false;
    });
    return { replayed, task: this._task(taskId) };
  }

  async readArtifact(artifactId) {
    if (typeof artifactId !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(artifactId)) throw codedError("INVALID_ARTIFACT_ID", "A safe artifact id is required");
    const row = this.db.prepare("SELECT * FROM files WHERE file_id = ?").get(artifactId);
    if (!row) throw codedError("ARTIFACT_NOT_FOUND", `Unknown artifact: ${artifactId}`);
    const receipt = receiptOf(row);
    const contents = await verifyReceipt(this.artifactRoot, receipt);
    return { taskId: row.work_id, receipt, filename: basename(receipt.relativePath), contents };
  }

  openRun({ runId, taskId, pid = null, container = null }) {
    const at = this.store.now();
    this.db.prepare("INSERT INTO runs (run_id, work_id, started_at, progress_at, pid, container) VALUES (?, ?, ?, ?, ?, ?)").run(runId, taskId, at, at, pid, container);
  }

  runProgress(runId) {
    this.db.prepare("UPDATE runs SET progress_at = ? WHERE run_id = ? AND ended_at IS NULL").run(this.store.now(), runId);
  }

  endRun(runId, how) {
    this.db.prepare("UPDATE runs SET ended_at = ?, ended = ? WHERE run_id = ? AND ended_at IS NULL").run(this.store.now(), String(how).slice(0, 200), runId);
  }

  liveRuns() {
    return this.db.prepare("SELECT run_id AS runId, work_id AS taskId, pid, container FROM runs WHERE ended_at IS NULL ORDER BY started_at").all();
  }

  runs(taskId) {
    return this.db.prepare("SELECT run_id AS runId, started_at AS startedAt, progress_at AS progressAt, ended_at AS endedAt, ended FROM runs WHERE work_id = ? ORDER BY started_at, rowid").all(taskId);
  }

  async recover() {
    const recoveredTaskIds = this.store.tx(() => this.db.prepare("SELECT * FROM work WHERE status IN ('leased', 'running', 'verifying') ORDER BY created_at, work_id").all().map((row) => {
      this._change(row.work_id, "recovered", { previousRunId: row.run_id ?? null }, { status: "queued", lease_id: null, fencing_token: null, worker_id: null });
      return row.work_id;
    }));
    return { recoveredTaskIds };
  }

  async requeueTask({ taskId, runId = null, fencingToken, reason = "interrupted" }) {
    this.store.tx(() => {
      const row = this._requireRow(taskId);
      this._assertToken(row, fencingToken);
      if (ACTIVE_RUN_STATES.includes(row.status) && runId && row.run_id !== runId) throw codedError("INVALID_TASK_TRANSITION", "Only the current run can be requeued");
      if (!["leased", ...ACTIVE_RUN_STATES].includes(row.status)) throw codedError("INVALID_TASK_TRANSITION", `Cannot requeue task in ${row.status}`);
      this._change(taskId, "interrupted", { previousRunId: row.run_id ?? null, reason }, { status: "queued", lease_id: null, fencing_token: null, worker_id: null, run_id: null, started_at: null });
    });
    return this._task(taskId);
  }

  async getTask(taskId) {
    return this._task(taskId);
  }

  async listTasks() {
    return this.db.prepare("SELECT * FROM work ORDER BY created_at, work_id").all().map((row) => this._taskFromRow(row));
  }

  async snapshot() {
    return { revision: this.store.counter("work"), tasks: await this.listTasks() };
  }
}
