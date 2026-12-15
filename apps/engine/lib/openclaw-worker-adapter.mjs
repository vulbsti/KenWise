import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, watch } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, sep } from "node:path";
import { currentFallbackModel, currentRoutes, modelSettings } from "./ev-model.mjs";
import { FORWARDER } from "./model-relay.mjs";
import { ensurePrivateDirectorySync } from "./file-permissions.mjs";
import { readTranscript } from "./openclaw-transcript.mjs";
import { TailBuffer, addCallUsage, emptyUsage, exceededBudget, publicUsage, writeDiagnosticsLog } from "./worker-usage.mjs";
import { containerCli, containerProblem, discoverContainerRuntime, isPodman, mountArgs } from "./place.mjs";

const containerRuntime = () => discoverContainerRuntime();
const containers = () => containerCli();

function containerSpawnEnv(baseEnv = process.env, hostEnv = null) {
  const resolved = hostEnv ?? containerRuntime().hostEnv ?? {};
  const env = { ...baseEnv, ...resolved };
  if (resolved.DOCKER_HOST) delete env.DOCKER_CONTEXT;
  return env;
}

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const OPENCLAW_TURN_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_INIT_ARGS = Object.freeze(["--init"]);
const DEFAULT_SECURITY_ARGS = Object.freeze(["--security-opt", "no-new-privileges"]);
const runtimeProbeCache = new Map();
const RELAY_PORT_IN_CONTAINER = 4319;

export function workerModel(env = process.env) {
  if (env.EV_OPENCLAW_MODEL || env.EV_MODEL) {
    return modelSettings(env, env.EV_OPENCLAW_MODEL || env.EV_MODEL);
  }
  const connected = currentRoutes().fallback?.() ?? currentFallbackModel();
  if (connected) return connected;
  return modelSettings(env);
}

function probeRun(cli, args, hostEnv = null) {
  return new Promise((resolve) => {
    const child = spawn(cli, args, { env: containerSpawnEnv(process.env, hostEnv), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve({ ok: false, stderr: "timeout" }); }, 5_000);
    timer.unref?.();
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ ok: false, stderr: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, stderr: stderr.trim() }); });
  });
}

// Probe strongest working container isolation flags once per (cli, image).
// Fixes Ubuntu Core 24 / snap Docker where `--init` + `--security-opt no-new-privileges`
// fails with `exec /sbin/docker-init: operation not permitted` (exit 255) by preferring
// dropping `--init` first while preserving `no-new-privileges` and `--cap-drop ALL`.
export async function probeContainerRuntime(cli, image, { runner = probeRun, uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000, hostEnv = null } = {}) {
  const effectiveHostEnv = hostEnv ?? (runner === probeRun ? (containerRuntime().cli === cli ? containerRuntime().hostEnv : {}) : {});
  const key = `${cli}\0${image}\0${effectiveHostEnv?.DOCKER_HOST ?? ""}`;
  if (runner === probeRun && runtimeProbeCache.has(key)) return runtimeProbeCache.get(key);
  const base = ["run", "--rm", "--user", `${uid}:${gid}`, ...(isPodman(cli) ? ["--userns=keep-id"] : []), "--cap-drop", "ALL"];
  const candidates = [
    { profile: "strict", initArgs: [...DEFAULT_INIT_ARGS], securityArgs: [...DEFAULT_SECURITY_ARGS] },
    { profile: "no-init", initArgs: [], securityArgs: [...DEFAULT_SECURITY_ARGS] },
    { profile: "no-nnp", initArgs: [...DEFAULT_INIT_ARGS], securityArgs: [] },
    { profile: "cap-drop-only", initArgs: [], securityArgs: [] },
  ];
  let lastStderr = "";
  for (const candidate of candidates) {
    const runArgs = [...base, ...candidate.initArgs, ...candidate.securityArgs, image, "true"];
    const res = runner === probeRun ? await runner(cli, runArgs, effectiveHostEnv) : await runner(cli, runArgs);
    if (res.ok) {
      const result = { ok: true, ...candidate, error: null };
      if (runner === probeRun) runtimeProbeCache.set(key, result);
      return result;
    }
    lastStderr = res.stderr || lastStderr;
  }
  const failed = {
    ok: false,
    profile: null,
    initArgs: [...DEFAULT_INIT_ARGS],
    securityArgs: [...DEFAULT_SECURITY_ARGS],
    error: `Container launch probe failed for "${cli}" image "${image}": ${lastStderr || "non-zero exit"}. Check Docker/Podman daemon permissions and image availability.`,
  };
  if (runner === probeRun) runtimeProbeCache.set(key, failed);
  return failed;
}

export async function probeSecurityArgs(cli, image, options = {}) {
  const probed = await probeContainerRuntime(cli, image, options);
  return probed.securityArgs;
}

export function workerAccountWait(model = null, taskId = null) {
  const explicit = Boolean(model);
  const target = model ?? workerModel();
  const options = { sameApi: true, subject: taskId ? `work:${taskId}` : null };
  try { currentRoutes().pick(target, "AGENT_MODEL_UNAVAILABLE", options); return null; }
  catch (error) {
    if (error.wait?.reason === "none" && !explicit && !process.env.EV_OPENCLAW_MODEL && !process.env.EV_MODEL) {
      const other = currentFallbackModel();
      if (other && `${other.provider}/${other.id}` !== `${target.provider}/${target.id}`) {
        try { currentRoutes().pick(other, "AGENT_MODEL_UNAVAILABLE", options); return null; }
        catch (fallbackError) { return fallbackError.wait ?? null; }
      }
    }
    return error.wait ?? null;
  }
}

const IMAGE_SEARCH_PLUGIN = "/usr/local/lib/node_modules/@openclaw/duckduckgo-plugin";
export function searchPluginPath(sandbox, env = process.env) {
  if (sandbox) return IMAGE_SEARCH_PLUGIN;
  const path = env.EV_OPENCLAW_SEARCH_PLUGIN;
  return path && existsSync(path) ? path : null;
}

function stableSessionHeader(taskId) {
  const hex = createHash("sha256").update(taskId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function deterministicCdpPort(taskId) {
  return 26000 + (createHash("sha256").update(`cdp:${taskId}`).digest().readUInt16BE(0) % 16000);
}

function tryBindLoopback(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref?.();
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => {
      const actual = server.address()?.port ?? null;
      server.close(() => resolve(actual));
    });
  });
}

export async function allocateCdpPort(taskId) {
  const gatewayPort = 24000 + (createHash("sha256").update(`browser:${taskId}`).digest().readUInt16BE(0) % 18000);
  const preferred = deterministicCdpPort(taskId);
  if (preferred !== gatewayPort) {
    const bound = await tryBindLoopback(preferred);
    if (bound) return bound;
  }
  const fallback = await tryBindLoopback(0);
  if (fallback) return fallback;
  return preferred !== gatewayPort ? preferred : preferred + 1;
}

export function openClawTaskConfig({ taskId, workspacePath, searchPlugin = null, relay, model = workerModel(), cdpPort = null, browserProfileDir = null }) {
  const primary = `${model.provider}/${model.id}`;
  const port = 24000 + (createHash("sha256").update(`browser:${taskId}`).digest().readUInt16BE(0) % 18000);
  const providerHeaders = {
    "User-Agent": "ev-openclaw-prototype/0.1",
    ...(model.provider === "opencode" || model.provider === "opencode-go" ? { "x-opencode-session": stableSessionHeader(taskId) } : {}),
  };
  return {
    gateway: { port },
    browser: {
      enabled: true,
      headless: true,
      noSandbox: true,
      ...(cdpPort ? { remoteDebuggingPort: cdpPort } : {}),
      ...(browserProfileDir ? { userDataDir: browserProfileDir } : {}),
    },
    tools: { deny: ["sessions_spawn"], ...(searchPlugin ? { web: { search: { provider: "duckduckgo" } } } : {}) },
    ...(searchPlugin ? { plugins: { load: { paths: [searchPlugin] }, entries: { duckduckgo: { enabled: true } }, allow: ["duckduckgo"] } } : {}),
    agents: {
      defaults: {
        workspace: workspacePath,
        contextPruning: { mode: "cache-ttl", ttl: "5m" },
        compaction: { midTurnPrecheck: { enabled: true } },
        model: { primary }
      },
      entries: { "ev-worker": { workspace: workspacePath, model: { primary } } }
    },
    models: {
      mode: "merge",
      providers: {
        [model.provider]: {
          baseUrl: relay.baseUrl,
          apiKey: relay.token,
          api: model.api,
          headers: providerHeaders,
          models: [{ id: model.id, name: model.name ?? model.id, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 272000, maxTokens: 16000, ...(model.api.startsWith("openai") ? { compat: { supportsPromptCacheKey: true } } : {}) }]
        }
      }
    }
  };
}

export function parseOpenClawOutput(stdout, model = workerModel()) {
  let envelope;
  try { envelope = JSON.parse(stdout); }
  catch { return { status: "failed", code: "OPENCLAW_OUTPUT_INVALID", message: "OpenClaw did not return JSON" }; }
  const text = Array.isArray(envelope.payloads)
    ? envelope.payloads.map((payload) => payload?.text).filter((value) => typeof value === "string" && value.trim()).join("\n\n").trim()
    : "";
  if (!text) return { status: "failed", code: "OPENCLAW_EMPTY_RESULT", message: "OpenClaw returned no answer" };
  if (/^[45]\d\d\s|^error:/i.test(text) || envelope.meta?.aborted) {
    return { status: "failed", code: "OPENCLAW_PROVIDER_ERROR", message: text.slice(0, 500) };
  }
  const actual = envelope.meta?.agentMeta ?? {};
  if (actual.provider !== model.provider || actual.model !== model.id) {
    return { status: "failed", code: "OPENCLAW_MODEL_MISMATCH", message: "OpenClaw did not use the selected model" };
  }
  return { status: "completed", text, usage: actual.usage ?? null, events: [] };
}

function completedResult(events, model) {
  for (const event of [...events].reverse()) {
    const message = event?.message;
    if (event?.type !== "message" || message?.role !== "assistant" || message.stopReason !== "stop") continue;
    const answer = message.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
    if (!answer) continue;
    return parseOpenClawOutput(JSON.stringify({ payloads: [{ text: answer }], meta: { agentMeta: { provider: message.provider, model: message.model, usage: message.usage } } }), model);
  }
  return null;
}

function accumulateUsage(events, state) {
  for (const event of events) {
    const message = event?.message;
    if (event?.type !== "message" || message?.role !== "assistant") continue;
    addCallUsage(state.usage, message.usage);
    state.usage.toolCalls += (message.content ?? []).filter((part) => part.type === "toolCall").length;
    const text = message.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
    if (text) state.lastText = text;
  }
}

export function openClawCommand({
  executable, args, sandbox, workspacePath, sessionDir, homeDir, runId, taskId,
  relaySocket = null, files = null, cli = containers(),
  initArgs = DEFAULT_INIT_ARGS, securityArgs = DEFAULT_SECURITY_ARGS,
  containerName = `kenwise-openclaw-${runId.slice(0, 12)}`
}) {
  if (!sandbox) return { command: executable, args };
  const ownPaths = [sandbox.mountRoot, homeDir, ...(sandbox.specialistDir ? [sandbox.specialistDir] : [])];
  if (sandbox.browserProfileDir && !ownPaths.some((root) => sandbox.browserProfileDir === root || sandbox.browserProfileDir.startsWith(`${root}${sep}`))) {
    ownPaths.push(sandbox.browserProfileDir);
  }
  const own = [...new Set(ownPaths)].flatMap((path) => ["-v", `${path}:${path}`]);
  const forwarder = join(sessionDir, "relay-forward.mjs");
  const relay = relaySocket ? ["-v", `${relaySocket}:${relaySocket}`] : [];
  let portArgs = [];
  if (sandbox.cdpPort !== undefined && sandbox.cdpPort !== null) {
    const port = Number(sandbox.cdpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw Object.assign(new Error(`Invalid sandbox cdpPort: ${sandbox.cdpPort}`), { code: "INVALID_CDP_PORT" });
    }
    portArgs = ["-p", `127.0.0.1:${port}:${port}`];
  }
  const command = relaySocket
    ? ["sh", "-c", 'node "$1" "$2" "$3" & shift 3; exec "$@"', "kenwise-agent", forwarder, relaySocket, String(RELAY_PORT_IN_CONTAINER), executable, ...args]
    : [executable, ...args];
  return {
    command: cli,
    args: [
      "run", "--rm", ...initArgs, "--name", containerName, "--label", "kenwise.managed=true", "--label", `ev.task=${taskId}`,
      "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, ...(isPodman(cli) ? ["--userns=keep-id"] : []),
      "--cpus", String(sandbox.cpus ?? 2), "--memory", sandbox.memory ?? "4g", "--pids-limit", "1024", "--shm-size", "1g",
      ...securityArgs, "--cap-drop", "ALL", ...portArgs,
      ...mountArgs(files ?? {}, cli), ...own, ...relay, "-v", `${sessionDir}:${sessionDir}:ro`, "-w", workspacePath,
      "-e", `HOME=${homeDir}`, "-e", "OPENCLAW_CONFIG_PATH",
      sandbox.image, ...command
    ]
  };
}

export function removeTaskContainers(taskId) {
  const runtime = containerRuntime();
  const env = containerSpawnEnv(process.env, runtime.hostEnv);
  return new Promise((resolve) => {
    const list = spawn(runtime.cli, ["ps", "-aq", "--filter", `label=ev.task=${taskId}`], { env, stdio: ["ignore", "pipe", "ignore"] });
    let ids = "";
    list.stdout.on("data", (chunk) => { ids += chunk; });
    list.on("error", () => resolve());
    list.on("close", () => {
      const found = ids.split(/\s+/).filter(Boolean);
      if (!found.length) return resolve();
      spawn(runtime.cli, ["rm", "-f", ...found], { env, stdio: "ignore" }).on("close", () => resolve()).on("error", () => resolve());
    });
  });
}

function terminate(run, signal = "SIGTERM") {
  if (!run.child || run.child.exitCode !== null || run.child.signalCode !== null) return;
  if (run.sandboxed && signal === "SIGKILL") {
    const cli = run.containerCli || containers();
    const env = containerSpawnEnv(process.env, run.containerHostEnv);
    spawn(cli, ["rm", "-f", run.containerName], { env, stdio: "ignore" }).on("error", () => {});
  }
  try {
    if (process.platform !== "win32" && run.child.pid) process.kill(-run.child.pid, signal);
    else run.child.kill(signal);
  } catch {}
}

function commandLine(pid) {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch {}
  try { return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null; } catch { return null; }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

export async function stopLeftoverRun({ taskId, pid, container }) {
  if (container) {
    const runtime = containerRuntime();
    const env = containerSpawnEnv(process.env, runtime.hostEnv);
    await new Promise((resolve) => spawn(runtime.cli, ["rm", "-f", container], { env, stdio: "ignore" }).on("close", resolve).on("error", resolve));
  }
  if (!pid || !commandLine(pid)?.includes(taskId)) return;
  for (const target of [-pid, pid]) { try { process.kill(target, "SIGKILL"); } catch {} }
  for (let waited = 0; alive(pid) && waited < 5_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
}

function workerEnvironment(configPath, homeDir, containerHostEnv = null) {
  const allowed = ["PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];
  const env = {
    ...Object.fromEntries(allowed.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    HOME: homeDir,
    OPENCLAW_CONFIG_PATH: configPath
  };
  if (containerHostEnv && typeof containerHostEnv === "object") {
    for (const [key, value] of Object.entries(containerHostEnv)) {
      if (value === undefined || value === null) delete env[key];
      else env[key] = value;
    }
    if (containerHostEnv.DOCKER_HOST) delete env.DOCKER_CONTEXT;
  }
  return env;
}

export class OpenClawWorkerAdapter {
  constructor({ taskId, workspacePath, sessionDir, homeDir, stallMs = 600_000, executable = "openclaw", sandbox = null, relay = null, model = workerModel(), browserProfileDir = null, cdpPort = null }) {
    this.taskId = taskId;
    this.model = model;
    this.relay = relay;
    this.homeDir = homeDir;
    this.sandbox = sandbox;
    this.workspacePath = workspacePath;
    this.sessionDir = sessionDir;
    this.stallMs = stallMs;
    this.executable = executable;
    this.browserProfileDir = browserProfileDir ?? sandbox?.browserProfileDir ?? (sandbox?.specialistDir ? join(sandbox.specialistDir, "browser-profile") : null);
    this.cdpPort = cdpPort ?? sandbox?.cdpPort ?? null;
  }

  async start({ runId, prompt, reuseCompleted = true, budget = null, onUsage = null, onProgress = null, onEvents = null, onBrowserReady = null }) {
    const transcript = (afterSeq) => readTranscript({ homeDir: this.homeDir, sessionId: this.taskId, afterSeq });
    const earlier = transcript(0);
    if (reuseCompleted && earlier.events.length) {
      const prior = completedResult(earlier.events, this.model);
      if (prior?.status === "completed") return { runId, completion: Promise.resolve(prior) };
    }
    if (!this.relay) return { runId, completion: Promise.resolve({ status: "failed", code: "MODEL_RELAY_MISSING", message: "KenWise's model relay is not running, so the agent cannot reach a model" }) };
    const files = this.sandbox?.files?.() ?? null;
    let initArgs = DEFAULT_INIT_ARGS;
    let securityArgs = DEFAULT_SECURITY_ARGS;
    let runtime = null;
    if (this.sandbox) {
      runtime = containerRuntime();
      const problem = await containerProblem(runtime.cli, this.sandbox.image);
      if (problem) return { runId, completion: Promise.resolve({ status: "failed", code: "CONTAINER_RUNTIME_MISSING", message: problem }) };
      try { mountArgs(files ?? {}, runtime.cli); }
      catch (error) { return { runId, completion: Promise.resolve({ status: "failed", code: error.code ?? "UNSAFE_PATH", message: error.message }) }; }
      const probe = await probeContainerRuntime(runtime.cli, this.sandbox.image, { hostEnv: runtime.hostEnv });
      if (!probe.ok) return { runId, completion: Promise.resolve({ status: "failed", code: "CONTAINER_LAUNCH_FAILED", message: probe.error }) };
      initArgs = probe.initArgs;
      securityArgs = probe.securityArgs;
    }
    ensurePrivateDirectorySync(this.sessionDir);
    if (this.browserProfileDir) ensurePrivateDirectorySync(this.browserProfileDir);
    const cdpPort = this.cdpPort ?? await allocateCdpPort(this.taskId);
    const grant = await this.relay.grant({ taskId: this.taskId, model: this.model, socket: Boolean(this.sandbox) });
    const configPath = join(this.sessionDir, "openclaw-task-config.json");
    const relay = { token: grant.token, baseUrl: grant.socket ? `http://127.0.0.1:${RELAY_PORT_IN_CONTAINER}/relay` : grant.baseUrl };
    await writeFile(configPath, JSON.stringify(openClawTaskConfig({
      taskId: this.taskId,
      workspacePath: this.workspacePath,
      searchPlugin: searchPluginPath(this.sandbox),
      relay,
      model: this.model,
      cdpPort,
      browserProfileDir: this.browserProfileDir,
    })), { mode: 0o600 });
    if (grant.socket) await writeFile(join(this.sessionDir, "relay-forward.mjs"), FORWARDER, { mode: 0o600 });
    ensurePrivateDirectorySync(this.homeDir);
    if (this.sandbox) await removeTaskContainers(this.taskId);
    const containerName = `kenwise-openclaw-${runId.slice(0, 12)}-${randomBytes(3).toString("hex")}`;
    const sandboxForRun = this.sandbox ? {
      ...this.sandbox,
      cdpPort,
      ...(this.browserProfileDir ? { browserProfileDir: this.browserProfileDir } : {}),
    } : null;
    const { command, args } = openClawCommand({
      containerName, executable: this.executable, sandbox: sandboxForRun, workspacePath: this.workspacePath, sessionDir: this.sessionDir, homeDir: this.homeDir, runId, taskId: this.taskId, relaySocket: grant.socket,
      files, cli: runtime?.cli ?? containers(), initArgs, securityArgs,
      args: ["agent", "--local", "--agent", "ev-worker", "--session-id", this.taskId, "--message", prompt, "--json", "--timeout", String(OPENCLAW_TURN_SECONDS)]
    });
    const child = spawn(command, args, {
      cwd: this.workspacePath,
      env: workerEnvironment(configPath, this.homeDir, this.sandbox ? runtime?.hostEnv : null),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32"
    });
    const run = {
      runId, child, stopped: false, budgetExceeded: null, taskId: this.taskId, sandboxed: Boolean(this.sandbox),
      containerName, containerCli: runtime?.cli ?? null, containerHostEnv: runtime?.hostEnv ?? null,
      cdpPort, browserProfileDir: this.browserProfileDir
    };
    try { onBrowserReady?.({ cdpPort, cdpHost: "127.0.0.1", browserProfileDir: this.browserProfileDir }); } catch {}
    let stdout = "";
    let stdoutOverflow = false;
    const stderr = new TailBuffer();
    const live = { seq: earlier.lastSeq, usage: emptyUsage(), lastText: null, events: [], progressAt: Date.now() };
    const readNew = () => {
      const { events, lastSeq } = transcript(live.seq);
      live.seq = lastSeq;
      live.events.push(...events);
      accumulateUsage(events, live);
      if (events.length) {
        live.progressAt = Date.now();
        onProgress?.();
        try { onEvents?.(events); } catch {}
      }
    };
    let flushTimer = null;
    let transcriptWatcher = null;
    run.completion = new Promise((resolve) => {
      let settled = false;
      const finish = async (value) => {
        if (settled) return;
        settled = true;
        this.relay.revoke(grant.token);
        clearInterval(sessionPoll);
        clearTimeout(flushTimer);
        try { transcriptWatcher?.close(); } catch {}
        try { readNew(); } catch {}
        const diagnosticsLog = value.status === "completed" ? null : await writeDiagnosticsLog(this.sessionDir, runId, stderr);
        resolve({ ...value, usage: publicUsage(live.usage), ...(diagnosticsLog ? { diagnosticsLog } : {}) });
      };
      let readingSession = false;
      const checkSession = async () => {
        if (settled || readingSession) return;
        readingSession = true;
        try {
          readNew();
          onUsage?.(structuredClone(live.usage));
          const parsed = completedResult(live.events, this.model);
          if (parsed) {
            finish(parsed);
            terminate(run);
            setTimeout(() => terminate(run, "SIGKILL"), 2_000).unref?.();
            return;
          }
          const exceeded = exceededBudget(live.usage, budget);
          if (exceeded) {
            run.budgetExceeded = exceeded;
            terminate(run);
            setTimeout(() => terminate(run, "SIGKILL"), 2_000).unref?.();
            return finish({ status: "budget_exceeded", code: "WORKER_BUDGET_EXCEEDED", message: `The agent reached its ${exceeded} budget and was stopped`, text: live.lastText });
          }
          if (Date.now() - live.progressAt > this.stallMs) {
            terminate(run);
            setTimeout(() => terminate(run, "SIGKILL"), 2_000).unref?.();
            return finish({ status: "stalled", code: "AGENT_STALLED", message: `The agent showed no progress for ${Math.round(this.stallMs / 1000)} s` });
          }
        } catch { finish({ status: "failed", code: "OPENCLAW_SESSION_READ", message: "Could not inspect the OpenClaw session" }); }
        finally { readingSession = false; }
      };
      const scheduleImmediateCheck = () => {
        if (settled || flushTimer) return;
        flushTimer = setTimeout(() => { flushTimer = null; void checkSession(); }, 50);
        flushTimer.unref?.();
      };
      // Event-driven stdout/stderr & transcript fs.watch for sub-100ms step streaming.
      child.stdout.on("data", (chunk) => {
        if (stdout.length + chunk.length <= MAX_STDOUT_BYTES) stdout += chunk;
        else stdoutOverflow = true;
        scheduleImmediateCheck();
      });
      child.stderr.on("data", (chunk) => {
        stderr.push(chunk);
        scheduleImmediateCheck();
      });
      try {
        transcriptWatcher = watch(this.homeDir, { recursive: true }, () => scheduleImmediateCheck());
        transcriptWatcher.on("error", () => {});
      } catch {}
      const sessionPoll = setInterval(() => { void checkSession(); }, Math.min(1_000, Math.max(100, this.stallMs / 4)));
      sessionPoll.unref?.();
      child.on("error", () => finish({ status: "failed", code: "OPENCLAW_PROCESS_START", message: "OpenClaw could not start" }));
      child.on("close", async (code) => {
        if (run.stopped) return finish(run.steered ? { status: "steered", code: "OPENCLAW_STEERED", message: "The agent was stopped so a message could reach it" } : { status: "stopped", code: "OPENCLAW_STOPPED", message: "The agent was stopped" });
        let sessionResult = null;
        try { readNew(); sessionResult = completedResult(live.events, this.model); } catch {}
        if (sessionResult) return finish(sessionResult);
        if (code !== 0) return finish({ status: "failed", code: "OPENCLAW_PROCESS_EXIT", message: `OpenClaw exited with code ${code}` });
        if (stdoutOverflow) return finish({ status: "failed", code: "OPENCLAW_OUTPUT_TOO_LARGE", message: "OpenClaw's output was too large to read and no session answer was found" });
        finish(parseOpenClawOutput(stdout, this.model));
      });
    });
    return run;
  }

  async stop(run, { steer = false } = {}) {
    run.stopped = true;
    run.steered = steer;
    terminate(run);
    setTimeout(() => terminate(run, "SIGKILL"), 2_000).unref?.();
  }
}
