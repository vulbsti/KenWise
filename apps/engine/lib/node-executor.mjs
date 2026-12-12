import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_HIDDEN } from "./place.mjs";
import { CliHarnessRunner, sanitizedHarnessEnv } from "./cli-harness-runner.mjs";
import { HarnessRegistry } from "./harnesses.mjs";

const MAX_READ_BYTES = 256 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 128 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const SECRET_BASENAME = /^\.env(?:\.(?!example$|sample$|template$|dist$).+)?$/i;

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function safeReal(path) {
  try { return realpathSync(path); } catch { return null; }
}

function resolveRealForWrite(targetPath) {
  const existing = safeReal(targetPath);
  if (existing) return existing;
  const parent = safeReal(dirname(targetPath));
  if (!parent) return null;
  return join(parent, basename(targetPath));
}

function unifiedDiff(pathLabel, beforeText, afterText) {
  const before = String(beforeText ?? "").split("\n");
  const after = String(afterText ?? "").split("\n");
  const lines = [`--- a/${pathLabel}`, `+++ b/${pathLabel}`, `@@ -1,${before.length} +1,${after.length} @@`];
  for (const line of before) lines.push(`-${line}`);
  for (const line of after) lines.push(`+${line}`);
  return lines.join("\n");
}

function isHiddenPath(canonicalPath, { home, extraHidden = [] }) {
  const base = basename(canonicalPath);
  if (SECRET_BASENAME.test(base)) return true;
  const hiddenRoots = [...DEFAULT_HIDDEN, ...extraHidden].map((entry) => {
    const abs = isAbsolute(entry) ? entry : join(home, entry);
    return safeReal(abs) ?? resolve(abs);
  });
  return hiddenRoots.some((hidden) => isInside(hidden, canonicalPath));
}

export function createPersonalSandboxExecutor({
  sandboxRoot,
  grantedFolders = [],
  writableFolders = [],
  hiddenPaths = [],
  home = homedir(),
  mode = "personal_sandbox",
  harnesses = null,
} = {}) {
  const root = resolve(sandboxRoot || join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "kenwise", "node-sandbox"));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const canonicalSandbox = safeReal(root) ?? root;

  const normalizeFolders = (list) => [...new Set(
    (Array.isArray(list) ? list : [])
      .map((item) => String(item ?? "").trim())
      .filter(Boolean)
      .map((item) => item === "~" ? home : item.startsWith("~/") ? join(home, item.slice(2)) : item)
      .map((item) => safeReal(resolve(item)))
      .filter(Boolean)
  )];

  let readRoots = normalizeFolders(grantedFolders);
  let writeRoots = normalizeFolders(writableFolders);
  const harnessRegistry = harnesses ?? new HarnessRegistry({ home });

  function setFolders({ granted = null, writable = null } = {}) {
    if (granted !== null) readRoots = normalizeFolders(granted);
    if (writable !== null) writeRoots = normalizeFolders(writable);
  }

  function resolveReadable(rawPath) {
    const input = String(rawPath ?? "").trim();
    if (!input) throw new Error("path is required");
    const expanded = input === "~" ? home : input.startsWith("~/") ? join(home, input.slice(2)) : input;
    const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(canonicalSandbox, expanded);
    const canonical = safeReal(candidate);
    if (!canonical) throw new Error(`Path does not exist: ${input}`);
    if (mode === "personal_sandbox" && isHiddenPath(canonical, { home, extraHidden: hiddenPaths })) {
      throw new Error(`Access denied: "${input}" is masked by personal_sandbox privacy rules`);
    }
    const allowed = [canonicalSandbox, ...readRoots, ...writeRoots];
    if (!allowed.some((allowedRoot) => isInside(allowedRoot, canonical))) {
      throw new Error(`Access denied: "${input}" is outside the sandbox and granted folders`);
    }
    return canonical;
  }

  function resolveWritable(rawPath) {
    const input = String(rawPath ?? "").trim();
    if (!input) throw new Error("targetPath is required");
    const expanded = input === "~" ? home : input.startsWith("~/") ? join(home, input.slice(2)) : input;
    const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(canonicalSandbox, expanded);
    const canonical = resolveRealForWrite(candidate);
    if (!canonical) throw new Error(`Parent folder does not exist for: ${input}`);
    if (mode === "personal_sandbox" && isHiddenPath(canonical, { home, extraHidden: hiddenPaths })) {
      throw new Error(`Access denied: "${input}" is masked by personal_sandbox privacy rules`);
    }
    const allowedWrite = [canonicalSandbox, ...writeRoots];
    const allowedRead = [canonicalSandbox, ...readRoots, ...writeRoots];
    const directlyWritable = allowedWrite.some((allowedRoot) => isInside(allowedRoot, canonical));
    const readableTarget = allowedRead.some((allowedRoot) => isInside(allowedRoot, canonical));
    return { canonical, directlyWritable, readableTarget };
  }

  async function detectCapabilities() {
    await harnessRegistry.scanned;
    const caps = ["files", "sandbox_exec", "diff_apply"];
    for (const h of harnessRegistry.list()) {
      if (h.available) caps.push(`cli:${h.id}`);
    }
    return caps;
  }

function parseCommandArgv(rawCommand, rawArgs) {
  if (typeof rawCommand !== "string" || !rawCommand.trim() || /[\0\r\n]/.test(rawCommand)) {
    throw new Error("command must be a non-empty executable name");
  }
  if (Array.isArray(rawArgs) && rawArgs.length > 0) {
    if (!rawArgs.every((item) => typeof item === "string")) {
      throw new Error("args must be an array of strings");
    }
    return { command: rawCommand.trim(), args: rawArgs };
  }
  const tokens = rawCommand.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  if (!tokens.length) throw new Error("command must be a non-empty executable name");
  const unquote = (t) => ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t);
  const [command, ...args] = tokens.map(unquote);
  return { command, args };
}

  async function runSandboxExec({ command, args = [], cwd = null, timeoutMs = DEFAULT_EXEC_TIMEOUT_MS }) {
    const parsed = parseCommandArgv(command, args);
    command = parsed.command;
    args = parsed.args;
    let workDir = canonicalSandbox;
    if (cwd) {
      const resolved = resolveReadable(cwd);
      if (!lstatSync(resolved).isDirectory()) throw new Error("cwd must be a directory");
      workDir = resolved;
    }
    const limitMs = Math.max(500, Math.min(MAX_EXEC_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS));
    return await new Promise((resolveRun, rejectRun) => {
      const child = spawn(command, args, {
        cwd: workDir,
        env: sanitizedHarnessEnv(process.env),
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
      }, limitMs);
      timer.unref?.();

      child.stdout.on("data", (chunk) => {
        if (stdout.length < MAX_EXEC_OUTPUT_BYTES) stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        if (stderr.length < MAX_EXEC_OUTPUT_BYTES) stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => { clearTimeout(timer); rejectRun(error); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ exitCode: code ?? (timedOut ? 124 : 1), timedOut, stdout: stdout.slice(0, MAX_EXEC_OUTPUT_BYTES), stderr: stderr.slice(0, MAX_EXEC_OUTPUT_BYTES), cwd: workDir });
      });
    });
  }

  async function execute(task, ctx = {}) {
    const payload = task?.payload && typeof task.payload === "object" ? task.payload : {};
    const kind = String(payload.kind ?? payload.action ?? "echo");

    try {
      if (kind === "read_file") {
        const canonical = resolveReadable(payload.path);
        const st = lstatSync(canonical);
        if (!st.isFile()) throw new Error("Target path is not a regular file");
        const buf = readFileSync(canonical);
        const truncated = buf.length > MAX_READ_BYTES;
        const content = buf.subarray(0, MAX_READ_BYTES).toString("utf8");
        return {
          status: "completed",
          summary: `Read ${basename(canonical)} (${buf.length} bytes)`,
          output: { path: canonical, bytes: buf.length, truncated, content },
        };
      }

      if (kind === "list_dir") {
        const canonical = payload.path ? resolveReadable(payload.path) : canonicalSandbox;
        if (!lstatSync(canonical).isDirectory()) throw new Error("Target path is not a directory");
        const entries = readdirSync(canonical, { withFileTypes: true })
          .filter((entry) => {
            const full = safeReal(join(canonical, entry.name)) ?? join(canonical, entry.name);
            return !(mode === "personal_sandbox" && isHiddenPath(full, { home, extraHidden: hiddenPaths }));
          })
          .slice(0, 500)
          .map((entry) => ({
            name: entry.name,
            type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
          }));
        return {
          status: "completed",
          summary: `Listed ${entries.length} entries in ${canonical}`,
          output: { path: canonical, entries },
        };
      }

      if (kind === "apply_approved_patch") {
        const { canonical, readableTarget, directlyWritable } = resolveWritable(payload.targetPath ?? payload.path);
        if (!readableTarget && !directlyWritable) {
          throw new Error(`Access denied: "${payload.targetPath ?? payload.path}" is outside sandbox and granted folders`);
        }
        const content = String(payload.content ?? "");
        mkdirSync(dirname(canonical), { recursive: true });
        const tmp = `${canonical}.${process.pid}.tmp`;
        writeFileSync(tmp, content, "utf8");
        renameSync(tmp, canonical);
        return {
          status: "completed",
          summary: `Applied approved patch to ${basename(canonical)}`,
          output: { path: canonical, applied: true, approvalId: payload.approvalId ?? null },
        };
      }

      if (kind === "propose_patch" || kind === "write_file") {
        const { canonical, directlyWritable, readableTarget } = resolveWritable(payload.targetPath ?? payload.path);
        const content = String(payload.content ?? "");
        const before = existsSync(canonical) ? readFileSync(canonical, "utf8") : "";
        const diff = unifiedDiff(basename(canonical), before, content);

        if (directlyWritable && payload.requireApproval !== true) {
          mkdirSync(dirname(canonical), { recursive: true });
          const tmp = `${canonical}.${process.pid}.tmp`;
          writeFileSync(tmp, content, "utf8");
          renameSync(tmp, canonical);
          return {
            status: "completed",
            summary: `Updated ${canonical}`,
            output: { path: canonical, applied: true, previewDiff: diff },
          };
        }

        if (!readableTarget) {
          throw new Error(`Access denied: "${payload.targetPath ?? payload.path}" is outside sandbox and granted folders`);
        }

        // Personal sandbox rule: never mutate ungranted personal folders directly — queue a Tier 1 Diff & Apply card.
        let approval = null;
        if (typeof ctx.proposeApproval === "function") {
          const res = await ctx.proposeApproval({
            runId: task.runId ?? null,
            agentId: task.agentId ?? null,
            kind: "file_patch",
            title: payload.title || `Update ${basename(canonical)}`,
            summary: payload.summary || payload.rationale || `Proposed change to ${canonical} from paired PC node`,
            targetPath: canonical,
            previewDiff: diff,
            payload: { content },
          });
          approval = res?.approval ?? res;
        }
        return {
          status: "completed",
          summary: `Queued Tier 1 Diff & Apply approval for ${basename(canonical)}`,
          output: {
            path: canonical,
            applied: false,
            pendingApproval: true,
            approvalId: approval?.approvalId ?? null,
            previewDiff: diff,
          },
        };
      }

      if (kind === "sandbox_exec") {
        const res = await runSandboxExec({
          command: payload.command,
          args: payload.args ?? [],
          cwd: payload.cwd ?? null,
          timeoutMs: payload.timeoutMs,
        });
        return {
          status: res.exitCode === 0 && !res.timedOut ? "completed" : "failed",
          summary: res.timedOut ? `Command timed out: ${payload.command}` : `Command exited with code ${res.exitCode}`,
          output: res,
          ...(res.exitCode !== 0 || res.timedOut ? { error: res.stderr || `Exited with code ${res.exitCode}` } : {}),
        };
      }

      if (kind === "cli_harness") {
        await harnessRegistry.scanned;
        const harnessId = String(payload.harness ?? "claude");
        const found = harnessRegistry.list().find((h) => h.id === harnessId && h.available);
        if (!found) throw new Error(`CLI harness "${harnessId}" is not installed on this node`);
        const prompt = String(payload.prompt ?? "").trim();
        if (!prompt) throw new Error("prompt is required for cli_harness task");
        const taskWorkspace = join(canonicalSandbox, `task-${String(task.taskId).replace(/[^A-Za-z0-9._-]/g, "_")}`);
        const sessionDir = join(canonicalSandbox, `.sessions-${String(task.taskId).replace(/[^A-Za-z0-9._-]/g, "_")}`);
        mkdirSync(taskWorkspace, { recursive: true, mode: 0o700 });
        const runner = new CliHarnessRunner({
          harnessId: found.id,
          binary: found.binary,
          taskId: task.taskId,
          agentId: task.agentId ?? null,
          workspacePath: taskWorkspace,
          sessionDir,
          dedicated: mode === "dedicated",
        });
        const run = await runner.start({ runId: task.runId ?? task.taskId, prompt });
        const result = await run.completion;
        if (result.status !== "completed") {
          return { status: "failed", summary: `${found.name} failed`, error: result.message ?? result.status, output: result };
        }
        return { status: "completed", summary: `${found.name} finished`, output: { text: result.text, usage: result.usage, workspace: taskWorkspace } };
      }

      if (kind === "echo" || kind === "ping") {
        return {
          status: "completed",
          summary: `Node acknowledged "${task.title}"`,
          output: { ok: true, echoed: payload, sandboxRoot: canonicalSandbox },
        };
      }

      throw new Error(`Unsupported node task kind: ${kind}`);
    } catch (error) {
      return {
        status: "failed",
        summary: `Node task failed: ${error.message}`,
        error: error.message,
      };
    }
  }

  return {
    sandboxRoot: canonicalSandbox,
    getGrantedFolders: () => [...readRoots],
    getWritableFolders: () => [...writeRoots],
    setFolders,
    detectCapabilities,
    execute,
  };
}
