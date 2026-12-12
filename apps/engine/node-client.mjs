#!/usr/bin/env node
import { hostname, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { createPersonalSandboxExecutor } from "./lib/node-executor.mjs";

const DEFAULT_HEARTBEAT_MS = 10_000;
const PROTOCOL_VERSION = "1.0.0";

export function parseNodeIdFromToken(token) {
  const match = /^kwn_([A-Za-z0-9._:-]{1,64})\.[A-Za-z0-9_-]+$/.exec(String(token ?? "").trim());
  return match ? match[1] : null;
}

export function createNodeClient({
  engineUrl,
  token,
  nodeId = null,
  mode = "personal_sandbox",
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  sandboxRoot = null,
  grantedFolders = [],
  writableFolders = [],
  useSse = undefined,
  onTask = null,
  fetchImpl = fetch,
  log = console.log,
  logError = console.error,
}) {
  if (!engineUrl) throw new Error("KENWISE_ENGINE_URL is required");
  if (!token) throw new Error("KENWISE_NODE_TOKEN is required");
  const baseUrl = new URL(engineUrl);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error("KENWISE_ENGINE_URL must be an http(s) URL");
  }
  const resolvedNodeId = nodeId || parseNodeIdFromToken(token);
  if (!resolvedNodeId) {
    throw new Error("Could not determine nodeId (set KENWISE_NODE_ID or use a kwn_<nodeId>.<secret> token)");
  }
  if (mode !== "personal_sandbox" && mode !== "dedicated") {
    throw new Error(`KENWISE_NODE_MODE must be personal_sandbox or dedicated, not "${mode}"`);
  }

  const sseEnabled = useSse ?? (fetchImpl === fetch);
  const base = baseUrl.toString().replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  let defaultExecutor = null;
  let cachedCapabilities = ["files", "sandbox_exec", "diff_apply"];
  if (!onTask && fetchImpl === fetch) {
    defaultExecutor = createPersonalSandboxExecutor({
      sandboxRoot,
      grantedFolders,
      writableFolders,
      mode,
    });
    void defaultExecutor.detectCapabilities().then((caps) => {
      cachedCapabilities = caps;
      if (!stopped && timer) void sendHeartbeat().catch(() => {});
    }).catch(() => {});
  }

  let timer = null;
  let sseAbort = null;
  let sseRetryTimer = null;
  let stopped = false;
  const inFlight = new Set();

  async function requestJson(path, options = {}) {
    const response = await fetchImpl(`${base}${path}`, {
      ...options,
      headers: { ...headers, ...(options.headers ?? {}) },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    return body;
  }

  async function runTask(task) {
    if (!task?.taskId || inFlight.has(task.taskId)) return;
    inFlight.add(task.taskId);
    const complete = (result) =>
      requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/tasks/${encodeURIComponent(task.taskId)}/complete`, {
        method: "POST",
        body: JSON.stringify(result),
      });
    const proposeApproval = (approval) =>
      requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/approvals`, {
        method: "POST",
        body: JSON.stringify(approval),
      });

    try {
      if (onTask) {
        await onTask(task, { complete, proposeApproval });
      } else if (defaultExecutor) {
        const result = await defaultExecutor.execute(task, { proposeApproval });
        await complete(result);
      }
    } catch (error) {
      logError(`[node:${resolvedNodeId}] Task ${task.taskId} error: ${error.message}`);
      await complete({ status: "failed", summary: `Execution error: ${error.message}`, error: error.message }).catch(() => {});
    } finally {
      inFlight.delete(task.taskId);
    }
  }

  async function sendHeartbeat() {
    const capabilities = defaultExecutor ? cachedCapabilities : [];
    const folders = defaultExecutor ? defaultExecutor.getGrantedFolders() : grantedFolders;
    const payload = {
      nodeId: resolvedNodeId,
      at: new Date().toISOString(),
      mode,
      protocolVersion: PROTOCOL_VERSION,
      hostname: hostname(),
      platform: platform(),
      capabilities,
      grantedFolders: folders,
      activeTasks: inFlight.size,
    };
    const beat = await requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/heartbeat`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const { tasks = [] } = await requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/tasks?status=running`);
    for (const task of tasks) {
      await runTask(task);
    }
    return { beat, tasks };
  }

  async function connectSseLoop() {
    if (!sseEnabled || stopped) return;
    sseAbort = new AbortController();
    try {
      const response = await fetchImpl(
        `${base}/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/tasks?status=running&stream=1`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
          signal: sseAbort.signal,
        }
      );
      if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!dataLine) continue;
          try {
            const evt = JSON.parse(dataLine.slice(5).trim());
            for (const task of evt.tasks ?? []) {
              void runTask(task);
            }
          } catch {}
        }
      }
    } catch {
      // Heartbeat loop remains active as fallback; retry SSE quietly.
    } finally {
      sseAbort = null;
      if (!stopped && sseEnabled) {
        sseRetryTimer = setTimeout(() => void connectSseLoop(), 5_000);
        sseRetryTimer.unref?.();
      }
    }
  }

  async function reportOffline(reason = "shutdown") {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      await requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/offline`, {
        method: "POST",
        body: JSON.stringify({ reason }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async function start() {
    stopped = false;
    log(`KenWise node "${resolvedNodeId}" (${mode}) connecting to ${base}`);
    await sendHeartbeat();
    timer = setInterval(async () => {
      if (stopped) return;
      try {
        await sendHeartbeat();
      } catch (error) {
        logError(`[${new Date().toISOString()}] Heartbeat failed: ${error.message}`);
      }
    }, heartbeatMs);
    timer.unref?.();
    if (sseEnabled) void connectSseLoop();
    return { nodeId: resolvedNodeId, mode };
  }

  async function stop(reason = "shutdown") {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
    if (sseAbort) {
      try { sseAbort.abort(); } catch {}
      sseAbort = null;
    }
    try {
      await reportOffline(reason);
      log(`KenWise node "${resolvedNodeId}" marked offline (${reason}).`);
    } catch (error) {
      logError(`[${new Date().toISOString()}] Clean offline report failed: ${error.message}`);
    }
  }

  return {
    nodeId: resolvedNodeId,
    mode,
    executor: defaultExecutor,
    start,
    stop,
    sendHeartbeat,
    reportOffline,
  };
}

async function main() {
  const granted = String(process.env.KENWISE_NODE_GRANTED_FOLDERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const writable = String(process.env.KENWISE_NODE_WRITABLE_FOLDERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const client = createNodeClient({
    engineUrl: process.env.KENWISE_ENGINE_URL?.trim(),
    token: process.env.KENWISE_NODE_TOKEN?.trim(),
    nodeId: process.env.KENWISE_NODE_ID?.trim() || null,
    mode: process.env.KENWISE_NODE_MODE?.trim() || "personal_sandbox",
    heartbeatMs: Number(process.env.KENWISE_NODE_HEARTBEAT_MS || DEFAULT_HEARTBEAT_MS),
    sandboxRoot: process.env.KENWISE_NODE_SANDBOX_DIR?.trim() || null,
    grantedFolders: granted,
    writableFolders: writable,
  });

  let exiting = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      if (exiting) return;
      exiting = true;
      await client.stop(signal.toLowerCase());
      process.exit(0);
    });
  }

  try {
    await client.start();
  } catch (error) {
    console.error(`KenWise node failed to start: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
