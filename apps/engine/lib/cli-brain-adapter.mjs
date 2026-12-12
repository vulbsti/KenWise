import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sanitizedHarnessEnv, parseHarnessJsonLine } from "./cli-harness-runner.mjs";

const BRAIN_TIMEOUT_MS = 120_000;

function formatMessages(context) {
  const sections = [];
  if (context.systemPrompt) {
    sections.push(`=== SYSTEM ===\n${context.systemPrompt}`);
  }
  if (Array.isArray(context.tools) && context.tools.length) {
    const toolSpecs = context.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    sections.push(
      `=== AVAILABLE TOOLS ===\n` +
      `You do not have built-in CLI tools in this turn. Respond ONLY with a single JSON object:\n` +
      `Either {"text": "..."} for a direct answer, OR {"toolCalls": [{"name": "<tool>", "arguments": {...}}]} to invoke one or more tools.\n` +
      JSON.stringify(toolSpecs, null, 2)
    );
  }
  sections.push("=== CONVERSATION ===");
  for (const msg of context.messages ?? []) {
    if (msg.role === "user") {
      sections.push(`[user]\n${typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)}`);
    } else if (msg.role === "assistant") {
      sections.push(`[assistant]\n${typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)}`);
    } else if (msg.role === "toolResult") {
      const body = Array.isArray(msg.content) ? msg.content.map((p) => p.text ?? "").join("\n") : String(msg.content ?? "");
      sections.push(`[toolResult:${msg.toolName}${msg.isError ? " ERROR" : ""}]\n${body}`);
    }
  }
  return sections.join("\n\n");
}

function parseBrainReply(rawText, hasTools) {
  const trimmed = String(rawText ?? "").trim();
  if (!hasTools) return { text: trimmed, toolCalls: [] };
  const stripped = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.toolCalls) && parsed.toolCalls.length) {
        const calls = parsed.toolCalls
          .filter((c) => c && typeof c.name === "string")
          .map((c) => ({ id: `cli-${randomUUID().slice(0, 8)}`, name: c.name, arguments: c.arguments ?? {} }));
        if (calls.length) return { text: typeof parsed.text === "string" ? parsed.text : "", toolCalls: calls };
      }
      if (typeof parsed.text === "string") return { text: parsed.text, toolCalls: [] };
    }
  } catch {}
  return { text: trimmed, toolCalls: [] };
}

/**
 * Optional Tier-2 CLI Brain fallback for zero-API-key users who only have a CLI subscription.
 * Keeps CLI harness quirks strictly isolated from ev-main-agent.mjs and runs with built-in tools disabled.
 */
export async function cliBrainTurn({ harness, context, parse = (text) => text, signal = null, timeoutMs = BRAIN_TIMEOUT_MS, env = process.env, spawnImpl = spawn }) {
  const prompt = formatMessages(context);
  const args = harness.id === "claude"
    ? ["-p", prompt, "--output-format", "stream-json", "--verbose", "--tools", "", "--max-turns", "1"]
    : harness.id === "codex"
      ? ["exec", "--json", "--skip-git-repo-check", prompt]
      : [prompt];

  const text = await new Promise((resolve, reject) => {
    const child = spawnImpl(harness.binary, args, {
      env: sanitizedHarnessEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutBuf = "";
    let rawStdout = "";
    let stderr = "";
    let finalText = null;
    let settled = false;

    const abortHandler = () => {
      try { child.kill("SIGTERM"); } catch {}
      finish(new Error("CLI brain turn aborted"));
    };
    signal?.addEventListener("abort", abortHandler, { once: true });

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(new Error(`${harness.name} brain fallback timed out`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortHandler);
      if (err) reject(err);
      else resolve(value);
    };

    const handleLine = (line) => {
      const parsed = parseHarnessJsonLine(harness.id, line.trim());
      if (parsed?.kind === "final" && !parsed.isError) finalText = parsed.text;
    };

    child.stdout.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      rawStdout += s;
      stdoutBuf += s;
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        handleLine(stdoutBuf.slice(0, idx));
        stdoutBuf = stdoutBuf.slice(idx + 1);
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      const out = (finalText ?? rawStdout.trim()).trim();
      if (code !== 0 && !out) return finish(new Error(`${harness.name} exited with code ${code}: ${stderr.trim().slice(0, 300)}`));
      if (!out) return finish(new Error(`${harness.name} returned an empty response`));
      finish(null, out);
    });
  });

  const hasTools = Array.isArray(context.tools) && context.tools.length > 0;
  const parsedReply = parseBrainReply(text, hasTools);
  const content = [];
  if (parsedReply.text) content.push({ type: "text", text: parsedReply.text });
  for (const call of parsedReply.toolCalls) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments });
  }
  const message = { role: "assistant", content, provider: `cli-${harness.id}`, model: harness.id, stopReason: parsedReply.toolCalls.length ? "toolUse" : "stop", timestamp: Date.now() };
  return {
    message,
    text: parsedReply.text,
    value: parsedReply.toolCalls.length ? null : parse(parsedReply.text),
    toolCalls: parsedReply.toolCalls,
    usage: { input: 0, output: 0, cached: 0 },
  };
}
