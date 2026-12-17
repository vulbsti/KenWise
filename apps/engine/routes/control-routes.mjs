import { MAX_ATTACHMENT_BYTES } from "../lib/attachments.mjs";
import { json, readBody, readJson } from "./http.mjs";

export function nodeScopedRouteNodeId(method, pathname) {
  const match = /^\/api\/v1\/nodes\/([^/]+)\/(heartbeat|offline|approvals|tasks(?:\/[^/]+\/complete)?)$/.exec(pathname);
  if (!match) return null;
  const [, rawId, tail] = match;
  if (tail === "tasks" && method !== "GET") return null;
  if ((tail === "heartbeat" || tail === "offline" || tail === "approvals" || tail.endsWith("/complete")) && method !== "POST") return null;
  return decodeURIComponent(rawId);
}

export function createControlRoutes({
  store,
  approvals,
  nodeManager,
  clientTokens,
  harnesses,
  agentRegistry,
  scheduler,
  projects,
  attachments,
  streamHub,
  wsHub = null,
}) {
  function openNodeTaskStream(request, response, nodeId, status) {
    const node = nodeManager.getNode(nodeId);
    if (!node) throw Object.assign(new Error(`Node ${nodeId} not found`), { statusCode: 404, code: "NODE_NOT_FOUND" });
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const push = () => {
      const current = nodeManager.getNode(nodeId);
      const tasks = nodeManager.listTasks(nodeId, { status });
      response.write(`event: tasks\ndata: ${JSON.stringify({ nodeId, online: Boolean(current?.online), tasks })}\n\n`);
    };
    push();
    let closed = false;
    const stop = store.onChange(() => { if (!closed) { try { push(); } catch {} } });
    const heartbeat = setInterval(() => response.write(": ping\n\n"), 20_000);
    const entry = { end: () => response.end() };
    streamHub.registerRaw(entry);
    request.on("close", () => {
      closed = true;
      stop();
      clearInterval(heartbeat);
      streamHub.unregisterRaw(entry);
    });
  }

  return async function handleControlRoutes(request, response, url) {
    const { method } = request;
    const { pathname } = url;
    if (!pathname.startsWith("/api/v1/")) return false;

    // --- Approvals ---
    if (pathname === "/api/v1/approvals" && method === "GET") {
      const status = url.searchParams.get("status") ?? null;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 100;
      return json(response, 200, { approvals: approvals.list({ status, limit }) });
    }
    if (pathname === "/api/v1/approvals" && method === "POST") {
      const body = await readJson(request);
      const proposal = {
        approvalId: body.approvalId,
        runId: body.runId ?? null,
        agentId: body.agentId ?? null,
        tier: body.tier ?? "tier1_confirm",
        kind: body.kind ?? "external_action",
        title: body.title,
        summary: body.summary,
        targetPath: body.targetPath ?? null,
        previewDiff: body.previewDiff ?? null,
        payload: body.payload ?? (body.content !== undefined ? { content: body.content } : body.newContent !== undefined ? { content: body.newContent } : {}),
        expiresAt: body.expiresAt ?? null,
        scope: body.scope ?? null,
        spendUsd: body.spendUsd ?? 0,
      };
      if (body.autoApproveTier2 === true) {
        const result = await approvals.proposeAndMaybeExecute({ ...proposal, autoApproveTier2: true });
        return json(response, 201, result);
      }
      const approval = approvals.propose(proposal);
      return json(response, 201, { approval });
    }
    const decideMatch = /^\/api\/v1\/approvals\/([^/]+)\/decide$/.exec(pathname);
    if (decideMatch && method === "POST") {
      const body = await readJson(request);
      const result = await approvals.decide(decodeURIComponent(decideMatch[1]), {
        decision: body.decision,
        note: body.note ?? null,
      });
      return json(response, 200, result);
    }

    // --- Tier 2 Scoped Standing Mandates ---
    if (pathname === "/api/v1/mandates" && method === "GET") {
      const status = url.searchParams.get("status") ?? null;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 100;
      return json(response, 200, { mandates: approvals.listMandates({ status, limit }) });
    }
    if (pathname === "/api/v1/mandates" && method === "POST") {
      const body = await readJson(request);
      const mandate = approvals.createMandate({
        mandateId: body.mandateId,
        title: body.title,
        description: body.description ?? "",
        kind: body.kind ?? "external_action",
        agentId: body.agentId ?? null,
        scopePrefix: body.scopePrefix ?? null,
        maxRunsPerWindow: body.maxRunsPerWindow ?? 10,
        windowMs: body.windowMs ?? 3_600_000,
        maxSpendUsd: body.maxSpendUsd ?? null,
        expiresAt: body.expiresAt ?? null,
      });
      return json(response, 201, { mandate });
    }
    const mandateAuditMatch = /^\/api\/v1\/mandates\/([^/]+)\/audit$/.exec(pathname);
    if (mandateAuditMatch && method === "GET") {
      const mandateId = decodeURIComponent(mandateAuditMatch[1]);
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 100;
      return json(response, 200, { entries: approvals.listMandateAudit(mandateId, { limit }) });
    }
    const mandateRevokeMatch = /^\/api\/v1\/mandates\/([^/]+)\/revoke$/.exec(pathname);
    if (mandateRevokeMatch && method === "POST") {
      const mandateId = decodeURIComponent(mandateRevokeMatch[1]);
      const body = await readJson(request).catch(() => ({}));
      const mandate = approvals.revokeMandate(mandateId, { reason: body.reason ?? null });
      return json(response, 200, { mandate });
    }
    const mandateGetMatch = /^\/api\/v1\/mandates\/([^/]+)$/.exec(pathname);
    if (mandateGetMatch && method === "GET") {
      const mandate = approvals.getMandate(decodeURIComponent(mandateGetMatch[1]));
      if (!mandate) throw Object.assign(new Error("Mandate not found"), { statusCode: 404, code: "MANDATE_NOT_FOUND" });
      return json(response, 200, { mandate });
    }

    // --- Nodes ---
    if (pathname === "/api/v1/nodes" && method === "GET") {
      return json(response, 200, { nodes: nodeManager.listNodes() });
    }
    if (pathname === "/api/v1/nodes/pair" && method === "POST") {
      const body = await readJson(request);
      const paired = nodeManager.pair({
        nodeId: body.nodeId,
        name: body.name,
        mode: body.mode ?? "personal_sandbox",
        hostname: body.hostname ?? null,
        platform: body.platform ?? null,
        protocolVersion: body.protocolVersion ?? "1.0.0",
        heartbeatTtlMs: body.heartbeatTtlMs,
      });
      return json(response, 201, paired);
    }
    const heartbeatMatch = /^\/api\/v1\/nodes\/([^/]+)\/heartbeat$/.exec(pathname);
    if (heartbeatMatch && method === "POST") {
      const body = await readJson(request).catch(() => ({}));
      const capabilities = Array.isArray(body.capabilities)
        ? body.capabilities
        : typeof body.capabilitiesJson === "string" ? (() => { try { return JSON.parse(body.capabilitiesJson); } catch { return null; } })() : null;
      const grantedFolders = Array.isArray(body.grantedFolders)
        ? body.grantedFolders
        : typeof body.grantedFoldersJson === "string" ? (() => { try { return JSON.parse(body.grantedFoldersJson); } catch { return null; } })() : null;
      const result = nodeManager.heartbeat(decodeURIComponent(heartbeatMatch[1]), {
        protocolVersion: body.protocolVersion ?? null,
        hostname: body.hostname ?? null,
        platform: body.platform ?? null,
        capabilities,
        grantedFolders,
      });
      return json(response, 200, result);
    }
    const nodeApprovalMatch = /^\/api\/v1\/nodes\/([^/]+)\/approvals$/.exec(pathname);
    if (nodeApprovalMatch && method === "POST") {
      const nodeId = decodeURIComponent(nodeApprovalMatch[1]);
      const node = nodeManager.getNode(nodeId);
      if (!node) throw Object.assign(new Error(`Node ${nodeId} not found`), { statusCode: 404, code: "NODE_NOT_FOUND" });
      const body = await readJson(request);
      const proposal = {
        approvalId: body.approvalId,
        runId: body.runId ?? null,
        agentId: body.agentId ?? `node:${nodeId}`,
        tier: "tier1_confirm",
        kind: body.kind === "external_action" ? "external_action" : "node_file_patch",
        title: body.title,
        summary: body.summary,
        targetPath: body.targetPath ?? null,
        previewDiff: body.previewDiff ?? null,
        payload: { ...(body.payload ?? {}), nodeId },
        expiresAt: body.expiresAt ?? null,
        scope: body.scope ?? body.targetPath ?? null,
        spendUsd: body.spendUsd ?? 0,
        autoApproveTier2: body.autoApproveTier2 !== false,
      };
      const result = typeof approvals.proposeAndMaybeExecute === "function"
        ? await approvals.proposeAndMaybeExecute(proposal)
        : { approval: approvals.propose(proposal), executed: false };
      return json(response, 201, result);
    }
    const offlineMatch = /^\/api\/v1\/nodes\/([^/]+)\/offline$/.exec(pathname);
    if (offlineMatch && method === "POST") {
      const body = await readJson(request).catch(() => ({}));
      const result = nodeManager.markOffline(decodeURIComponent(offlineMatch[1]), { reason: body.reason ?? "disconnect" });
      return json(response, 200, result);
    }
    const nodeTasksMatch = /^\/api\/v1\/nodes\/([^/]+)\/tasks$/.exec(pathname);
    if (nodeTasksMatch && method === "GET") {
      const nodeId = decodeURIComponent(nodeTasksMatch[1]);
      const status = url.searchParams.get("status") ?? null;
      if (url.searchParams.get("stream") === "1" || String(request.headers.accept ?? "").includes("text/event-stream")) {
        openNodeTaskStream(request, response, nodeId, status);
        return;
      }
      const node = nodeManager.getNode(nodeId);
      if (!node) throw Object.assign(new Error(`Node ${nodeId} not found`), { statusCode: 404, code: "NODE_NOT_FOUND" });
      return json(response, 200, { nodeId, online: node.online, tasks: nodeManager.listTasks(nodeId, { status }) });
    }
    if (nodeTasksMatch && method === "POST") {
      const nodeId = decodeURIComponent(nodeTasksMatch[1]);
      const body = await readJson(request);
      const task = nodeManager.dispatchTask({
        taskId: body.taskId,
        nodeId,
        agentId: body.agentId ?? "default",
        runId: body.runId ?? null,
        title: body.title,
        payload: body.payload ?? {},
      });
      if (task.status === "running") wsHub?.pushTaskToNode?.(nodeId, task);
      return json(response, 201, { task });
    }
    const completeMatch = /^\/api\/v1\/nodes\/([^/]+)\/tasks\/([^/]+)\/complete$/.exec(pathname);
    if (completeMatch && method === "POST") {
      const nodeId = decodeURIComponent(completeMatch[1]);
      const taskId = decodeURIComponent(completeMatch[2]);
      const body = await readJson(request).catch(() => ({}));
      const result = nodeManager.completeTask(nodeId, taskId, {
        status: body.status ?? "completed",
        summary: body.summary ?? null,
        output: body.output ?? null,
        error: body.error ?? null,
      });
      return json(response, 200, result);
    }

    // --- Clients ---
    if (pathname === "/api/v1/clients/pair-code" && method === "POST") {
      const body = await readJson(request).catch(() => ({}));
      const forwardedProto = String(request.headers["x-forwarded-proto"] ?? "").trim().toLowerCase();
      const forwardedHost = String(request.headers["x-forwarded-host"] ?? "").trim();
      const inferredOrigin = forwardedHost
        ? `${forwardedProto === "https" ? "https" : "http"}://${forwardedHost}`
        : request.headers.host ? `http://${request.headers.host}` : null;
      const pairing = clientTokens.createPairCode({
        label: body.label ?? null,
        serverUrl: body.serverUrl ?? inferredOrigin,
        ttlMs: body.ttlMs,
      });
      return json(response, 201, pairing);
    }
    if (pathname === "/api/v1/clients/exchange" && method === "POST") {
      const body = await readJson(request);
      const rateKey = request.socket?.remoteAddress || "global";
      const exchanged = clientTokens.exchangePairCode({
        code: body.code,
        name: body.name,
        platform: body.platform ?? null,
        rateKey,
      });
      return json(response, 201, exchanged);
    }
    if (pathname === "/api/v1/clients" && method === "GET") {
      return json(response, 200, { clients: clientTokens.listClients() });
    }
    const clientMatch = /^\/api\/v1\/clients\/([^/]+)$/.exec(pathname);
    if (clientMatch && method === "DELETE") {
      return json(response, 200, clientTokens.revokeClient(decodeURIComponent(clientMatch[1])));
    }

    // --- Harnesses ---
    if (pathname === "/api/v1/harnesses" && method === "GET") {
      await harnesses.scanned;
      return json(response, 200, harnesses.view());
    }
    if (pathname === "/api/v1/harnesses" && method === "POST") {
      await harnesses.scanned;
      const body = await readJson(request);
      return json(response, 200, harnesses.update(body));
    }
    if (pathname === "/api/v1/harnesses/rescan" && method === "POST") {
      await harnesses.scan();
      return json(response, 200, harnesses.view());
    }

    // --- Agents ---
    if (method === "GET" && pathname === "/api/v1/agents") {
      return json(response, 200, { agents: agentRegistry.list() });
    }
    if (method === "POST" && pathname === "/api/v1/agents") {
      const body = await readJson(request);
      const agent = agentRegistry.create({
        agentId: body.agentId ?? body.agent_id,
        name: body.name,
        archetype: body.archetype ?? "openclaw_specialist",
        description: body.description,
        soul: body.soul,
        userBrief: body.userBrief ?? body.user_brief,
        skills: body.skills,
        config: body.config,
        nodeId: body.nodeId ?? null,
      });
      return json(response, 201, { agent });
    }
    const agentMatch = /^\/api\/v1\/agents\/([^/]+)(?:\/(evolutions|history|evolve|revert))?$/.exec(pathname);
    if (agentMatch) {
      const agentId = decodeURIComponent(agentMatch[1]);
      const sub = agentMatch[2] ?? null;
      if (method === "GET" && !sub) {
        const agent = agentRegistry.get(agentId);
        if (!agent) throw Object.assign(new Error(`No agent "${agentId}"`), { statusCode: 404, code: "AGENT_NOT_FOUND" });
        return json(response, 200, { agent, context: agentRegistry.readSpecialistContext(agentId) });
      }
      if (method === "GET" && sub === "evolutions") {
        const includeDiff = url.searchParams.get("diff") === "1";
        return json(response, 200, { evolutions: agentRegistry.evolutionHistory(agentId, { includeDiff }) });
      }
      if (method === "GET" && sub === "history") {
        const includeDiff = url.searchParams.get("diff") !== "0";
        const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 25;
        return json(response, 200, { agentId, history: agentRegistry.history(agentId, { includeDiff, limit }) });
      }
      if (method === "POST" && sub === "evolve") {
        const body = await readJson(request);
        const evolution = agentRegistry.queueEvolution(agentId, { rationale: body.rationale, files: body.files });
        return json(response, 201, { evolution });
      }
      if (method === "POST" && sub === "revert") {
        const body = await readJson(request);
        if (body.commitSha) {
          return json(response, 200, agentRegistry.revert(agentId, String(body.commitSha)));
        }
        return json(response, 200, agentRegistry.revertEvolution(agentId, String(body.evolutionId ?? "")));
      }
    }

    // --- Proactive Schedules ---
    if (pathname === "/api/v1/schedules" && method === "GET") {
      const enabled = url.searchParams.has("enabled") ? url.searchParams.get("enabled") === "true" || url.searchParams.get("enabled") === "1" : null;
      const kind = url.searchParams.get("kind") || null;
      const projectId = url.searchParams.get("projectId") || null;
      return json(response, 200, { schedules: scheduler.listSchedules({ enabled, kind, projectId }) });
    }
    if (pathname === "/api/v1/schedules" && method === "POST") {
      const body = await readJson(request);
      const schedule = scheduler.createSchedule({
        scheduleId: body.scheduleId,
        name: body.name,
        kind: body.kind ?? "routine",
        cron: body.cron ?? null,
        runAt: body.runAt ?? null,
        prompt: body.prompt ?? "",
        agentId: body.agentId ?? null,
        projectId: body.projectId ?? null,
        conversationId: body.conversationId ?? "default",
        enabled: body.enabled !== false,
      });
      return json(response, 201, { schedule });
    }
    const scheduleMatch = /^\/api\/v1\/schedules\/([^/]+)(?:\/(run|runs))?$/.exec(pathname);
    if (scheduleMatch) {
      const scheduleId = decodeURIComponent(scheduleMatch[1]);
      const sub = scheduleMatch[2] ?? null;
      if (method === "GET" && !sub) {
        const schedule = scheduler.getSchedule(scheduleId);
        if (!schedule) throw Object.assign(new Error(`Schedule ${scheduleId} not found`), { statusCode: 404, code: "SCHEDULE_NOT_FOUND" });
        return json(response, 200, { schedule, runs: scheduler.listRuns(scheduleId, { limit: 10 }) });
      }
      if (method === "PATCH" && !sub) {
        const body = await readJson(request);
        return json(response, 200, { schedule: scheduler.updateSchedule(scheduleId, body) });
      }
      if (method === "DELETE" && !sub) {
        return json(response, 200, scheduler.deleteSchedule(scheduleId));
      }
      if (method === "POST" && sub === "run") {
        const result = await scheduler.runNow(scheduleId, { manual: true });
        return json(response, 200, result);
      }
      if (method === "GET" && sub === "runs") {
        const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 25;
        return json(response, 200, { scheduleId, runs: scheduler.listRuns(scheduleId, { limit }) });
      }
    }

    // --- Proactive Action Cards ---
    if (pathname === "/api/v1/action-cards" && method === "GET") {
      const status = url.searchParams.get("status") ?? null;
      const conversationId = url.searchParams.get("conversationId") ?? null;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 100;
      return json(response, 200, { actionCards: scheduler.listActionCards({ status, conversationId, limit }) });
    }
    const actionCardMatch = /^\/api\/v1\/action-cards\/([^/]+)\/resolve$/.exec(pathname);
    if (actionCardMatch && method === "POST") {
      const body = await readJson(request);
      const decision = body.decision ?? body.action;
      const result = await scheduler.resolveActionCard(decodeURIComponent(actionCardMatch[1]), {
        decision,
        note: body.note ?? null,
      });
      return json(response, 200, result);
    }

    // --- Explicit Projects ---
    if (pathname === "/api/v1/projects" && method === "GET") {
      return json(response, 200, { projects: projects.list() });
    }
    if (pathname === "/api/v1/projects" && method === "POST") {
      const body = await readJson(request);
      const project = projects.create({
        projectId: body.projectId,
        slug: body.slug ?? null,
        title: body.title,
        description: body.description ?? "",
        folderPath: body.folderPath ?? null,
        specialistId: body.specialistId ?? null,
        conversationId: body.conversationId ?? null,
      });
      return json(response, 201, { project });
    }
    const projectMatch = /^\/api\/v1\/projects\/([^/]+)$/.exec(pathname);
    if (projectMatch) {
      const projectId = decodeURIComponent(projectMatch[1]);
      if (method === "GET") {
        const project = projects.get(projectId);
        if (!project) throw Object.assign(new Error(`Project "${projectId}" not found`), { statusCode: 404, code: "PROJECT_NOT_FOUND" });
        return json(response, 200, { project });
      }
      if (method === "PATCH") {
        const body = await readJson(request);
        return json(response, 200, { project: projects.update(projectId, body) });
      }
      if (method === "DELETE") {
        return json(response, 200, projects.remove(projectId));
      }
    }

    // --- Multimodal Attachments ---
    if (pathname === "/api/v1/attachments" && method === "GET") {
      const conversationId = url.searchParams.get("conversationId") ?? null;
      const messageId = url.searchParams.get("messageId") ?? null;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 100;
      return json(response, 200, { attachments: attachments.list({ conversationId, messageId, limit }) });
    }
    if (pathname === "/api/v1/attachments" && method === "POST") {
      const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
      let attachment;
      if (contentType.includes("application/json")) {
        // Base64 expands ~1.34x
        const body = await readJson(request, Math.ceil(MAX_ATTACHMENT_BYTES * 1.45));
        attachment = await attachments.save({
          conversationId: body.conversationId ?? url.searchParams.get("conversationId") ?? "default",
          messageId: body.messageId ?? null,
          filename: body.filename ?? "upload.bin",
          mimeType: body.mimeType ?? "application/octet-stream",
          dataBase64: body.dataBase64 ?? body.data ?? null,
          text: body.text ?? null,
          awaitArchive: body.awaitArchive === true,
        });
      } else {
        const buffer = await readBody(request, MAX_ATTACHMENT_BYTES);
        const rawName = request.headers["x-filename"] ?? url.searchParams.get("filename") ?? "upload.bin";
        const filename = (() => { try { return decodeURIComponent(String(rawName)); } catch { return String(rawName); } })();
        attachment = await attachments.save({
          conversationId: String(request.headers["x-conversation-id"] ?? url.searchParams.get("conversationId") ?? "default"),
          messageId: request.headers["x-message-id"] ? String(request.headers["x-message-id"]) : null,
          filename,
          mimeType: contentType || String(request.headers["x-mime-type"] ?? "application/octet-stream"),
          buffer,
          awaitArchive: url.searchParams.get("awaitArchive") === "1",
        });
      }
      return json(response, 201, {
        attachment,
        url: `/api/v1/attachments/${encodeURIComponent(attachment.attachmentId)}`,
      });
    }
    const attachmentMatch = /^\/api\/v1\/attachments\/([^/]+)$/.exec(pathname);
    if (attachmentMatch) {
      const attachmentId = decodeURIComponent(attachmentMatch[1]);
      if (method === "GET") {
        const { attachment, buffer } = attachments.readFile(attachmentId);
        const safeName = attachment.filename.replace(/[^A-Za-z0-9._-]/g, "_");
        response.writeHead(200, {
          "Content-Type": attachment.mimeType,
          "Content-Length": buffer.length,
          "Content-Disposition": `inline; filename="${safeName}"`,
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        });
        return response.end(buffer);
      }
      if (method === "DELETE") {
        return json(response, 200, await attachments.remove(attachmentId));
      }
    }

    // --- Conversations listing ---
    if (pathname === "/api/v1/conversations" && method === "GET") {
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 50;
      return json(response, 200, { conversations: store.listConversations(limit) });
    }

    return false;
  };
}
