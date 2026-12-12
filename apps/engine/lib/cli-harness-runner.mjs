import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDirectorySync } from "./file-permissions.mjs";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const ALLOWED_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"
];

/**
 * Strips KenWise vault/API secrets from child CLI harness env so the CLI uses only
 * the user's own local CLI login and never sees KenWise's daemon token or provider keys.
 */
export function sanitizedHarnessEnv(env = process.env) {
  const clean = {};
  for (const key of ALLOWED_ENV) {
    if (env[key] !== undefined) clean[key] = env[key];
  }
  if (clean.HOME) {
    const parts = String(clean.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":").filter(Boolean);
    for (const extra of [join(clean.HOME, ".local", "bin"), join(clean.HOME, ".npm-global", "bin")]) {
      if (!parts.includes(extra)) parts.push(extra);
    }
    clean.PATH = parts.join(":");
  }
  return clean;
}

export function parseHarnessJsonLine(harnessId, line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;

  if (harnessId === "claude") {
    if (obj.type === "result") {
      return {
        kind: "final",
        text: typeof obj.result === "string" ? obj.result : "",
        isError: Boolean(obj.is_error),
        usage: obj.usage ? {
          input: obj.usage.input_tokens ?? 0,
          output: obj.usage.output_tokens ?? 0,
          cacheRead: obj.usage.cache_read_input_tokens ?? 0,
          cacheWrite: obj.usage.cache_creation_input_tokens ?? 0,
          costUsd: obj.total_cost_usd ?? 0,
        } : null,
      };
    }
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      const texts = obj.message.content.filter((p) => p?.type === "text" && p.text).map((p) => p.text);
      const tools = obj.message.content.filter((p) => p?.type === "tool_use").map((p) => p.name);
      return {
        kind: "progress",
        text: texts.join("\n").trim() || null,
        step: tools.length ? `Used ${tools.join(", ")}` : null,
      };
    }
  }

  if (harnessId === "codex") {
    if (obj.type === "item.completed" && obj.item?.type === "agent_message" && typeof obj.item.text === "string") {
      return { kind: "final", text: obj.item.text, isError: false, usage: null };
    }
    if (obj.type === "turn.completed" && obj.usage) {
      return {
        kind: "usage",
        usage: {
          input: obj.usage.input_tokens ?? 0,
          output: obj.usage.output_tokens ?? 0,
          cacheRead: obj.usage.cached_input_tokens ?? 0,
          cacheWrite: 0,
          costUsd: 0,
        }
      };
    }
    if (obj.type === "item.started" && obj.item?.type === "command_execution") {
      return { kind: "progress", step: `Running command: ${String(obj.item.command ?? "").slice(0, 120)}` };
    }
    if (obj.type === "error" || obj.type === "turn.failed") {
      return { kind: "final", text: String(obj.message ?? obj.error?.message ?? "Codex failed"), isError: true, usage: null };
    }
  }

  if (typeof obj.result === "string") return { kind: "final", text: obj.result, isError: Boolean(obj.is_error), usage: obj.usage ?? null };
  if (typeof obj.text === "string" && obj.final) return { kind: "final", text: obj.text, isError: Boolean(obj.error), usage: obj.usage ?? null };
  if (typeof obj.step === "string") return { kind: "progress", step: obj.step };
  return null;
}

export function buildHarnessInvocation({ harnessId, binary, prompt, workspacePath, mcpConfigPath = null, mcpUrl = null, mcpToken = null, dedicated = false }) {
  if (harnessId === "claude") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
    if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
    if (dedicated) args.push("--dangerously-skip-permissions");
    else args.push("--permission-mode", "acceptEdits");
    return { command: binary, args };
  }
  if (harnessId === "codex") {
    const args = ["exec", "--json", "-C", workspacePath, "--skip-git-repo-check"];
    if (dedicated) args.push("--full-auto");
    if (mcpUrl && mcpToken) {
      args.push("-c", `mcp_servers.kenwise.url=${JSON.stringify(mcpUrl)}`);
      args.push("-c", `mcp_servers.kenwise.bearer_token_env_var="KENWISE_MCP_TOKEN"`);
    }
    args.push(prompt);
    return { command: binary, args };
  }
  if (harnessId === "gemini") {
    return { command: binary, args: ["-p", prompt, "--output-format", "json"] };
  }
  return { command: binary, args: [prompt] };
}

/**
 * Pluggable WorkerRunner for external CLI harnesses (Claude Code, Codex CLI, Gemini CLI).
 * Speaks only structured JSON/NDJSON streams and attaches a short-lived task-scoped MCP server token.
 */
export class CliHarnessRunner {
  constructor({
    harnessId,
    binary,
    taskId,
    agentId = null,
    workspacePath,
    sessionDir,
    brief = null,
    stallMs = 600_000,
    dedicated = false,
    mcpServer = null,
    mcpUrl = null,
    env = process.env,
    invocationBuilder = buildHarnessInvocation,
  }) {
    this.harnessId = harnessId;
    this.binary = binary;
    this.taskId = taskId;
    this.agentId = agentId;
    this.workspacePath = workspacePath;
    this.sessionDir = sessionDir;
    this.brief = brief;
    this.stallMs = stallMs;
    this.dedicated = dedicated;
    this.mcpServer = mcpServer;
    this.mcpUrl = mcpUrl;
    this.env = env;
    this.invocationBuilder = invocationBuilder;
    this.model = { provider: `cli-${harnessId}`, id: harnessId, name: `CLI (${harnessId})`, api: "cli-harness" };
  }

  async start({ runId, prompt, onProgress = null, onEvents = null }) {
    ensurePrivateDirectorySync(this.sessionDir);
    let mcpScope = null;
    let mcpConfigPath = null;
    if (this.mcpServer && this.mcpUrl) {
      mcpScope = this.mcpServer.issueScope({
        taskId: this.taskId,
        runId,
        agentId: this.agentId,
        brief: this.brief,
      });
      mcpConfigPath = join(this.sessionDir, `mcp-${runId.slice(0, 8)}.json`);
      const mcpConfig = {
        mcpServers: {
          kenwise: {
            type: "http",
            url: this.mcpUrl,
            headers: { Authorization: `Bearer ${mcpScope.token}` }
          }
        }
      };
      writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, { mode: 0o600 });
    }

    const { command, args } = this.invocationBuilder({
      harnessId: this.harnessId,
      binary: this.binary,
      prompt,
      workspacePath: this.workspacePath,
      mcpConfigPath,
      mcpUrl: this.mcpUrl,
      mcpToken: mcpScope?.token ?? null,
      dedicated: this.dedicated,
    });

    const childEnv = sanitizedHarnessEnv(this.env);
    if (mcpScope?.token && this.harnessId === "codex") {
      childEnv.KENWISE_MCP_TOKEN = mcpScope.token;
    }

    const child = spawn(command, args, {
      cwd: this.workspacePath,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const run = {
      runId,
      child,
      sandboxed: false,
      stopped: false,
      steered: false,
      stalled: false,
    };

    const cleanup = () => {
      if (mcpScope && this.mcpServer) {
        this.mcpServer.revokeScope(mcpScope.scopeId);
        mcpScope = null;
      }
      if (mcpConfigPath) {
        try { rmSync(mcpConfigPath, { force: true }); } catch {}
        mcpConfigPath = null;
      }
    };

    run.completion = new Promise((resolve) => {
      let stdoutBuf = "";
      let rawStdout = "";
      let stderr = "";
      let finalText = null;
      let finalIsError = false;
      let lastAssistantText = null;
      let usage = null;
      let settled = false;

      let stallTimer = null;
      const bumpStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          run.stalled = true;
          this.stop(run).catch(() => {});
        }, this.stallMs);
        stallTimer.unref?.();
      };
      bumpStall();

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearTimeout(stallTimer);
        cleanup();
        resolve(outcome);
      };

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const parsed = parseHarnessJsonLine(this.harnessId, trimmed);
        if (!parsed) return;
        if (parsed.usage) usage = parsed.usage;
        if (parsed.kind === "progress") {
          if (parsed.text) lastAssistantText = parsed.text;
          if (parsed.step && onEvents) {
            onEvents([{
              type: "message",
              message: { role: "assistant", content: [{ type: "text", text: parsed.step }] }
            }]);
          }
        } else if (parsed.kind === "final") {
          finalText = parsed.text;
          finalIsError = Boolean(parsed.isError);
        }
      };

      child.stdout.on("data", (chunk) => {
        bumpStall();
        onProgress?.();
        const text = chunk.toString("utf8");
        if (rawStdout.length < MAX_OUTPUT_BYTES) rawStdout += text;
        stdoutBuf += text;
        let idx;
        while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.stderr.on("data", (chunk) => {
        bumpStall();
        onProgress?.();
        if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
      });

      child.on("error", (error) => {
        finish({ status: "failed", code: "CLI_HARNESS_START", message: `${this.harnessId} CLI failed to start: ${error.message}` });
      });

      child.on("close", (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        if (run.steered) return finish({ status: "steered" });
        if (run.stopped) return finish({ status: "stopped" });
        if (run.stalled) return finish({ status: "stalled", code: "CLI_HARNESS_STALLED", message: `${this.harnessId} CLI went silent` });

        const text = (finalText ?? lastAssistantText ?? rawStdout.trim()).trim();
        if (finalIsError || (code !== 0 && !text)) {
          return finish({
            status: "failed",
            code: "CLI_HARNESS_ERROR",
            message: (finalIsError && text ? text : stderr.trim() || `${this.harnessId} CLI exited with code ${code}`).slice(0, 500),
          });
        }
        if (!text) {
          return finish({ status: "failed", code: "CLI_HARNESS_EMPTY", message: `${this.harnessId} CLI returned an empty answer` });
        }
        finish({ status: "completed", text, usage, events: [] });
      });
    });

    return run;
  }

  async stop(run, { steer = false } = {}) {
    if (!run) return;
    if (steer) run.steered = true;
    else run.stopped = true;
    const child = run.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {}
    await Promise.race([
      new Promise((resolve) => child.once("close", resolve)),
      new Promise((resolve) => setTimeout(() => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 2_500))
    ]);
  }
}
