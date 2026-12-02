#!/usr/bin/env node
import { hostname, platform } from "node:os";
import { fileURLToPath } from "node:url";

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

  const base = baseUrl.toString().replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  let timer = null;
  let stopped = false;
  let activeTasks = 0;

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

  async function sendHeartbeat() {
    const payload = {
      nodeId: resolvedNodeId,
      at: new Date().toISOString(),
      mode,
      protocolVersion: PROTOCOL_VERSION,
      hostname: hostname(),
      platform: platform(),
      activeTasks,
    };
    const beat = await requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/heartbeat`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const { tasks = [] } = await requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/tasks?status=running`);
    activeTasks = tasks.length;
    if (onTask) {
      for (const task of tasks) {
        await onTask(task, {
          complete: (result) =>
            requestJson(`/api/v1/nodes/${encodeURIComponent(resolvedNodeId)}/tasks/${encodeURIComponent(task.taskId)}/complete`, {
              method: "POST",
              body: JSON.stringify(result),
            }),
        });
      }
    }
    return { beat, tasks };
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
    return { nodeId: resolvedNodeId, mode };
  }

  async function stop(reason = "shutdown") {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    try {
      await reportOffline(reason);
      log(`KenWise node "${resolvedNodeId}" marked offline (${reason}).`);
    } catch (error) {
      logError(`[${new Date().toISOString()}] Clean offline report failed: ${error.message}`);
    }
  }

  return { nodeId: resolvedNodeId, mode, start, stop, sendHeartbeat, reportOffline };
}

async function main() {
  const client = createNodeClient({
    engineUrl: process.env.KENWISE_ENGINE_URL?.trim(),
    token: process.env.KENWISE_NODE_TOKEN?.trim(),
    nodeId: process.env.KENWISE_NODE_ID?.trim() || null,
    mode: process.env.KENWISE_NODE_MODE?.trim() || "personal_sandbox",
    heartbeatMs: Number(process.env.KENWISE_NODE_HEARTBEAT_MS || DEFAULT_HEARTBEAT_MS),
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
