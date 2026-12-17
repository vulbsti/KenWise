import { clock } from "./local-time.mjs";
import { constants } from "node:fs";
import { access, open, readFile, realpath, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePrivateDirectorySync, ensurePrivateFileSync } from "./file-permissions.mjs";

import { reviewOpenClawReport } from "./ev-quality-gate.mjs";
import { OpenClawWorkerAdapter, stopLeftoverRun } from "./openclaw-worker-adapter.mjs";
import { CliHarnessRunner } from "./cli-harness-runner.mjs";
import { readTranscript } from "./openclaw-transcript.mjs";
import { validateOpenClawTaskReport } from "./openclaw-task-report.mjs";
import { continuationPrompt, executionPrompt, revisionPrompt, steeredPrompt, workBrief, wrapUpPrompt } from "./ev-work-prompts.mjs";
import { ScopedWorkspace } from "./scoped-workspace.mjs";
import { renderBrief, renderReviews, sharedLayout, writeSharedFiles } from "./shared-workspace.mjs";
import { emptyUsage, exceededBudget, mergeUsage } from "./worker-usage.mjs";
import { StepMaker } from "./live-steps.mjs";

const ROUNDS_BEFORE_ASKING = 8;
const REVIEW_TIER_MAX_REVISIONS = Object.freeze({ none: 0, light: 2, deep: 4 });
const RESTARTS_BEFORE_ASKING = 3;
const TRANSIENT_WORKER_CODES = new Set(["PI_PROCESS_EXIT", "PI_PROCESS_START", "PI_EMPTY_RESULT", "PI_STALLED"]);
const PRIORITY = Object.freeze({ continuing: 0, interactive: 1, background: 2 });
const NOW_EVERY_MS = 2_000;
const STEER_WAIT_MS = Number(process.env.EV_STEER_WAIT_MS ?? 120_000);
const NOT_DRAFTS = /(?:^|\/)(?:CONTEXT|BRIEF|REVIEW)\.md$|(?:^|\/)(?:\.|node_modules\/)|(?:^|\/)(?:\.env(?:\..*)?|\.ssh|[^/]*(?:secret|credential)[^/]*)(?:\/|$)|\.(?:pem|key|p12)$/i;
const DRAFT_BYTES = 256 * 1024;
const OUTPUT_BYTES = 64 * 1024;

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function codedError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function clone(value) {
  return structuredClone(value);
}

function problemQuestion(error) {
  if (error.code === "QUALITY_REVIEW_UNAVAILABLE") return "The work is finished, but my quality check couldn't run, so I've held the result back instead of handing it over unchecked. Shall I try again?";
  const reason = String(error.message ?? "it stopped unexpectedly").trim().replace(/[.!?]$/, "");
  return `The agent couldn't get past a problem (${reason}). Everything it made so far is kept. Shall it try again, or go about it differently?`;
}

async function waitForWorkerExit(run) {
  if (!run?.child || run.child.exitCode !== null) return;
  await Promise.race([
    new Promise((resolve) => run.child.once("close", resolve)),
    new Promise((resolve) => setTimeout(resolve, 3_000))
  ]);
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

function normalizeReviewShape(review) {
  const pass = review?.verdict ? review.verdict === "accept" : review?.pass !== false;
  const missing = review?.missing ?? (pass ? [] : review?.issues ?? []);
  return {
    ...review,
    verdict: pass ? "accept" : "revise",
    pass,
    criteria: review?.criteria ?? [],
    missing,
    feedback: review?.feedback ?? [],
    issues: pass ? [] : review?.issues ?? missing,
    caveats: review?.caveats ?? [],
    summary: review?.summary ?? ""
  };
}

function inside(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
}

function relativePath(value, field) {
  if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\") || value.startsWith("/")) {
    throw codedError("INVALID_PATH", `${field} must be a non-empty relative path`);
  }
  if (value.split("/").some((segment) => !segment || segment === "..")) {
    throw codedError("PATH_ESCAPE", `${field} must stay within its scope`);
  }
  return value;
}

function extractBrowserUrl(events = []) {
  let found = null;
  for (const event of events) {
    const message = event?.message;
    if (event?.type !== "message" || message?.role !== "assistant") continue;
    for (const part of message.content ?? []) {
      if (part?.type !== "toolCall") continue;
      const wrapped = part.name === "tool_call"
        ? /(?:^|:)([a-z_]+)$/.exec(String(part.arguments?.id ?? ""))?.[1]
        : null;
      const name = wrapped ?? String(part.name ?? "");
      if (name !== "browser") continue;
      const args = wrapped ? (part.arguments?.args ?? {}) : (part.arguments ?? {});
      const candidate = args.url ?? args.targetUrl;
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      try {
        const parsed = new URL(candidate.trim());
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          found = parsed.href;
        }
      } catch {}
    }
  }
  return found;
}

function safeTaskId(taskId) {
  if (taskId === undefined) return `task-${randomUUID()}`;
  if (typeof taskId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId)) {
    throw codedError("INVALID_TASK_ID", "taskId must contain only letters, digits, dot, underscore, or hyphen");
  }
  return taskId;
}

export function createFixedCapabilityProfiles() {
  return Object.freeze({
    "openclaw-general-v1": Object.freeze({
      capability: "openclaw-general-v1",
      tools: Object.freeze([]),
      extensionPaths: Object.freeze([]),
      skillPaths: Object.freeze([]),
      requireContext: true,
      requireArtifact: false,
      budget: Object.freeze({ maxTotalTokens: 0, maxCostUsd: 0, maxToolCalls: -1 }),
    }),
  });
}

async function pathExists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeArtifact(root, relativeName, contents) {
  const destination = resolve(root, relativeName);
  if (!inside(root, destination) || destination === root) throw codedError("PATH_ESCAPE", "artifact destination escapes the artifact root");
  ensurePrivateDirectorySync(dirname(destination));
  const handle = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
  ensurePrivateFileSync(destination);
  return destination;
}

export class AssistantWorkerService {
  constructor({
    supervisor,
    workerRoot,
    workspaceRoot = join(workerRoot, "workspaces"),
    sessionRoot = join(workerRoot, "sessions"),
    homeRoot = join(workerRoot, "homes"),
    workerId = "ev-pi-worker-v1",
    profiles = createFixedCapabilityProfiles(),
    adapterFactory = null,
    reviewer = reviewOpenClawReport,
    maxConcurrentWorkers = Number(process.env.EV_MAX_WORKERS ?? 3),
    onTaskSettled = null,
    executable = process.env.EV_PI_EXECUTABLE ?? "pi",
    provider = process.env.EV_WORKER_PROVIDER ?? null,
    model = process.env.EV_WORKER_MODEL ?? null,
    expectedVersion = process.env.EV_PI_VERSION ?? "0.84.4",
    stallMs = Number(process.env.EV_WORKER_STALL_MS ?? 600_000),
    settlementDelayMs = Number(process.env.EV_WORKER_SETTLEMENT_DELAY_MS ?? 0),
    reviewHoldMs = (process.env.EV_REVIEW_HOLD_MS ?? "30000,120000").split(",").map(Number).filter((ms) => ms >= 0),
    openClawSandbox = process.env.EV_OPENCLAW_SANDBOX === "host" ? null : { image: process.env.EV_OPENCLAW_IMAGE || "ev-openclaw" },
    relay = null,
    accountWait = () => null,
    models = null,
    files = null,
    agents = null,
    harnesses = null,
    mcpServer = null,
    mcpUrl = null,
    liveBrowserViewer = null,
    readPersonalMemory = null
  }) {
    if (!supervisor) throw codedError("INVALID_SERVICE", "supervisor is required");
    if (typeof workerRoot !== "string" || !workerRoot) throw codedError("INVALID_SERVICE", "workerRoot is required");
    this.supervisor = supervisor;
    this.workerRoot = resolve(workerRoot);
    this.workspaceRoot = resolve(workspaceRoot);
    this.sessionRoot = resolve(sessionRoot);
    this.homeRoot = resolve(homeRoot);
    this.workerId = workerId;
    this.profiles = profiles;
    this.executable = executable;
    this.provider = provider;
    this.model = model;
    this.expectedVersion = expectedVersion;
    this.stallMs = stallMs;
    this.settlementDelayMs = Math.max(0, settlementDelayMs);
    this.reviewHoldMs = reviewHoldMs;
    this.openClawSandbox = openClawSandbox;
    this.relay = relay;
    this.accountWait = accountWait;
    this.models = models;
    this.files = files;
    this.agents = agents;
    this.harnesses = harnesses;
    this.mcpServer = mcpServer;
    this.mcpUrl = typeof mcpUrl === "function" ? mcpUrl : () => mcpUrl;
    this.liveBrowserViewer = liveBrowserViewer;
    this.readPersonalMemory = typeof readPersonalMemory === "function" ? readPersonalMemory : null;
    this.specialistWaiters = new Map();
    this.activeRuns = new Map();
    this.reviewer = reviewer;
    this.maxConcurrentWorkers = Math.max(1, Math.min(8, Number(maxConcurrentWorkers) || 3));
    this.onTaskSettled = typeof onTaskSettled === "function" ? onTaskSettled : null;
    this.runningWorkers = 0;
    this.workerQueue = [];
    this.queueSequence = 0;
    this.started = false;
    this.stopping = false;
    this.adapterFactory = adapterFactory ?? (({ task, workspacePath, sessionDir }) => {
      const selectedHarness = this.harnesses?.selectForWork(task, { containerAvailable: Boolean(this.openClawSandbox) }) ?? null;
      if (selectedHarness) {
        return new CliHarnessRunner({
          harnessId: selectedHarness.id,
          binary: selectedHarness.binary,
          taskId: task.taskId,
          agentId: task.input.metadata?.agentId ?? null,
          workspacePath,
          sessionDir,
          brief: task.input.metadata?.brief ?? task.input.metadata?.sourceRequest ?? task.input.prompt,
          stallMs: this.stallMs,
          dedicated: this.files?.place === "cloud",
          mcpServer: this.mcpServer,
          mcpUrl: this.mcpUrl(),
        });
      }
      const agentId = task.input.metadata?.agentId ?? null;
      const specialist = agentId && this.agents ? this.agents.get(agentId) : null;
      const specialistDir = specialist?.archetype === "openclaw_specialist" ? specialist.dir : null;
      const browserProfileDir = specialistDir ? join(specialistDir, "browser-profile") : null;
      return new OpenClawWorkerAdapter({
        taskId: task.taskId, workspacePath, sessionDir, stallMs: this.stallMs, homeDir: this._home(task.taskId), relay: this.relay,
        ...(browserProfileDir ? { browserProfileDir } : {}),
        ...(this.models ? { model: this.models.forWork(task) } : {}),
        sandbox: this.openClawSandbox && {
          ...this.openClawSandbox,
          mountRoot: task.input.sharedWorkspace ? resolve(this.workspaceRoot, dirname(task.input.sharedWorkspace)) : workspacePath,
          ...(specialistDir ? { specialistDir } : {}),
          ...(browserProfileDir ? { browserProfileDir } : {}),
          files: this.files ? () => this.files.forTask(task) : null
        }
      });
    });
  }

  async start() {
    if (this.started) return this.snapshot();
    ensurePrivateDirectorySync(this.workerRoot);
    ensurePrivateDirectorySync(this.workspaceRoot);
    ensurePrivateDirectorySync(this.sessionRoot);
    ensurePrivateDirectorySync(this.homeRoot);
    ensurePrivateDirectorySync(this.supervisor.artifactRoot);
    this.started = true;
    const recovery = await this.recover();
    const tasks = await this.supervisor.listTasks();
    const queued = tasks.filter((task) => task.status === "queued" && !recovery.recoveredTaskIds.includes(task.taskId));
    for (const task of queued) this.dispatch(task.taskId);
    return { recovery, taskIds: tasks.map((task) => task.taskId) };
  }

  newTask({ taskId, capability, prompt, workspace, context = null, artifact = null, metadata = null, layout = null }) {
    if (this.stopping) throw codedError("WORKER_SERVICE_STOPPING", "The worker service is stopping");
    const id = safeTaskId(taskId);
    const profile = this._profile(capability);
    if (typeof prompt !== "string" || !prompt.trim()) throw codedError("INVALID_PROMPT", "prompt is required");
    if (layout !== null && layout !== "shared") throw codedError("INVALID_LAYOUT", "layout must be \"shared\" or omitted");
    const shared = layout === "shared" ? sharedLayout(id) : null;
    const input = {
      capability: profile.capability, prompt,
      workspace: shared ? shared.workspace : workspace ?? id,
      ...(shared ? { sharedWorkspace: shared.shared } : {}),
      context, artifact, metadata
    };
    relativePath(input.workspace, "workspace");
    if (context !== null && (typeof context !== "string" || Buffer.byteLength(context) > 64 * 1024)) throw codedError("INVALID_CONTEXT", "context must be text no larger than 64 KB");
    return { taskId: id, input };
  }

  async submitTask(spec) {
    const { taskId, input } = this.newTask(spec);
    await this._prepareTaskInput(taskId, this._profile(input.capability), input);
    const task = await this.supervisor.createTask({ taskId, input });
    this.dispatch(taskId);
    return task;
  }

  async holdTask({ taskId, reason = "user-requested", commandId = null, expectedRevision = null }) {
    const command = commandId
      ? await this.supervisor.commandTask({ taskId, commandId, type: "hold", expectedRevision, reason })
      : { replayed: false, held: this.supervisor.hold(taskId, { reason }) };
    await this.stopRun(taskId);
    return { replayed: command.replayed, task: await this.supervisor.getTask(taskId) };
  }

  async stopRun(taskId) {
    const active = this.activeRuns.get(taskId);
    if (!active) return;
    active.stopRequested = true;
    active.controller?.abort();
    this._pumpWorkers();
    if (active.run) await active.adapter.stop(active.run);
    await active.promise;
  }

  async instructTask({ taskId, text, source = null }) {
    if (typeof text !== "string" || !text.trim()) throw codedError("INVALID_INSTRUCTION", "instruction text is required");
    const task = await this.supervisor.addInstruction({ taskId, text: text.trim().slice(0, 4_000), source });
    if (task.status === "queued") this.dispatch(taskId);
    return task;
  }

  steer(taskId, { mode = "next" } = {}) {
    const active = this.activeRuns.get(taskId);
    if (!active?.isGeneral || !active.run || active.stopRequested || active.shutdownRequested) return false;
    if (active.steering) {
      if (mode === "interrupt") this._steerStop(active);
      return true;
    }
    const waitFor = active.maker?.running()?.id ?? null;
    active.steering = { mode, waitFor };
    if (mode === "interrupt" || !waitFor) this._steerStop(active);
    else {
      active.steering.timer = setTimeout(() => this._steerStop(active), STEER_WAIT_MS);
      active.steering.timer.unref?.();
    }
    return true;
  }

  _steerStop(active) {
    const steering = active.steering;
    if (!steering || steering.stopping || !active.run) return;
    clearTimeout(steering.timer);
    steering.stopping = true;
    const running = active.maker?.running();
    steering.cut = Boolean(running);
    if (running) this._steps(active, [{ ...running, label: `${running.label} (cut short to pass on your message)`, cut: true }]);
    active.adapter.stop(active.run, { steer: true }).catch(() => {});
  }

  async carryOnTask({ taskId, commandId, expectedRevision = null }) {
    const command = await this.supervisor.commandTask({ taskId, commandId, type: "carry_on", expectedRevision });
    const task = await this.supervisor.getTask(taskId);
    if (task.status === "queued") this.dispatch(taskId);
    return { replayed: command.replayed, task };
  }

  async drafts(taskId) {
    const task = await this.supervisor.getTask(taskId);
    const root = resolve(this.workspaceRoot, relativePath(task.input.workspace, "workspace"));
    let workspace;
    try { workspace = await ScopedWorkspace.open(root); } catch { return []; }
    const files = [];
    const walk = async (dir, depth) => {
      if (depth > 4 || files.length >= 200) return;
      let entries = [];
      try { entries = await workspace.list(dir); } catch { return; }
      for (const entry of entries) {
        if (NOT_DRAFTS.test(entry.path)) continue;
        if (entry.type === "directory") await walk(entry.path, depth + 1);
        else if (entry.type === "file" && files.length < 200) {
          try { const info = await stat(join(workspace.root, entry.path)); files.push({ path: entry.path, bytes: info.size, modifiedAt: info.mtime.toISOString() }); } catch {}
        }
      }
    };
    await walk(".", 0);
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  async draft(taskId, path) {
    if (typeof path !== "string" || !path || NOT_DRAFTS.test(path)) throw codedError("DRAFT_NOT_FOUND", "No such draft");
    const task = await this.supervisor.getTask(taskId);
    const workspace = await ScopedWorkspace.open(resolve(this.workspaceRoot, relativePath(task.input.workspace, "workspace")));
    let info;
    try { info = await stat(join(workspace.root, relativePath(path, "path"))); } catch { throw codedError("DRAFT_NOT_FOUND", "No such draft"); }
    if (!info.isFile()) throw codedError("DRAFT_NOT_FOUND", "No such draft");
    const meta = { path, bytes: info.size, modifiedAt: info.mtime.toISOString(), reviewed: false };
    if (info.size > DRAFT_BYTES) return { ...meta, tooLarge: true };
    const bytes = Buffer.from(await workspace.read(path, { encoding: "latin1", maxBytes: DRAFT_BYTES }), "latin1");
    if (bytes.includes(0)) return { ...meta, binary: true };
    return { ...meta, text: bytes.toString("utf8") };
  }

  stepOutput(taskId, stepId) {
    const result = this._transcriptEvents(taskId).find((event) => event?.message?.role === "toolResult" && event.message.toolCallId === stepId)?.message;
    if (!result) return null;
    const text = String(result.details?.aggregated ?? (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n"));
    const bytes = Buffer.from(text);
    if (bytes.length <= OUTPUT_BYTES) return { text, cut: 0 };
    const half = OUTPUT_BYTES / 2;
    return { text: `${bytes.subarray(0, half).toString("utf8")}\n… ${bytes.length - OUTPUT_BYTES} bytes cut …\n${bytes.subarray(bytes.length - half).toString("utf8")}`, cut: bytes.length - OUTPUT_BYTES };
  }

  async _hasPendingInstructions(active) {
    const task = await this.supervisor.getTask(active.taskId);
    const through = task.history.findLast((event) => event.type === "instructions_applied")?.through ?? 0;
    return task.history.some((event) => event.type === "instruction" && event.sequence > through);
  }

  async _takeInstructions(active) {
    const task = await this.supervisor.getTask(active.taskId);
    const through = task.history.findLast((event) => event.type === "instructions_applied")?.through ?? 0;
    const pending = task.history.filter((event) => event.type === "instruction" && event.sequence > through);
    if (!pending.length) return [];
    await this._progress(active, { through: pending.at(-1).sequence, count: pending.length }, "instructions_applied");
    this._steps(active, pending.map((event) => ({ kind: "told", label: `Got your message: ${event.text}`.slice(0, 300), instruction: event.sequence })));
    const texts = pending.map((event) => event.text);
    await this._addUpdates(active, task, texts);
    return texts;
  }

  async _addUpdates(active, task, texts) {
    if (!active.brief || !texts.length) return;
    active.brief.updates = [...(active.brief.updates ?? []), ...texts];
    const sharedPath = this._sharedPath(task);
    if (sharedPath) await writeSharedFiles(sharedPath, { "BRIEF.md": renderBrief(active.brief) }).catch(() => {});
  }

  _appliedUpdates(task) {
    const through = task.history.findLast((event) => event.type === "instructions_applied")?.through ?? 0;
    return task.history.filter((event) => event.type === "instruction" && event.sequence <= through).map((event) => event.text);
  }

  async recover() {
    if (this.activeRuns.size) {
      return { recoveredTaskIds: [], skippedActiveTaskIds: [...this.activeRuns.keys()] };
    }
    for (const run of this.supervisor.liveRuns()) {
      await stopLeftoverRun(run).catch(() => {});
      this.supervisor.endRun(run.runId, "KenWise restarted");
    }
    // Reconcile any specialist locks held by dead runs before dispatching replacements.
    this.agents?.reconcileStaleRuns?.([]);
    const recovery = await this.supervisor.recover();
    for (const taskId of recovery.recoveredTaskIds) this.dispatch(taskId);
    return recovery;
  }

  async waitForTask(taskId) {
    const active = this.activeRuns.get(taskId);
    if (active) await active.promise;
    return this.supervisor.getTask(taskId);
  }

  async snapshot() {
    return this.supervisor.snapshot();
  }

  async shutdown() {
    this.stopping = true;
    const active = [...this.activeRuns.values()];
    for (const entry of active) {
      entry.shutdownRequested = true;
      entry.controller?.abort();
      if (entry.lease) {
        await this.supervisor.requeueTask({
          taskId: entry.taskId,
          runId: entry.runId,
          fencingToken: entry.lease.fencingToken,
          reason: "daemon-shutdown"
        }).catch((error) => {
          if (error.code !== "STALE_FENCING_TOKEN" && error.code !== "INVALID_TASK_TRANSITION") throw error;
        });
      }
      if (entry.run) await entry.adapter.stop(entry.run);
      if (entry.releaseSettlement) {
        clearTimeout(entry.settlementTimer);
        entry.releaseSettlement();
      }
    }
    this._pumpWorkers();
    await Promise.allSettled(active.map((entry) => entry.promise));
  }

  _home(taskId) {
    return join(this.homeRoot, safeTaskId(taskId));
  }

  _profile(capability) {
    const profile = this.profiles[capability];
    if (!profile) throw codedError("CAPABILITY_NOT_ALLOWED", `No fixed worker profile is registered for ${capability}`);
    return profile;
  }

  async _prepareTaskInput(taskId, profile, input) {
    relativePath(input.workspace, "workspace");
    const workspacePath = resolve(this.workspaceRoot, input.workspace);
    if (!inside(this.workspaceRoot, workspacePath)) throw codedError("PATH_ESCAPE", "workspace escapes worker root");
    ensurePrivateDirectorySync(workspacePath);
    if (input.context !== null && input.context !== undefined) {
      if (typeof input.context !== "string" || Buffer.byteLength(input.context) > 64 * 1024) {
        throw codedError("INVALID_CONTEXT", "context must be text no larger than 64 KB");
      }
      await writeArtifact(workspacePath, "CONTEXT.md", Buffer.from(input.context));
    }
    if (profile.requireContext && !(await pathExists(join(workspacePath, "CONTEXT.md")))) {
      throw codedError("CONTEXT_REQUIRED", "scoped worker tasks require workspace CONTEXT.md");
    }
    if (profile.requireArtifact && (!input.artifact || typeof input.artifact.sourcePath !== "string")) {
      throw codedError("ARTIFACT_REQUIRED", "scoped worker tasks require an artifact source path");
    }
    if (input.artifact) {
      relativePath(input.artifact.sourcePath, "artifact.sourcePath");
      if (input.artifact.relativePath) relativePath(input.artifact.relativePath, "artifact.relativePath");
    }
    return workspacePath;
  }

  dispatch(taskId) {
    if (this.activeRuns.has(taskId)) return this.activeRuns.get(taskId).promise;
    const active = { taskId, run: null, runId: null, lease: null, adapter: null, stopRequested: false, shutdownRequested: false, settlementTimer: null, releaseSettlement: null, promise: null };
    active.promise = this._execute(active).finally(() => {
      this.activeRuns.delete(taskId);
      if (active.lease && !this.stopping) this.supervisor.getTask(taskId).then((task) => { if (task.status === "queued") this.dispatch(taskId); }).catch(() => {});
    });
    if (this.onTaskSettled) active.promise.then((task) => task && this.onTaskSettled(task)).catch(() => {});
    this.activeRuns.set(taskId, active);
    return active.promise;
  }

  _pumpWorkers() {
    this.workerQueue = this.workerQueue.filter((entry) => {
      if (!entry.active.stopRequested && !entry.active.shutdownRequested) return true;
      entry.resolve(null);
      return false;
    });
    this.workerQueue.sort((left, right) => left.priority - right.priority || left.sequence - right.sequence);
    while (this.runningWorkers < this.maxConcurrentWorkers && this.workerQueue.length) {
      const entry = this.workerQueue.shift();
      this.runningWorkers++;
      entry.resolve(() => { this.runningWorkers--; this._pumpWorkers(); });
    }
  }

  _priority(active) {
    const metadata = active.task?.input?.metadata ?? {};
    if (metadata.parentTaskId || active.round > 1) return PRIORITY.continuing;
    if (metadata.kind === "standing-prepared-output" || metadata.priority === "background") return PRIORITY.background;
    return PRIORITY.interactive;
  }

  _remainingBudget(active, profile) {
    const total = active.brief?.budget?.maxTotalTokens && profile.capability === "openclaw-general-v1"
      ? { maxTotalTokens: active.brief.budget.maxTotalTokens, maxCostUsd: 0, maxToolCalls: -1 }
      : profile.budget;
    if (!total) return null;
    if (profile.capability !== "openclaw-general-v1") return total;
    return {
      maxTotalTokens: total.maxTotalTokens > 0 ? Math.max(1, total.maxTotalTokens - active.usage.budgetTokens) : 0,
      maxCostUsd: total.maxCostUsd > 0 ? Math.max(0.000001, total.maxCostUsd - active.usage.costUsd) : 0,
      maxToolCalls: total.maxToolCalls
    };
  }

  async _runWorker(active, prompt, options = {}) {
    let result = await this._runSteerable(active, prompt, options);
    for (let restart = 1; active.isGeneral && ["failed", "stalled"].includes(result?.status) && restart <= RESTARTS_BEFORE_ASKING; restart++) {
      if (active.stopRequested || active.shutdownRequested) break;
      const wait = active.adapter instanceof CliHarnessRunner ? null : this.accountWait(active.adapter?.model, active.task?.taskId ?? null);
      if (wait) {
        await this._holdForAccount(active, wait, "the agent");
        restart--;
        result = await this._runSteerable(active, `You were interrupted while working on this. Check what is already in your workspace and carry on from where you left off.\n\n${prompt}`, { ...options, reuseCompleted: false, phase: "Carrying on now the account is back" });
        continue;
      }
      this._steps(active, [{ kind: "restarted", label: `The agent stopped (${result.message ?? result.status}), so it was restarted in the same session`, code: result.code ?? null }]);
      result = await this._runSteerable(active, `You were interrupted while working on this. Check what is already in your workspace and carry on from where you left off.\n\n${prompt}`, { ...options, reuseCompleted: false, phase: "Restarted in the same session; carrying on" });
    }
    return result;
  }

  async _runSteerable(active, prompt, options = {}) {
    let result = await this._runOnce(active, prompt, options);
    while (result?.status === "steered" && !active.stopRequested && !active.shutdownRequested) {
      const cut = Boolean(active.steering?.cut);
      active.steering = null;
      const instructions = await this._takeInstructions(active);
      const metadata = active.task.input.metadata ?? {};
      result = await this._runOnce(active, steeredPrompt({ request: metadata.sourceRequest ?? active.task.input.prompt, brief: active.brief ?? workBrief(metadata), instructions, cut }), { ...options, reuseCompleted: false, phase: "Taking your message into account" });
    }
    active.steering = null;
    return result;
  }

  async _acquireSpecialist(active, agentId) {
    if (!agentId || !this.agents) return null;
    while (!active.stopRequested && !active.shutdownRequested) {
      try {
        this.agents.beginRun(agentId, active.runId);
        return agentId;
      } catch (error) {
        if (error?.code !== "SPECIALIST_BUSY") throw error;
        const liveRunIds = [...this.activeRuns.values()].map((entry) => entry.runId).filter(Boolean);
        const holder = this.agents.get?.(agentId);
        if (holder?.status === "running" && (!holder.activeRunId || !liveRunIds.includes(holder.activeRunId))) {
          const released = this.agents.reconcileStaleRuns?.(liveRunIds) ?? [];
          if (released.some((entry) => entry.agentId === agentId)) continue;
        }
        await this._phase(active, `Waiting for specialist ${agentId} to finish its current run`);
        await new Promise((resolve) => {
          const list = this.specialistWaiters.get(agentId) ?? [];
          list.push(resolve);
          this.specialistWaiters.set(agentId, list);
        });
      }
    }
    return null;
  }

  _releaseSpecialist(agentId, runId) {
    if (!agentId || !this.agents) return;
    try { this.agents.endRun(agentId, runId); } catch {}
    const waiters = this.specialistWaiters.get(agentId);
    if (waiters?.length) {
      const next = waiters.shift();
      if (!waiters.length) this.specialistWaiters.delete(agentId);
      next();
    }
  }

  async _runOnce(active, prompt, { reuseCompleted = true, sessionId = active.runId, budget: budgetOverride = null, phase = "Working" } = {}) {
    const specialistId = active.task.input.metadata?.agentId ?? null;
    const lockedAgent = await this._acquireSpecialist(active, specialistId);
    if (specialistId && this.agents && !lockedAgent) return { status: "stopped" };
    if (active.isGeneral && this.runningWorkers >= this.maxConcurrentWorkers) await this._phase(active, "Waiting for an available agent");
    const release = await new Promise((resolve) => {
      this.workerQueue.push({ active, resolve, priority: this._priority(active), sequence: this.queueSequence++ });
      this._pumpWorkers();
    });
    if (!release) { this._releaseSpecialist(lockedAgent, active.runId); return { status: "stopped" }; }
    let result;
    const runRow = randomUUID();
    let opened = false;
    let notedAt = 0;
    const onProgress = () => {
      if (!opened || Date.now() - notedAt < 2_000) return;
      notedAt = Date.now();
      try { this.supervisor.runProgress(runRow); } catch {}
    };
    const maker = new StepMaker({ runId: runRow });
    active.maker = maker;
    const onEvents = (events) => {
      const observedUrl = extractBrowserUrl(events);
      if (observedUrl) active.browserUrl = observedUrl;
      const { done, running } = maker.add(events);
      const latest = running ?? done.at(-1);
      this._steps(active, done, latest && { text: latest.label, step: { id: latest.id, kind: latest.kind, startedAt: latest.startedAt, running: Boolean(running) }, model: maker.model });
      if (active.steering && !maker.isOpen(active.steering.waitFor)) this._steerStop(active);
    };
    let registeredBrowser = false;
    const registerBrowser = (cdpPort) => {
      if (!this.liveBrowserViewer || !Number.isInteger(cdpPort) || cdpPort <= 0) return;
      const info = this.liveBrowserViewer.registerTask(active.taskId, {
        cdpPort,
        targetLabel: active.task?.input?.metadata?.title ?? active.taskId,
      });
      registeredBrowser = true;
      active.liveViewUrl = info?.liveViewPath ?? `/api/assistant/tasks/${encodeURIComponent(active.taskId)}/browser-view`;
    };
    try {
      if (active.shutdownRequested || active.stopRequested) return { status: "stopped" };
      const budget = budgetOverride ?? this._remainingBudget(active, active.profile);
      active.run = await active.adapter.start({
        runId: active.runId,
        sessionId,
        prompt,
        reuseCompleted: reuseCompleted && !active.reuseBlocked,
        budget,
        onProgress,
        onEvents,
        onBrowserReady: ({ cdpPort } = {}) => registerBrowser(cdpPort),
      });
      if (!registeredBrowser && active.run?.cdpPort) {
        registerBrowser(active.run.cdpPort);
      }
      if (active.run.child?.pid) {
        this.supervisor.openRun({ runId: runRow, taskId: active.taskId, pid: active.run.child.pid, container: active.run.sandboxed ? active.run.containerName : null });
        opened = true;
      }
      if (active.shutdownRequested || active.stopRequested) await active.adapter.stop(active.run);
      if ((active.isGeneral || registeredBrowser) && !active.shutdownRequested && !active.stopRequested) await this._phase(active, phase);
      result = await active.run.completion;
      await waitForWorkerExit(active.run);
    } catch (error) {
      if (active.run) { await active.adapter.stop(active.run); await waitForWorkerExit(active.run); }
      throw error;
    } finally {
      if (registeredBrowser) {
        try { this.liveBrowserViewer?.unregisterTask(active.taskId); } catch {}
        active.liveViewUrl = null;
        if (active.lease && !active.stopRequested && !active.shutdownRequested) {
          try {
            this.supervisor.recordLive({
              taskId: active.taskId,
              runId: active.runId,
              fencingToken: active.lease.fencingToken,
              now: {
                text: active.lastPhaseText ?? phase,
                liveViewUrl: null,
                ...(active.browserUrl ? { browserUrl: active.browserUrl } : {}),
              },
            });
          } catch {}
        }
      }
      if (opened) { try { this.supervisor.endRun(runRow, result ? `${result.status}${result.code ? ` (${result.code})` : ""}` : "interrupted"); } catch {} }
      clearTimeout(active.nowTimer);
      active.nowTimer = null;
      active.pendingNow = null;
      active.run = null;
      release();
      this._releaseSpecialist(lockedAgent, active.runId);
    }
    if (result?.usage) {
      mergeUsage(active.usage, result.usage);
      if (active.isGeneral) await this._progress(active, { usage: { ...active.usage } }, "usage").catch(() => {});
    }
    if (active.isGeneral && result?.status === "budget_exceeded" && !active.wrappingUp && !active.stopRequested && !active.shutdownRequested) {
      return { ...result, text: (await this._wrapUp(active)) ?? result.text };
    }
    return result;
  }

  async _wrapUp(active) {
    active.wrappingUp = true;
    try {
      const request = active.task.input.metadata?.sourceRequest ?? active.task.input.prompt;
      const total = active.brief?.budget?.maxTotalTokens || 0;
      const allowance = { maxTotalTokens: Math.max(40_000, Math.round(total * 0.03)), maxCostUsd: 0, maxToolCalls: -1 };
      const summary = await this._runWorker(active, wrapUpPrompt({ request, brief: active.brief ?? workBrief(active.task.input.metadata ?? {}) }), { reuseCompleted: false, budget: allowance, phase: "Reached its budget; writing up what it finished and what is left" });
      return summary.status === "completed" || summary.status === "budget_exceeded" ? summary.text || null : null;
    } finally { active.wrappingUp = false; }
  }

  async _runWorkerWithRetry(active, prompt, options = {}) {
    const result = await this._runWorker(active, prompt, options);
    if (active.isGeneral || !TRANSIENT_WORKER_CODES.has(result?.code) || active.stopRequested || active.shutdownRequested) return result;
    this._steps(active, [{ kind: "restarted", label: "The worker stopped unexpectedly, so it is trying once more", code: result.code ?? null }]);
    return this._runWorker(active, `${prompt}\n\nA previous attempt at this task stopped unexpectedly. Check what is already in the workspace before continuing.`, { ...options, sessionId: `${active.runId}-retry` });
  }

  _progress(active, data, type) {
    return this.supervisor.recordProgress({ taskId: active.taskId, runId: active.runId, fencingToken: active.lease.fencingToken, type, data });
  }

  browserLiveState(taskId) {
    const active = this.activeRuns.get(taskId);
    const info = this.liveBrowserViewer?.getTaskInfo(taskId) ?? null;
    return {
      active: Boolean(info?.active),
      liveViewUrl: active?.liveViewUrl ?? (info?.active ? info.liveViewPath : null),
      browserUrl: active?.browserUrl ?? info?.url ?? null,
    };
  }

  _liveNow(active, now) {
    if (!now) return null;
    return {
      ...now,
      ...(active.liveViewUrl ? { liveViewUrl: active.liveViewUrl } : {}),
      ...(active.browserUrl ? { browserUrl: active.browserUrl } : {}),
    };
  }

  async _phase(active, text) {
    clearTimeout(active.nowTimer);
    active.nowTimer = null;
    active.pendingNow = null;
    active.nowAt = 0;
    active.lastPhaseText = text;
    this.supervisor.recordLive({ taskId: active.taskId, runId: active.runId, fencingToken: active.lease.fencingToken, now: this._liveNow(active, { text }) });
  }

  _steps(active, steps = [], now = null) {
    const at = new Date().toISOString();
    const stamped = steps.map((step) => ({ id: step.id ?? randomUUID(), startedAt: step.startedAt ?? at, endedAt: step.endedAt ?? at, ...step }));
    let line = null;
    if (now) {
      const wait = (active.nowAt ?? 0) + NOW_EVERY_MS - Date.now();
      if (wait <= 0) { clearTimeout(active.nowTimer); active.nowTimer = null; active.pendingNow = null; active.nowAt = Date.now(); line = now; }
      else {
        active.pendingNow = now;
        if (!active.nowTimer) {
          active.nowTimer = setTimeout(() => { active.nowTimer = null; if (active.pendingNow) this._steps(active, [], active.pendingNow); }, wait);
          active.nowTimer.unref?.();
        }
      }
    }
    if (!stamped.length && !line) return;
    try { this.supervisor.recordLive({ taskId: active.taskId, runId: active.runId, fencingToken: active.lease?.fencingToken, steps: stamped, now: this._liveNow(active, line) }); }
    catch (error) { if (!["STALE_FENCING_TOKEN", "INVALID_TASK_TRANSITION", "TASK_NOT_FOUND"].includes(error.code)) throw error; }
  }

  async _runBriefed(active, task) {
    const request = task.input.metadata.sourceRequest;
    active.brief = workBrief(task.input.metadata, this._appliedUpdates(task));
    const sharedPath = this._sharedPath(task);
    if (sharedPath) {
      await writeSharedFiles(sharedPath, {
        "BRIEF.md": renderBrief(active.brief),
        "CONTEXT.md": task.input.context ?? "",
        "REVIEW.md": renderReviews(active.reviews ?? [])
      });
    }
    return this._runWorker(active, executionPrompt({ request, brief: active.brief, sharedPath, files: this.files?.note(task) }), { phase: "Starting on the work" });
  }

  async _carryOn(active, task) {
    const request = task.input.metadata.sourceRequest;
    active.brief = workBrief(task.input.metadata, this._appliedUpdates(task));
    const stood = task.history.findLast((event) => ["input_needed", "held", "completed", "recovered", "interrupted"].includes(event.type))?.type;
    const asked = stood === "input_needed";
    const resting = stood === "held" || stood === "completed";
    if (asked || resting) active.askedAt = { reviews: active.reviews?.length ?? 0, round: active.round };
    const said = await this._takeInstructions(active);
    const prompt = continuationPrompt({ request, brief: active.brief, answers: asked ? said : [], instructions: asked || resting ? [] : said, cameBack: resting ? { after: stood, said } : null, files: this.files?.note(task) });
    return this._runWorker(active, prompt, { reuseCompleted: !asked && !resting && !said.length, phase: asked ? "Carrying on with your answer" : resting ? "Picking this work back up" : "Carrying on where it left off" });
  }

  _reviewRoots(task, workspacePath) {
    return [task.input.sharedWorkspace ? resolve(this.workspaceRoot, dirname(task.input.sharedWorkspace)) : workspacePath].filter(Boolean);
  }

  _sharedPath(task) {
    return task.input.sharedWorkspace ? resolve(this.workspaceRoot, relativePath(task.input.sharedWorkspace, "sharedWorkspace")) : null;
  }

  _restoreRunState(active, task) {
    active.usage = emptyUsage();
    active.round = 1;
    if (!active.isGeneral) return;
    const spent = task.history.findLast((event) => event.type === "usage")?.usage;
    if (spent) Object.assign(active.usage, spent);
    const reviews = task.history.filter((event) => event.type === "review");
    if (!reviews.length) return;
    active.reviews = reviews.map(({ round, verdict, intentMatch, summary, missing, feedback, progress, askPerson, unavailable }) => ({
      round, verdict, pass: verdict === "accept", intentMatch, summary, missing: missing ?? [], feedback: feedback ?? [], issues: verdict === "accept" ? [] : missing ?? [], progress, askPerson, unavailable
    }));
    active.round = Math.max(...reviews.map((event) => Number(event.round) || 1)) + 1;
    active.reuseBlocked = reviews.at(-1).verdict !== "accept";
  }

  async _execute(active) {
    const { taskId } = active;
    let lease;
    let runId;
    try {
      const task = await this.supervisor.getTask(taskId);
      if (task.status !== "queued") return task;
      const profile = this._profile(task.input.capability);
      active.task = task;
      active.profile = profile;
      active.isGeneral = profile.capability === "openclaw-general-v1";
      this._restoreRunState(active, task);
      await this._prepareTaskInput(taskId, profile, task.input);
      lease = await this.supervisor.leaseTask({ taskId, workerId: this.workerId });
      runId = randomUUID();
      active.lease = lease;
      active.runId = runId;
      await this.supervisor.startTask({ taskId, runId, fencingToken: lease.fencingToken });
      if (active.shutdownRequested) {
        await this.supervisor.requeueTask({ taskId, runId, fencingToken: lease.fencingToken, reason: "daemon-shutdown" });
        return this.supervisor.getTask(taskId);
      }
      const workspacePath = resolve(this.workspaceRoot, relativePath(task.input.workspace, "workspace"));
      const sessionDir = join(this.sessionRoot, taskId);
      ensurePrivateDirectorySync(sessionDir);
      const contextPath = profile.requireContext ? join(workspacePath, "CONTEXT.md") : null;
      active.adapter = await this.adapterFactory({ profile, task, workspacePath, sessionDir, contextPath });
      const artifactBefore = await this._artifactDigest(task, workspacePath);
      let result = active.isGeneral && task.history.some((event) => event.type === "started")
        ? await this._carryOn(active, task)
        : active.isGeneral && task.input.metadata?.briefed
          ? await this._runBriefed(active, task)
          : await this._runWorkerWithRetry(active, task.input.prompt, { phase: "Starting on the work" });
      if (active.shutdownRequested) return this.supervisor.getTask(taskId);
      if (result.status === "stopped") return await this.supervisor.getTask(taskId);
      const stoppedAtBudget = result.status === "budget_exceeded" && active.isGeneral && result.text;
      if (result.status !== "completed" && !stoppedAtBudget) throw codedError(result.code ?? "WORKER_ERROR", result.message ?? "The agent stopped before finishing");
      const exceeded = active.isGeneral ? null : exceededBudget(active.usage, profile.budget);
      if (exceeded) {
        throw codedError("WORKER_BUDGET_EXCEEDED", "The worker exceeded its reviewed task budget", { totalTokens: active.usage.budgetTokens, totalCost: active.usage.costUsd, toolCalls: active.usage.toolCalls });
      }
      let report = null;
      let review = null;
      if (active.isGeneral) {
        ({ result, report } = await this._finishGeneralResult(active, task, { ...result, stoppedAtBudget: Boolean(stoppedAtBudget) }, workspacePath));
      } else {
        ({ result, review } = await this._reviewArtifactResult(active, task, result, workspacePath, artifactBefore));
      }
      if (this.settlementDelayMs > 0) {
        await new Promise((resolve) => {
          active.releaseSettlement = resolve;
          active.settlementTimer = setTimeout(resolve, this.settlementDelayMs);
          active.settlementTimer.unref?.();
        });
        active.releaseSettlement = null;
        active.settlementTimer = null;
        if (active.shutdownRequested) return this.supervisor.getTask(taskId);
      }
      const receipts = report ? await this._materializeReportedDeliverables(task, report, workspacePath) : await this._materializeArtifacts(task, workspacePath);
      return await this.supervisor.completeTask({
        taskId,
        runId,
        fencingToken: lease.fencingToken,
        result: { text: report?.answer ?? result.text, report, review, usage: { ...active.usage }, profile: profile.capability },
        artifacts: receipts,
      });
    } catch (error) {
      if (error?.code === "STALE_FENCING_TOKEN" || !lease || !runId) return this.supervisor.getTask(taskId).catch(() => null);
      const question = error?.code === "NEEDS_INPUT" ? error.question : problemQuestion(error ?? {});
      this._steps(active, [{ kind: "asked", label: `Asked you: ${question}`.slice(0, 300) }]);
      return await this.supervisor.waitForInput({
        taskId, runId, fencingToken: lease.fencingToken, question,
        state: { answerSoFar: String(error?.answerSoFar ?? error?.heldAnswer ?? "").slice(0, 4_000), ...(error?.code === "NEEDS_INPUT" ? {} : { problem: error?.code ?? "WORKER_ERROR" }) }
      }).catch(() => this.supervisor.getTask(taskId));
    }
  }

  async _artifactDigest(task, workspacePath) {
    const sourcePath = task.input.artifact?.sourcePath;
    if (!sourcePath) return null;
    try {
      const workspace = await ScopedWorkspace.open(workspacePath);
      return createHash("sha256").update(await workspace.read(sourcePath)).digest("hex");
    } catch { return null; }
  }

  async _holdForAccount(active, wait, who) {
    const message = wait.reason === "cap" ? `Waiting for ${who}'s model: paying for ${wait.providerName} would go past the monthly cap.` : wait.until ? `Waiting for ${who}'s model: the ${wait.providerName} account is limited until ${clock(wait.until)}.` : `Waiting for ${who}'s model: the ${wait.providerName} account ${wait.reason === "none" ? "is not connected" : "needs a new sign-in"}.`;
    if (message !== active.holding) await this._phase(active, message.replace(/\.$/, ""));
    active.holding = message;
    active.controller = new AbortController();
    try { await abortableDelay(wait.until ? Math.max(1_000, Date.parse(wait.until) - Date.now() + 500) : 60_000, active.controller.signal); }
    catch { throw codedError("STALE_FENCING_TOKEN", "Task was stopped"); }
    finally { active.controller = null; }
  }

  _resolveReviewTier(task, report = null) {
    const explicit = task?.input?.metadata?.reviewTier;
    if (explicit === "none" || explicit === "light" || explicit === "deep") {
      return { tier: explicit, explicit: true };
    }
    const meta = task?.input?.metadata ?? {};
    const hasDeliverables = Boolean(report?.deliverables?.length || task?.input?.artifact);
    const hasQualityBar = Boolean(meta.qualityBar?.length || meta.successCriteria?.length);
    const longOutput = String(report?.answer ?? "").length > 6_000;
    if (hasDeliverables || hasQualityBar || longOutput) {
      return { tier: "deep", explicit: false };
    }
    return { tier: "light", explicit: false };
  }

  async _review(active, task, { request, brief, report, workspacePath, hostNotes = [], sessionEvents = [], tier = "light" }) {
    const round = active.round;
    await this.supervisor.beginVerification({ taskId: task.taskId, runId: active.runId, fencingToken: active.lease.fencingToken, round });
    if (active.isGeneral) await this._phase(active, round > 1 ? `Checking the revised result (round ${round})` : "Checking the result against the brief");
    let review;
    for (let attempt = 0; ; attempt++) {
      try {
        const livePersonal = this.readPersonalMemory
          ? (() => { try { return String(this.readPersonalMemory(task) ?? ""); } catch { return ""; } })()
          : "";
        review = await this.reviewer({
          taskId: task.taskId,
          request,
          literalRequest: task.input.metadata?.literalAsk || request,
          originConversation: task.input.metadata?.originConversation || "",
          brief,
          report,
          round,
          tier,
          previousReviews: active.reviews,
          hostNotes,
          personal: livePersonal || (task.input.metadata?.reviewerMemory ?? ""),
          ...(this.models ? { spec: this.models.forReview(task, active.adapter?.model) } : {}),
          delivered: task.result?.report?.answer ?? task.result?.text ?? null,
          localRoots: this._reviewRoots(task, workspacePath),
          sessionEvents,
          workspacePath
        });
        review = { ...normalizeReviewShape(review), round, tier };
        break;
      } catch (error) {
        if (active.stopRequested || active.shutdownRequested) throw codedError("STALE_FENCING_TOKEN", "Task was stopped");
        if (error.wait) {
          attempt--;
          await this._holdForAccount(active, error.wait, "the review");
          continue;
        }
        if (attempt >= this.reviewHoldMs.length) {
          throw codedError("QUALITY_REVIEW_UNAVAILABLE", "The agent finished, but KenWise's quality check could not run, so the result was held back instead of delivered unchecked.", { heldAnswer: String(report.answer ?? "").slice(0, 6_000), cause: error.message });
        }
        await this._phase(active, "The quality check is unavailable; holding the result and trying again");
        active.controller = new AbortController();
        try { await abortableDelay(this.reviewHoldMs[attempt], active.controller.signal); }
        catch { throw codedError("STALE_FENCING_TOKEN", "Task was stopped"); }
        finally { active.controller = null; }
      }
    }
    active.reviews.push(review);
    await this._progress(active, { round, tier, verdict: review.verdict, intentMatch: review.intentMatch ?? null, summary: review.summary, missing: review.missing, feedback: review.feedback, progress: review.progress ?? null, askPerson: review.askPerson || null, unavailable: Boolean(review.unavailable) }, "review");
    if (!review.unavailable) this._steps(active, [{ kind: "reviewed", label: review.verdict === "accept" ? "The review accepted it" : `The review sent it back${review.summary ? `: ${review.summary}` : ""}`.slice(0, 300), round, accepted: review.verdict === "accept" }]);
    const sharedPath = this._sharedPath(task);
    if (sharedPath) await writeSharedFiles(sharedPath, { "REVIEW.md": renderReviews(active.reviews) }).catch(() => {});
    else if (workspacePath) await writeArtifact(workspacePath, "REVIEW.md", Buffer.from(renderReviews(active.reviews))).catch(() => {});
    return review;
  }

  async _sendBack(active, task) {
    active.round += 1;
    await this.supervisor.resumeAfterReview({ taskId: task.taskId, runId: active.runId, fencingToken: active.lease.fencingToken, round: active.round });
  }

  _budgetSpent(active) {
    const budget = active.isGeneral
      ? { maxTotalTokens: active.brief?.budget?.maxTotalTokens ?? 0, maxCostUsd: 0, maxToolCalls: -1 }
      : active.profile.budget;
    return Boolean(exceededBudget(active.usage, budget));
  }

  async _reviewArtifactResult(active, task, initial, workspacePath, artifactBefore) {
    if (!this.reviewer || !task.input.artifact) return { result: initial, review: null };
    const profile = active.profile;
    const brief = task.input.brief ?? {
      intent: task.input.metadata?.title ?? task.input.prompt,
      goal: task.input.prompt,
      successCriteria: task.input.metadata?.successCriteria ?? [],
      qualityBar: task.input.metadata?.qualityBar ?? []
    };
    active.reviews = [];
    active.maxRounds = Math.max(1, profile.review?.maxRounds ?? 1);
    const request = task.input.metadata?.sourceRequest ?? task.input.prompt;
    let result = initial;
    let digestBefore = artifactBefore;
    let review = null;
    for (;;) {
      const hostNotes = [];
      let contents = "";
      try {
        contents = await (await ScopedWorkspace.open(workspacePath)).read(task.input.artifact.sourcePath);
        const digest = createHash("sha256").update(contents).digest("hex");
        if (digest === digestBefore) hostNotes.push(`The deliverable ${task.input.artifact.sourcePath} was not written or changed in this round.`);
        digestBefore = digest;
      } catch { hostNotes.push(`The required deliverable ${task.input.artifact.sourcePath} does not exist.`); }
      review = await this._review(active, task, {
        request, brief, workspacePath, hostNotes,
        report: { goal: brief.goal, outcome: contents ? "completed" : "blocked", answer: contents.slice(0, 12_000) || result.text || "", evidence: [], deliverables: [{ path: task.input.artifact.sourcePath, title: "Deliverable" }], checks: [], limitations: [] }
      });
      if (review.pass && contents) break;
      if (active.round >= active.maxRounds || active.stopRequested || active.shutdownRequested) {
        if (!contents) throw codedError("DELIVERABLE_MISSING", "The worker did not produce its deliverable");
        if (!review.pass) throw codedError("QUALITY_NOT_REACHED", `KenWise's review did not accept the result: ${review.summary || review.missing.join("; ")}`.slice(0, 500));
        break;
      }
      await this._sendBack(active, task);
      result = await this._runWorkerWithRetry(active, [
        task.input.prompt,
        `KenWise reviewed your deliverable ${task.input.artifact.sourcePath} and it is not ready yet (round ${active.round - 1} of ${active.maxRounds}). REVIEW.md in your workspace has the details.`,
        review.missing.length ? `Missing:\n${review.missing.map((item) => `- ${item}`).join("\n")}` : "",
        review.feedback.length ? `What to change:\n${review.feedback.map((item) => `- ${item}`).join("\n")}` : "",
        "Revise the deliverable in place, keep what is already good, and check the finished file again."
      ].filter(Boolean).join("\n\n"), { sessionId: `${active.runId}-r${active.round}` });
      if (result.status !== "completed") throw codedError(result.code ?? "WORKER_ERROR", result.message ?? "The revision run failed");
    }
    return { result, review };
  }

  _transcriptEvents(taskId) {
    try { return readTranscript({ homeDir: this._home(taskId), sessionId: taskId }).events; }
    catch { return []; }
  }

  async _inspectDeliverables(report, workspacePath) {
    const checks = [];
    const root = await realpath(workspacePath);
    const fromGoalRoot = `tasks/${basename(workspacePath)}/`;
    for (const item of report.deliverables) {
      if (item.path.startsWith(fromGoalRoot)) item.path = item.path.slice(fromGoalRoot.length);
      try {
        const path = resolve(workspacePath, item.path);
        const actual = await realpath(path);
        if (actual === root || /(?:^|\/)(?:\.env(?:\..*)?|\.ssh|[^/]*(?:secret|credential)[^/]*)(?:\/|$)|\.(?:pem|key|p12)$/i.test(actual)) throw new Error("not a reviewable deliverable");
        const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size > 20_000_000) throw new Error("not a file under 20 MB");
          const downloadable = inside(root, actual);
          checks.push({ path: item.path, verified: true, downloadable, bytes: info.size, ...(downloadable ? { sha256: createHash("sha256").update(await handle.readFile()).digest("hex") } : { existenceOnly: true }) });
        } finally { await handle.close(); }
      } catch (error) { checks.push({ path: item.path, verified: false, reason: error.code === "ENOENT" ? "File does not exist" : "File could not be verified in this task workspace" }); }
    }
    return checks;
  }

  async _finishGeneralResult(active, task, initial, workspacePath) {
    const request = task.input.metadata?.sourceRequest ?? "";
    active.brief ??= workBrief(task.input.metadata ?? {});
    active.reviews ??= [];
    active.askedAt ??= { reviews: 0, round: 1 };
    const sharedPath = this._sharedPath(task);
    let result = initial;
    let best = null;
    let formatFixUsed = false;
    let stopReason = initial.stoppedAtBudget ? "budget" : null;
    const followUp = async (prompt) => {
      const next = await this._runWorker(active, prompt, { reuseCompleted: false, phase: "Taking your new message into account" });
      if (active.shutdownRequested || active.stopRequested) throw codedError("STALE_FENCING_TOKEN", "Task was stopped");
      if (next.status === "budget_exceeded" && next.text) stopReason = "budget";
      else if (next.status !== "completed") throw codedError(next.code ?? "WORKER_ERROR", next.message ?? "The agent stopped before finishing");
      return next;
    };
    for (;;) {
      const instructions = stopReason ? [] : await this._takeInstructions(active);
      if (instructions.length) {
        result = await followUp(continuationPrompt({ request, brief: active.brief, instructions }));
        continue;
      }
      let report = null;
      try { report = validateOpenClawTaskReport(result.text, { ...task.input.metadata?.verification, strictEvidence: false }); }
      catch (error) { if (error.code !== "TASK_REPORT_INVALID") throw error; }
      if (report?.outcome === "needs_input") {
        if (active.stopRequested || active.shutdownRequested) throw codedError("STALE_FENCING_TOKEN", "Task was stopped");
        throw codedError("NEEDS_INPUT", report.question, { question: report.question, answerSoFar: report.answer });
      }
      if (!report) {
        if (formatFixUsed || stopReason || active.stopRequested || active.shutdownRequested) break;
        formatFixUsed = true;
        const repaired = await this._runWorker(active, revisionPrompt({ request, brief: active.brief, formatOnly: true, round: active.round, sharedPath }), { reuseCompleted: false, phase: "Restating its result in the form KenWise reads" });
        if (active.shutdownRequested || active.stopRequested) throw codedError("STALE_FENCING_TOKEN", "Task was stopped");
        if (repaired.status === "budget_exceeded") stopReason = "budget";
        else if (repaired.status !== "completed") break;
        result = repaired;
        continue;
      }
      const deliverables = await this._inspectDeliverables(report, workspacePath);
      const hostNotes = [...report.verification.issues, ...deliverables.filter((item) => !item.verified).map((item) => `Declared deliverable ${item.path}: ${item.reason}.`)];
      const { tier: reviewTier, explicit: explicitTier } = this._resolveReviewTier(task, report);
      let review = null;
      if (report.outcome !== "blocked" && reviewTier !== "none") {
        review = await this._review(active, task, {
          request, brief: active.brief, report, workspacePath, hostNotes, tier: reviewTier,
          sessionEvents: this._transcriptEvents(task.taskId)
        });
      }
      const missingFiles = deliverables.filter((item) => !item.verified).map((item) => `Declared deliverable ${item.path}: ${item.reason}.`);
      const unresolved = [...new Set([...(review ? (review.pass ? [] : [...review.missing, ...review.feedback]) : report.verification.issues), ...missingFiles])];
      report.verification = {
        ...report.verification, deliverables, hostNotes,
        qualityGate: review ?? {
          pass: !hostNotes.length,
          skipped: true,
          tier: reviewTier,
          issues: hostNotes,
          caveats: [],
          summary: report.outcome === "blocked" ? "Blocked results are delivered as reported." : "Fast-path task delivered without review."
        },
        reviews: active.reviews.map(({ round, tier, verdict, intentMatch, summary, missing, feedback, unavailable }) => ({ round, tier: tier ?? reviewTier, verdict, intentMatch: intentMatch ?? null, summary, missing, feedback, unavailable: Boolean(unavailable) })),
        repairCount: active.round - 1
      };
      best = { result, report, issues: unresolved };
      if (!unresolved.length || report.outcome === "blocked") {
        if (!stopReason && await this._hasPendingInstructions(active)) continue;
        break;
      }
      if (stopReason || this._budgetSpent(active)) {
        stopReason ??= "budget";
        break;
      }
      if (active.stopRequested || active.shutdownRequested) throw codedError("STALE_FENCING_TOKEN", "Task was stopped");
      const question = this._stuckQuestion(active, review, unresolved, { tier: reviewTier, explicit: explicitTier });
      if (question) throw codedError("NEEDS_INPUT", question, { question, answerSoFar: report.answer });
      await this._sendBack(active, task);
      const revised = await this._runWorker(active, revisionPrompt({ request, brief: active.brief, review: review ?? { missing: hostNotes }, round: active.round - 1, sharedPath }), { reuseCompleted: false, phase: "Revising its work from the review" });
      if (active.shutdownRequested || active.stopRequested) throw codedError("STALE_FENCING_TOKEN", "Task was stopped");
      if (revised.status === "budget_exceeded" && revised.text) { stopReason = "budget"; result = revised; continue; }
      if (revised.status !== "completed") {
        best.issues.push(`The revision round did not finish: ${revised.message ?? revised.status}.`);
        break;
      }
      result = revised;
    }
    if (!best) throw codedError("TASK_REPORT_INVALID", "The worker could not produce a usable task report after one correction.");
    const { report } = best;
    if (stopReason === "budget") best.issues.push("KenWise stopped this task because it reached its budget.");
    if (best.issues.length && report.outcome === "completed") report.outcome = "partial";
    report.verification.unresolvedIssues = best.issues;
    report.verification.stopReason = best.issues.length ? stopReason ?? "unfinished" : null;
    report.limitations = [...new Set([...report.limitations, ...(report.verification.qualityGate.caveats ?? []), ...best.issues])].slice(0, 14);
    return best;
  }

  _stuckQuestion(active, review, unresolved, { tier = "light", explicit = false } = {}) {
    if (review?.askPerson) return review.askPerson;
    const since = active.reviews.slice(active.askedAt.reviews);
    const key = JSON.stringify(unresolved);
    const unchanged = active.lastUnresolved === key;
    active.lastUnresolved = key;
    const stalled = unchanged || (since.length >= 2 && since.slice(-2).every((item) => item.progress === "stalled"));
    const maxRevisions = tier === "light"
      ? REVIEW_TIER_MAX_REVISIONS.light
      : explicit ? REVIEW_TIER_MAX_REVISIONS.deep : ROUNDS_BEFORE_ASKING;
    if (!stalled && active.round - active.askedAt.round < maxRevisions) return null;
    const open = unresolved.slice(0, 3).join("; ").slice(0, 400);
    return `I've gone back and forth with the agent and it isn't getting closer on: ${open}. Should I deliver it without those, or is there something that would help?`;
  }

  async _materializeReportedDeliverables(task, report, workspacePath) {
    const receipts = [];
    for (const [index, item] of report.deliverables.entries()) {
      const checked = report.verification.deliverables.find((check) => check.path === item.path);
      if (!checked?.verified || !checked.downloadable) continue;
      const contents = await readFile(resolve(workspacePath, item.path));
      if (createHash("sha256").update(contents).digest("hex") !== checked.sha256) {
        report.outcome = "partial";
        report.limitations.push(`Deliverable ${item.path} changed after verification.`);
        continue;
      }
      const relativeName = `${task.taskId}/${index + 1}-${basename(item.path)}`;
      await writeArtifact(this.supervisor.artifactRoot, relativeName, contents);
      receipts.push({ artifactId: randomUUID(), title: item.title || basename(item.path), relativePath: relativeName, sha256: checked.sha256, bytes: contents.length });
    }
    return receipts;
  }

  async _materializeArtifacts(task, workspacePath = resolve(this.workspaceRoot, relativePath(task.input.workspace, "workspace"))) {
    const spec = task.input.artifact;
    if (!spec) return [];
    const workspace = await ScopedWorkspace.open(workspacePath);
    const contents = Buffer.from(await workspace.read(spec.sourcePath));
    const relativeName = `${task.taskId}/${spec.relativePath ?? basename(spec.sourcePath)}`;
    relativePath(relativeName, "artifact destination");
    await writeArtifact(this.supervisor.artifactRoot, relativeName, contents);
    return [{ artifactId: randomUUID(), relativePath: relativeName, sha256: createHash("sha256").update(contents).digest("hex"), bytes: contents.byteLength }];
  }
}

export default AssistantWorkerService;
