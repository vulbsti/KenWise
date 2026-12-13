import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { codedError, parse } from "./store.mjs";

export const NODE_MODES = ["dedicated", "personal_sandbox"];
export const NODE_TASK_STATUSES = ["queued", "running", "paused_offline", "completed", "failed"];
const SAFE_ID = /^[A-Za-z0-9._:-]{1,64}$/;

function hashToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

function hashesEqual(expectedHex, givenHex) {
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(givenHex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function mapNode(row) {
  if (!row) return null;
  const capabilities = parse(row.capabilities_json, []);
  const grantedFolders = parse(row.granted_folders_json, []);
  return {
    nodeId: row.node_id,
    name: row.name,
    mode: row.mode,
    online: row.online === 1,
    protocolVersion: row.protocol_version,
    hostname: row.hostname ?? undefined,
    platform: row.platform ?? undefined,
    capabilities: Array.isArray(capabilities) ? capabilities : [],
    capabilitiesJson: row.capabilities_json ?? "[]",
    grantedFolders: Array.isArray(grantedFolders) ? grantedFolders : [],
    grantedFoldersJson: row.granted_folders_json ?? "[]",
    heartbeatTtlMs: row.heartbeat_ttl_ms,
    lastSeenAt: row.last_seen_at,
    pairedAt: row.paired_at,
  };
}

function mapTask(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    nodeId: row.node_id,
    agentId: row.agent_id,
    runId: row.run_id ?? undefined,
    title: row.title,
    status: row.status,
    payload: parse(row.payload_json, {}),
    result: parse(row.result_json, undefined) ?? undefined,
    execCount: row.exec_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? undefined,
  };
}

export class NodeManager {
  constructor({ store, defaultHeartbeatTtlMs = 30_000, clock = () => Date.now() }) {
    this.store = store;
    this.defaultHeartbeatTtlMs = defaultHeartbeatTtlMs;
    this.clock = clock;
    this.sweepTimer = null;
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  start({ sweepIntervalMs = 5_000 } = {}) {
    if (this.sweepTimer) return this;
    this.sweepTimer = setInterval(() => {
      try { this.sweepOffline(); } catch {}
    }, sweepIntervalMs);
    this.sweepTimer.unref?.();
    return this;
  }

  stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Transitions any node past its heartbeat TTL offline and pauses its running tasks atomically. */
  sweepOffline() {
    const nowMs = this.clock();
    const nowIso = new Date(nowMs).toISOString();
    return this.store.tx(() => {
      const onlineNodes = this.store.db.prepare("SELECT node_id, last_seen_at, heartbeat_ttl_ms FROM nodes WHERE online = 1").all();
      const expired = [];
      for (const node of onlineNodes) {
        const lastSeenMs = Date.parse(node.last_seen_at);
        if (!Number.isFinite(lastSeenMs) || lastSeenMs + node.heartbeat_ttl_ms <= nowMs) {
          this.store.db.prepare("UPDATE nodes SET online = 0 WHERE node_id = ?").run(node.node_id);
          const running = this.store.db.prepare("SELECT task_id FROM node_tasks WHERE node_id = ? AND status = 'running'").all(node.node_id);
          if (running.length) {
            this.store.db.prepare("UPDATE node_tasks SET status = 'paused_offline', updated_at = ? WHERE node_id = ? AND status = 'running'")
              .run(nowIso, node.node_id);
          }
          const pausedTaskIds = running.map((row) => row.task_id);
          this.store.event({ type: "node", data: { nodeId: node.node_id, online: false, reason: "heartbeat_timeout", pausedTaskIds } });
          expired.push({ nodeId: node.node_id, pausedTaskIds });
        }
      }
      return expired;
    });
  }

  pair({
    nodeId = `node-${randomUUID().slice(0, 12)}`,
    name,
    mode = "personal_sandbox",
    hostname = null,
    platform = null,
    protocolVersion = "1.0.0",
    heartbeatTtlMs = this.defaultHeartbeatTtlMs,
  }) {
    const cleanId = String(nodeId ?? "").trim();
    if (!SAFE_ID.test(cleanId)) {
      throw codedError("INVALID_NODE", "nodeId must be 1-64 safe identifier characters", { statusCode: 400 });
    }
    const cleanName = String(name ?? "").trim();
    if (!cleanName || cleanName.length > 120) {
      throw codedError("INVALID_NODE", "name must be 1-120 characters", { statusCode: 400 });
    }
    if (!NODE_MODES.includes(mode)) {
      throw codedError("INVALID_NODE", `mode must be one of ${NODE_MODES.join(", ")}`, { statusCode: 400 });
    }
    const ttl = Number(heartbeatTtlMs);
    if (!Number.isFinite(ttl) || ttl < 10) {
      throw codedError("INVALID_NODE", "heartbeatTtlMs must be a positive number", { statusCode: 400 });
    }

    const token = `kwn_${cleanId}.${randomBytes(32).toString("base64url")}`;
    const tokenHash = hashToken(token);
    const now = this.nowIso();

    const node = this.store.tx(() => {
      const existing = this.store.db.prepare("SELECT node_id FROM nodes WHERE node_id = ?").get(cleanId);
      if (existing) {
        throw codedError("NODE_EXISTS", `Node ${cleanId} is already paired`, { statusCode: 409 });
      }
      this.store.db.prepare(`
        INSERT INTO nodes (
          node_id, name, mode, token_hash, online, protocol_version,
          hostname, platform, heartbeat_ttl_ms, last_seen_at, paired_at
        ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      `).run(cleanId, cleanName, mode, tokenHash, String(protocolVersion), hostname, platform, Math.round(ttl), now, now);
      this.store.event({ type: "node", data: { nodeId: cleanId, paired: true, online: false, mode } });
      return mapNode(this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(cleanId));
    });

    return { node, token };
  }

  verifyNodeToken(nodeId, bearerToken) {
    if (!nodeId || typeof bearerToken !== "string" || !bearerToken) return false;
    const row = this.store.db.prepare("SELECT token_hash FROM nodes WHERE node_id = ?").get(nodeId);
    if (!row) return false;
    return hashesEqual(row.token_hash, hashToken(bearerToken));
  }

  getNode(nodeId) {
    this.sweepOffline();
    return mapNode(this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId));
  }

  listNodes() {
    this.sweepOffline();
    return this.store.db.prepare("SELECT * FROM nodes ORDER BY paired_at DESC, rowid DESC").all().map(mapNode);
  }

  heartbeat(nodeId, { protocolVersion = null, hostname = null, platform = null, capabilities = null, grantedFolders = null } = {}) {
    this.sweepOffline();
    const now = this.nowIso();
    const cleanCaps = Array.isArray(capabilities)
      ? JSON.stringify(capabilities.map((item) => String(item).trim().slice(0, 80)).filter(Boolean).slice(0, 64))
      : null;
    const cleanFolders = Array.isArray(grantedFolders)
      ? JSON.stringify(grantedFolders.map((item) => String(item).trim().slice(0, 300)).filter(Boolean).slice(0, 64))
      : null;
    return this.store.tx(() => {
      const row = this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId);
      if (!row) throw codedError("NODE_NOT_FOUND", `Node ${nodeId} not found`, { statusCode: 404 });

      const wasOffline = row.online === 0;
      this.store.db.prepare(`
        UPDATE nodes
        SET online = 1,
            last_seen_at = ?,
            protocol_version = COALESCE(?, protocol_version),
            hostname = COALESCE(?, hostname),
            platform = COALESCE(?, platform),
            capabilities_json = COALESCE(?, capabilities_json),
            granted_folders_json = COALESCE(?, granted_folders_json)
        WHERE node_id = ?
      `).run(now, protocolVersion, hostname, platform, cleanCaps, cleanFolders, nodeId);

      // Resume paused_offline tasks and start queued tasks now that the node is online.
      const paused = this.store.db.prepare("SELECT task_id FROM node_tasks WHERE node_id = ? AND status = 'paused_offline'").all(nodeId);
      if (paused.length) {
        this.store.db.prepare("UPDATE node_tasks SET status = 'running', updated_at = ? WHERE node_id = ? AND status = 'paused_offline'")
          .run(now, nodeId);
      }
      const queued = this.store.db.prepare("SELECT task_id FROM node_tasks WHERE node_id = ? AND status = 'queued'").all(nodeId);
      if (queued.length) {
        this.store.db.prepare("UPDATE node_tasks SET status = 'running', updated_at = ? WHERE node_id = ? AND status = 'queued'")
          .run(now, nodeId);
      }

      const resumedTaskIds = paused.map((item) => item.task_id);
      const dispatchedTaskIds = queued.map((item) => item.task_id);
      if (wasOffline || resumedTaskIds.length || dispatchedTaskIds.length) {
        this.store.event({ type: "node", data: { nodeId, online: true, resumedTaskIds, dispatchedTaskIds } });
      }

      const node = mapNode(this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId));
      const resumedTasks = resumedTaskIds.map((id) => mapTask(this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ?").get(id)));
      const dispatchedTasks = dispatchedTaskIds.map((id) => mapTask(this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ?").get(id)));
      return { node, resumedTasks, dispatchedTasks };
    });
  }

  /** Enforces TLA+ NoRunningOnOfflineNode: pauses every running task on the node atomically. */
  markOffline(nodeId, { reason = "disconnect" } = {}) {
    const now = this.nowIso();
    return this.store.tx(() => {
      const row = this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId);
      if (!row) throw codedError("NODE_NOT_FOUND", `Node ${nodeId} not found`, { statusCode: 404 });

      this.store.db.prepare("UPDATE nodes SET online = 0 WHERE node_id = ?").run(nodeId);
      const running = this.store.db.prepare("SELECT task_id FROM node_tasks WHERE node_id = ? AND status = 'running'").all(nodeId);
      if (running.length) {
        this.store.db.prepare("UPDATE node_tasks SET status = 'paused_offline', updated_at = ? WHERE node_id = ? AND status = 'running'")
          .run(now, nodeId);
      }
      const pausedTaskIds = running.map((item) => item.task_id);
      this.store.event({ type: "node", data: { nodeId, online: false, reason: String(reason), pausedTaskIds } });
      const node = mapNode(this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId));
      const pausedTasks = pausedTaskIds.map((id) => mapTask(this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ?").get(id)));
      return { node, pausedTasks };
    });
  }

  dispatchTask({
    taskId = randomUUID(),
    nodeId,
    agentId = "default",
    runId = null,
    title,
    payload = {},
    offlineStatus = "queued",
  }) {
    this.sweepOffline();
    const cleanTitle = String(title ?? "").trim();
    if (!cleanTitle || cleanTitle.length > 240) {
      throw codedError("INVALID_TASK", "title must be 1-240 characters", { statusCode: 400 });
    }
    const cleanOffline = offlineStatus === "paused_offline" ? "paused_offline" : "queued";
    const now = this.nowIso();
    return this.store.tx(() => {
      const node = this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId);
      if (!node) throw codedError("NODE_NOT_FOUND", `Node ${nodeId} not found`, { statusCode: 404 });
      const status = node.online === 1 ? "running" : cleanOffline;
      this.store.db.prepare(`
        INSERT INTO node_tasks (
          task_id, node_id, agent_id, run_id, title, status, payload_json, exec_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(taskId, nodeId, String(agentId || "default"), runId, cleanTitle, status, JSON.stringify(payload ?? {}), now, now);
      this.store.event({ type: "node", data: { nodeId, taskId, status } });
      return mapTask(this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ?").get(taskId));
    });
  }

  /**
   * Selects the target node (explicit nodeId, or auto-selected online personal_sandbox / online node / most-recent paired node),
   * dispatches the task, and waits reactively for completion. If the node is offline (or drops offline), queues with
   * `paused_offline` status and returns immediately without blocking.
   */
  async dispatchAndWait({
    nodeId = null,
    action,
    payload = {},
    title = null,
    agentId = "coordinator",
    runId = null,
    timeoutMs = 30_000,
  } = {}) {
    this.sweepOffline();
    const cleanAction = String(action ?? payload?.kind ?? payload?.action ?? "").trim();
    if (!cleanAction) {
      throw codedError("INVALID_TASK", "action is required for dispatchAndWait", { statusCode: 400 });
    }

    let target = null;
    if (nodeId) {
      target = this.getNode(nodeId);
      if (!target) throw codedError("NODE_NOT_FOUND", `Node ${nodeId} not found`, { statusCode: 404 });
    } else {
      const all = this.listNodes();
      if (!all.length) {
        throw codedError("NO_PAIRED_NODE", "No paired execution node found. Pair a local PC node in Settings → Nodes first.", { statusCode: 404 });
      }
      const byRecent = (list) => [...list].sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
      const online = byRecent(all.filter((n) => n.online));
      target = online.find((n) => n.mode === "personal_sandbox")
        ?? online[0]
        ?? byRecent(all.filter((n) => n.mode === "personal_sandbox"))[0]
        ?? byRecent(all)[0];
    }

    const mergedPayload = {
      ...(payload && typeof payload === "object" ? payload : {}),
      kind: cleanAction,
      action: cleanAction,
    };
    const taskTitle = String(
      title || `${cleanAction}${mergedPayload.path ? ` ${mergedPayload.path}` : mergedPayload.command ? ` ${mergedPayload.command}` : ""}`
    ).trim().slice(0, 240);

    const task = this.dispatchTask({
      nodeId: target.nodeId,
      agentId,
      runId,
      title: taskTitle,
      payload: mergedPayload,
      offlineStatus: "paused_offline",
    });

    if (task.status === "paused_offline" || !target.online) {
      return {
        queued: true,
        offline: true,
        status: task.status,
        nodeId: target.nodeId,
        nodeName: target.name,
        task,
        message: `Node "${target.name}" (${target.nodeId}) is currently offline. Task "${task.title}" has been queued as paused_offline and will run automatically when it wakes up.`,
      };
    }

    const limitMs = Math.max(200, Math.min(180_000, Number(timeoutMs) || 30_000));
    return await new Promise((resolveWait) => {
      let settled = false;
      let timer = null;
      let unsubscribe = null;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (unsubscribe) unsubscribe();
        resolveWait(outcome);
      };

      const check = () => {
        const fresh = this.getTask(task.taskId);
        if (!fresh) {
          finish({ queued: false, offline: false, status: "failed", nodeId: target.nodeId, nodeName: target.name, task, error: "Task disappeared" });
          return;
        }
        if (fresh.status === "completed" || fresh.status === "failed") {
          finish({
            queued: false,
            offline: false,
            status: fresh.status,
            nodeId: target.nodeId,
            nodeName: target.name,
            task: fresh,
            result: fresh.result ?? null,
          });
          return;
        }
        if (fresh.status === "paused_offline") {
          finish({
            queued: true,
            offline: true,
            status: "paused_offline",
            nodeId: target.nodeId,
            nodeName: target.name,
            task: fresh,
            message: `Node "${target.name}" went offline while running "${fresh.title}". It is paused_offline and will resume automatically when the node wakes up.`,
          });
        }
      };

      unsubscribe = this.store.onChange(check);
      timer = setTimeout(() => {
        const fresh = this.getTask(task.taskId) ?? task;
        finish({
          queued: false,
          offline: fresh.status === "paused_offline",
          timedOut: true,
          status: fresh.status,
          nodeId: target.nodeId,
          nodeName: target.name,
          task: fresh,
          result: fresh.result ?? null,
          message: `Timed out waiting ${limitMs}ms for node "${target.name}" to finish "${fresh.title}" (current status: ${fresh.status}).`,
        });
      }, limitMs);
      timer.unref?.();

      check();
    });
  }

  getTask(taskId) {
    this.sweepOffline();
    return mapTask(this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ?").get(taskId));
  }

  listTasks(nodeId, { status = null } = {}) {
    this.sweepOffline();
    const node = this.store.db.prepare("SELECT node_id FROM nodes WHERE node_id = ?").get(nodeId);
    if (!node) throw codedError("NODE_NOT_FOUND", `Node ${nodeId} not found`, { statusCode: 404 });
    if (status !== null && !NODE_TASK_STATUSES.includes(status)) {
      throw codedError("INVALID_TASK", `status must be one of ${NODE_TASK_STATUSES.join(", ")}`, { statusCode: 400 });
    }
    const rows = status
      ? this.store.db.prepare("SELECT * FROM node_tasks WHERE node_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC").all(nodeId, status)
      : this.store.db.prepare("SELECT * FROM node_tasks WHERE node_id = ? ORDER BY created_at ASC, rowid ASC").all(nodeId);
    return rows.map(mapTask);
  }

  /** Enforces TLA+ TaskAtMostOnce & NoRunningOnOfflineNode on completion. */
  completeTask(nodeId, taskId, { status = "completed", summary = null, output = null, error = null } = {}) {
    this.sweepOffline();
    if (status !== "completed" && status !== "failed") {
      throw codedError("INVALID_TASK", "status must be 'completed' or 'failed'", { statusCode: 400 });
    }
    const now = this.nowIso();
    return this.store.tx(() => {
      const node = this.store.db.prepare("SELECT * FROM nodes WHERE node_id = ?").get(nodeId);
      if (!node) throw codedError("NODE_NOT_FOUND", `Node ${nodeId} not found`, { statusCode: 404 });
      const task = this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ? AND node_id = ?").get(taskId, nodeId);
      if (!task) throw codedError("TASK_NOT_FOUND", `Task ${taskId} not found on node ${nodeId}`, { statusCode: 404 });

      if (task.exec_count >= 1 || task.status === "completed" || task.status === "failed") {
        return { task: mapTask(task), replayed: true };
      }
      if (node.online !== 1) {
        throw codedError("NODE_OFFLINE", `Node ${nodeId} is offline; task ${taskId} cannot complete while offline`, { statusCode: 409 });
      }
      if (task.status !== "running") {
        throw codedError("TASK_NOT_RUNNING", `Task ${taskId} is ${task.status}, not running`, { statusCode: 409 });
      }

      const result = {
        ...(summary !== null && summary !== undefined ? { summary: String(summary) } : {}),
        ...(output !== null && output !== undefined ? { output } : {}),
        ...(error !== null && error !== undefined ? { error: String(error) } : {}),
      };
      const updated = this.store.db.prepare(`
        UPDATE node_tasks
        SET status = ?, exec_count = 1, result_json = ?, updated_at = ?, completed_at = ?
        WHERE task_id = ? AND node_id = ? AND status = 'running' AND exec_count = 0
      `).run(status, JSON.stringify(result), now, now, taskId, nodeId);

      const fresh = mapTask(this.store.db.prepare("SELECT * FROM node_tasks WHERE task_id = ?").get(taskId));
      if (updated.changes !== 1) return { task: fresh, replayed: true };
      this.store.event({ type: "node", data: { nodeId, taskId, status } });
      return { task: fresh, replayed: false };
    });
  }
}
