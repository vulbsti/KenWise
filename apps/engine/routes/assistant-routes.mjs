import { containerCli, containerProblem } from "../lib/place.mjs";
import { importSessions } from "../lib/outside-sessions.mjs";
import { lookups } from "../lib/ev-tools.mjs";
import { json, readJson, safeConversation } from "./http.mjs";

export function createStreamHub({
  store,
  assistantSupervisor,
  approvals,
  nodeManager,
  scheduler,
  projects,
  attachments,
  files,
  held,
}) {
  const streams = new Set();
  const rawStreams = new Set();
  const workConversation = new Map();
  let wsHub = null;
  let browserLiveLookup = null;

  function enrichLive(taskId) {
    const base = assistantSupervisor.live(taskId);
    const browser = typeof browserLiveLookup === "function" ? browserLiveLookup(taskId) : null;
    if (!browser) return base;
    return {
      ...base,
      ...(browser.liveViewUrl && !base.liveViewUrl ? { liveViewUrl: browser.liveViewUrl } : {}),
      ...(browser.browserUrl && !base.browserUrl ? { browserUrl: browser.browserUrl } : {}),
    };
  }

  function publicTask(task) {
    if (!task) return null;
    return {
      taskId: task.taskId,
      capability: task.input?.capability ?? null,
      title: task.input?.metadata?.title ?? "Background task",
      status: task.status,
      outcome: task.result?.report?.outcome ?? null,
      run: task.run ? { runId: task.run.runId, startedAt: task.run.startedAt } : null,
      result: task.result,
      artifacts: task.artifacts,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      revision: task.revision,
      contextManifestId: task.input?.metadata?.contextManifestId ?? null,
      brief: task.input?.metadata?.brief ?? null,
      request: task.input?.metadata?.sourceRequest ?? null,
      parentTaskId: task.input?.metadata?.parentTaskId ?? null,
      model: task.input?.metadata?.model ?? null,
      agentId: task.input?.metadata?.agentId ?? null,
      live: enrichLive(task.taskId),
      reviews: task.history
        .filter((event) => event.type === "review")
        .map(({ round, verdict, summary, missing }) => ({ round, verdict, summary, missing })),
      history: task.history,
    };
  }

  function streamedTask(task) {
    const { history, ...rest } = publicTask(task);
    return rest;
  }

  function publicMessage({ intent, ...message }) {
    const linkedAttachments = attachments ? attachments.list({ messageId: message.messageId, limit: 20 }) : [];
    return {
      ...message,
      readAs: intent?.readAs ?? [],
      ...(message.role === "user" ? { grants: files.grantsFrom(message.messageId) } : {}),
      ...(linkedAttachments.length ? { attachments: linkedAttachments } : {}),
      status: message.role === "user" ? "received" : message.replyTo ? "answered" : "update",
      toAgent: Boolean(message.clientMessageId?.startsWith("pane:")),
    };
  }

  const thinkingIn = (conversationId) => store.nextItem(conversationId) !== null;
  const isConversationWork = (task, conversationId) => task && (task.input?.metadata?.conversationId ?? "default") === conversationId;

  function conversationOfWork(workId) {
    if (!workConversation.has(workId)) {
      const row = store.db.prepare("SELECT conversation_id FROM work WHERE work_id = ?").get(workId);
      if (!row) return null;
      workConversation.set(workId, row.conversation_id ?? "default");
    }
    return workConversation.get(workId);
  }

  async function publicConversation(conversationId = "default", afterSequence = 0) {
    const all = store.listMessages(conversationId).map(publicMessage);
    return {
      messages: all.filter((message) => message.sequence > afterSequence),
      revision: all.at(-1)?.sequence ?? 0,
      thinking: thinkingIn(conversationId),
    };
  }

  async function streamSnapshot(conversationId) {
    const seq = store.lastSeq();
    const messages = store.messagesBefore(conversationId, undefined, 100);
    const ids = new Set([
      ...messages.flatMap((message) => message.work.map((link) => link.taskId)),
      ...store.db.prepare("SELECT work_id FROM work WHERE conversation_id = ? AND status <> 'completed' AND parent_id IS NULL").all(conversationId).map((row) => row.work_id),
    ]);
    const tasks = [];
    for (const id of ids) {
      const task = await assistantSupervisor.getTask(id).catch(() => null);
      if (isConversationWork(task, conversationId)) tasks.push(streamedTask(task));
    }
    const earlier = messages.length ? store.messagesBefore(conversationId, messages[0].sequence, 1).length > 0 : false;
    return {
      seq,
      data: {
        messages: messages.map(publicMessage),
        tasks,
        thinking: thinkingIn(conversationId),
        earlier,
        look: store.setting("look"),
        held: held.get(conversationId) ?? null,
        approvals: approvals.list({ status: "pending" }),
        nodes: nodeManager.listNodes(),
        actionCards: scheduler ? scheduler.listActionCards({ status: "pending" }) : [],
        projects: projects ? projects.list() : [],
        schedules: scheduler ? scheduler.listSchedules() : [],
        attachments: attachments ? attachments.list({ conversationId, limit: 50 }) : [],
      },
    };
  }

  async function streamChange(conversationId, after) {
    const events = store.eventsAfter(after);
    if (!events.length) return null;
    const messageIds = new Set();
    const workIds = new Set();
    const liveIds = new Set();
    const steps = [];
    const look = events.some((event) => event.type === "setting" && event.data?.key === "look");
    for (const event of events) {
      if (event.messageId) messageIds.add(event.messageId);
      if (event.type === "step" || event.type === "now") {
        if (conversationOfWork(event.workId) !== conversationId) continue;
        liveIds.add(event.workId);
        if (event.type === "step") steps.push({ taskId: event.workId, seq: event.seq, ...event.data });
      } else if (event.workId) {
        workIds.add(event.workId);
      }
    }
    const messages = new Map();
    for (const messageId of messageIds) {
      for (const message of store.messageWithReplies(messageId)) {
        if (message.conversationId !== conversationId) continue;
        messages.set(message.messageId, publicMessage(message));
        for (const link of message.work) workIds.add(link.taskId);
      }
    }
    const tasks = [];
    for (const workId of workIds) {
      const task = await assistantSupervisor.getTask(workId).catch(() => null);
      if (isConversationWork(task, conversationId)) tasks.push(streamedTask(task));
    }
    const live = [...liveIds].filter((id) => !workIds.has(id)).map((id) => enrichLive(id));
    const seq = events.at(-1).seq;
    const heldChanged = events.some((event) => event.type === "held" && event.conversationId === conversationId);
    const approvalsChanged = events.some((event) => event.type === "approval");
    const nodesChanged = events.some((event) => event.type === "node");
    const actionCardsChanged = events.some((event) => event.type === "action_card");
    const projectsChanged = events.some((event) => event.type === "project");
    const schedulesChanged = events.some((event) => event.type === "schedule");
    const attachmentsChanged = events.some((event) => event.type === "attachment" && (!event.conversationId || event.conversationId === conversationId));

    if (
      !messages.size && !tasks.length && !live.length && !steps.length && !look
      && !heldChanged && !approvalsChanged && !nodesChanged
      && !actionCardsChanged && !projectsChanged && !schedulesChanged && !attachmentsChanged
    ) {
      return { seq, data: null };
    }

    return {
      seq,
      data: {
        messages: [...messages.values()],
        tasks,
        ...(steps.length ? { steps } : {}),
        ...(live.length ? { live } : {}),
        thinking: thinkingIn(conversationId),
        ...(look ? { look: store.setting("look") } : {}),
        ...(heldChanged ? { held: held.get(conversationId) ?? null } : {}),
        ...(approvalsChanged ? { approvals: approvals.list({ status: "pending" }) } : {}),
        ...(nodesChanged ? { nodes: nodeManager.listNodes() } : {}),
        ...(actionCardsChanged && scheduler ? { actionCards: scheduler.listActionCards({ status: "pending" }) } : {}),
        ...(projectsChanged && projects ? { projects: projects.list() } : {}),
        ...(schedulesChanged && scheduler ? { schedules: scheduler.listSchedules() } : {}),
        ...(attachmentsChanged && attachments ? { attachments: attachments.list({ conversationId, limit: 50 }) } : {}),
      },
    };
  }

  function broadcast(conversationId, eventType, payload) {
    const frame = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const stream of streams) {
      if (conversationId === "*" || stream.conversationId === conversationId) {
        try { stream.write(frame); } catch {}
      }
    }
  }

  async function openStream(request, response, conversationId) {
    const asked = request.headers["last-event-id"];
    let after = asked !== undefined && /^\d+$/.test(asked) ? Number(asked) : null;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (type, id, data) => response.write(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const drained = () => new Promise((resolve) => {
      const done = () => { response.off("drain", done); response.off("close", done); resolve(); };
      response.on("drain", done);
      response.on("close", done);
    });

    if (after === null || after > store.lastSeq()) {
      const snapshot = await streamSnapshot(conversationId);
      send("snapshot", snapshot.seq, snapshot.data);
      after = snapshot.seq;
    }

    let busy = false;
    let again = false;
    let closed = false;
    const pump = async () => {
      if (busy) { again = true; return; }
      busy = true;
      try {
        do {
          again = false;
          for (let change = await streamChange(conversationId, after); change && !closed; change = await streamChange(conversationId, after)) {
            after = change.seq;
            if (change.data && !send("change", change.seq, change.data)) await drained();
          }
        } while (again && !closed);
      } catch (error) {
        if (!closed) console.error(`[${new Date().toISOString()}] Stream for ${conversationId} failed: ${error.message}`);
      } finally {
        busy = false;
      }
    };

    const stop = store.onChange(() => { if (!closed) void pump(); });
    const heartbeat = setInterval(() => response.write(": still here\n\n"), 20_000);
    const entry = {
      conversationId,
      write: (chunk) => { if (!closed) response.write(chunk); },
      end: () => response.end(),
    };
    streams.add(entry);
    request.on("close", () => {
      closed = true;
      stop();
      clearInterval(heartbeat);
      streams.delete(entry);
    });
    await pump();
  }

  return {
    publicTask,
    streamedTask,
    publicMessage,
    publicConversation,
    streamSnapshot,
    streamChange,
    openStream,
    setWsHub: (hub) => { wsHub = hub; },
    setBrowserLiveLookup: (fn) => { browserLiveLookup = fn; },
    emitDelta: (conversationId, payload) => {
      broadcast(conversationId, "assistant_delta", payload);
      wsHub?.broadcastDelta(payload, { conversationId });
    },
    emitToolStatus: (conversationId, payload) => {
      broadcast(conversationId, "tool_status", payload);
      wsHub?.broadcastToolStatus(payload, { conversationId });
    },
    emitActionCard: (conversationId, card) => {
      broadcast(conversationId || "*", "action_card", { card });
      wsHub?.broadcastActionCard(card, { conversationId: conversationId || "*" });
    },
    registerRaw: (entry) => rawStreams.add(entry),
    unregisterRaw: (entry) => rawStreams.delete(entry),
    closeAll: () => {
      for (const s of streams) { try { s.end(); } catch {} }
      for (const s of rawStreams) { try { s.end(); } catch {} }
    },
  };
}

export function createAssistantRoutes({
  store,
  assistantSupervisor,
  assistantWorkers,
  activeMemory,
  ensureArchive,
  files,
  attachments,
  streamHub,
  drainInbox,
  liveBrowserViewer = null,
}) {
  const filesView = async () => files.view({
    runtime: files.contained ? await containerProblem(containerCli()) : null,
  });

  return async function handleAssistantRoutes(request, response, url) {
    const { method } = request;
    const { pathname } = url;

    if (method === "GET" && pathname === "/api/assistant/conversation") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isInteger(after) || after < 0) throw Object.assign(new Error("after must be a non-negative integer"), { statusCode: 400 });
      const conversationId = safeConversation(url);
      if (url.searchParams.has("before")) {
        const before = Number(url.searchParams.get("before"));
        if (!Number.isInteger(before) || before < 1) throw Object.assign(new Error("before must be a positive integer"), { statusCode: 400 });
        const from = url.searchParams.has("from") ? Number(url.searchParams.get("from")) : null;
        if (from !== null && (!Number.isInteger(from) || from < 1 || from >= before)) throw Object.assign(new Error("from must be a positive integer below before"), { statusCode: 400 });
        const messages = store.messagesBefore(conversationId, before, from === null ? 100 : Math.min(before - from, 5_000));
        const earlier = messages.length ? store.messagesBefore(conversationId, messages[0].sequence, 1).length > 0 : false;
        return json(response, 200, { conversationId, messages: messages.map(streamHub.publicMessage), earlier });
      }
      return json(response, 200, { conversationId, ...(await streamHub.publicConversation(conversationId, after)) });
    }

    if (method === "GET" && pathname === "/api/assistant/stream") {
      return streamHub.openStream(request, response, safeConversation(url));
    }

    if (method === "POST" && pathname === "/api/assistant/settings/look") {
      const body = await readJson(request);
      const look = body?.look;
      if (!look || typeof look !== "object" || Array.isArray(look) || Object.keys(look).length > 20
        || !Object.entries(look).every(([key, value]) => /^[a-z]{1,20}$/.test(key) && typeof value === "string" && /^[a-z-]{1,20}$/.test(value))) {
        throw Object.assign(new Error("look must be a small object of short names"), { statusCode: 400 });
      }
      store.saveSetting("look", look);
      return json(response, 200, { look });
    }

    if (pathname === "/api/assistant/files" && method === "GET") return json(response, 200, await filesView());
    if (pathname === "/api/assistant/files" && method === "POST") {
      const body = await readJson(request);
      const list = (value, name) => {
        if (value === undefined) return undefined;
        if (!Array.isArray(value) || value.length > 100 || !value.every((item) => typeof item === "string" && item.length <= 1_000)) {
          throw Object.assign(new Error(`${name} must be a list of paths`), { statusCode: 400 });
        }
        return value;
      };
      try { files.saveLists({ readRoots: list(body?.readRoots, "readRoots"), hidden: list(body?.hidden, "hidden") }); }
      catch (error) { throw Object.assign(error, { statusCode: error.statusCode ?? 400 }); }
      return json(response, 200, await filesView());
    }
    if (pathname === "/api/assistant/files/grants" && method === "POST") {
      const body = await readJson(request);
      const task = body?.work ? await assistantSupervisor.getTask(String(body.work).replace(/^work:/, "")).catch(() => null) : null;
      if (body?.work && !task) throw Object.assign(new Error("No such work"), { statusCode: 404 });
      try { files.grant({ folder: body?.folder, scope: body?.scope ?? "always", task, source: "settings" }); }
      catch (error) { throw Object.assign(error, { statusCode: error.statusCode ?? 400 }); }
      return json(response, 200, await filesView());
    }
    const grantMatch = pathname.match(/^\/api\/assistant\/files\/grants\/([0-9a-f-]{36})$/);
    if (grantMatch && method === "DELETE") {
      if (!files.revoke(grantMatch[1])) throw Object.assign(new Error("No such grant"), { statusCode: 404 });
      return json(response, 200, await filesView());
    }

    if (method === "GET" && pathname === "/api/assistant/tasks") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isInteger(after) || after < 0) throw Object.assign(new Error("after must be a non-negative integer"), { statusCode: 400 });
      const snapshot = await assistantWorkers.snapshot();
      const conversationId = safeConversation(url);
      return json(response, 200, {
        revision: snapshot.revision,
        tasks: snapshot.tasks
          .filter((task) => task.revision > after && (task.input?.metadata?.conversationId ?? "default") === conversationId)
          .map(streamHub.publicTask),
      });
    }

    const browserMatch = /^\/api\/assistant\/tasks\/([^/]+)\/browser-(view|stream|input|status)$/.exec(pathname);
    if (browserMatch && liveBrowserViewer) {
      const taskId = decodeURIComponent(browserMatch[1]);
      const action = browserMatch[2];
      if ((action === "input" && method === "POST") || (action !== "input" && method === "GET")) {
        const body = action === "input" ? await readJson(request).catch(() => ({})) : undefined;
        return liveBrowserViewer.handleHttpRequest(request, response, { taskId, action, body });
      }
    }

    if (method === "GET" && /^\/api\/assistant\/tasks\/[^/]+\/steps$/.test(pathname)) {
      const taskId = decodeURIComponent(pathname.slice("/api/assistant/tasks/".length, -"/steps".length));
      const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
      if (before !== undefined && (!Number.isInteger(before) || before < 1)) throw Object.assign(new Error("before must be a positive integer"), { statusCode: 400 });
      return json(response, 200, { ...assistantSupervisor.steps(taskId, { before }), live: assistantSupervisor.live(taskId) });
    }

    if (method === "POST" && /^\/api\/assistant\/tasks\/[^/]+\/messages$/.test(pathname)) {
      const taskId = decodeURIComponent(pathname.slice("/api/assistant/tasks/".length, -"/messages".length));
      const body = await readJson(request);
      const clientMessageId = String(body.clientMessageId ?? "");
      const text = String(body.text ?? "").trim();
      const mode = body.mode ?? "next";
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(clientMessageId)) throw Object.assign(new Error("A safe clientMessageId is required"), { statusCode: 400 });
      if (!text || text.length > 4000) throw Object.assign(new Error("text must be 1-4000 characters"), { statusCode: 400 });
      if (!["next", "interrupt", "after"].includes(mode)) throw Object.assign(new Error("mode must be next, interrupt or after"), { statusCode: 400 });
      const task = await assistantSupervisor.getTask(taskId);
      const conversationId = task.input?.metadata?.conversationId;
      if (!conversationId || task.input?.capability !== "openclaw-general-v1") throw Object.assign(new Error("Only work in a conversation can be told something"), { statusCode: 400 });
      let status = null;
      const { message, replayed } = store.tx(() => {
        const saved = store.toAgent({ conversationId, clientMessageId, text, workId: taskId });
        if (!saved.replayed) status = assistantSupervisor.instruct({ taskId, text, source: saved.message.messageId });
        return saved;
      });
      if (message.content !== text) throw Object.assign(new Error("clientMessageId belongs to different message text"), { statusCode: 409 });
      if (status === "queued") assistantWorkers.dispatch(taskId);
      else if (status && mode !== "after") assistantWorkers.steer(taskId, { mode });
      return json(response, replayed ? 200 : 202, { replayed, message: streamHub.publicMessage(message), live: assistantSupervisor.live(taskId) });
    }

    if (method === "GET" && /^\/api\/assistant\/tasks\/[^/]+\/steps\/[^/]+\/output$/.test(pathname)) {
      const [taskId, stepId] = pathname.slice("/api/assistant/tasks/".length, -"/output".length).split("/steps/").map(decodeURIComponent);
      await assistantSupervisor.getTask(taskId);
      return json(response, 200, { output: assistantWorkers.stepOutput(taskId, stepId) });
    }

    if (method === "GET" && /^\/api\/assistant\/tasks\/[^/]+\/drafts$/.test(pathname)) {
      const taskId = decodeURIComponent(pathname.slice("/api/assistant/tasks/".length, -"/drafts".length));
      if (url.searchParams.has("path")) return json(response, 200, { draft: await assistantWorkers.draft(taskId, url.searchParams.get("path")) });
      return json(response, 200, { files: await assistantWorkers.drafts(taskId), reviewed: false });
    }

    if (method === "POST" && /^\/api\/assistant\/tasks\/[^/]+\/commands$/.test(pathname)) {
      const taskId = decodeURIComponent(pathname.slice("/api/assistant/tasks/".length, -"/commands".length));
      const body = await readJson(request);
      const commandId = String(body.commandId ?? "");
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(commandId)) throw Object.assign(new Error("A safe commandId is required"), { statusCode: 400 });
      if (body.type !== "hold" && body.type !== "carry_on") throw Object.assign(new Error("type must be hold or carry_on"), { statusCode: 400 });
      const expectedRevision = body.expectedRevision;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw Object.assign(new Error("expectedRevision must be a non-negative integer"), { statusCode: 400 });
      const result = body.type === "hold"
        ? await assistantWorkers.holdTask({ taskId, commandId, expectedRevision, reason: "user-requested" })
        : await assistantWorkers.carryOnTask({ taskId, commandId, expectedRevision });
      const snapshot = await assistantWorkers.snapshot();
      return json(response, 200, { replayed: result.replayed, revision: snapshot.revision, task: streamHub.publicTask(result.task) });
    }

    if (method === "GET" && pathname === "/api/assistant/search") {
      const query = String(url.searchParams.get("q") ?? "").slice(0, 500);
      const hits = lookups({ store, supervisor: assistantSupervisor, activeMemory, ensureArchive }).search(query, { limit: 30, mark: true });
      return json(response, 200, { query, hits });
    }

    if (method === "POST" && pathname === "/api/assistant/import") {
      const body = await readJson(request);
      const imported = importSessions(store, { source: body?.source, path: body?.path });
      return json(response, 200, imported);
    }

    if (method === "GET" && pathname.startsWith("/api/assistant/artifacts/")) {
      const artifactId = decodeURIComponent(pathname.slice("/api/assistant/artifacts/".length));
      const artifact = await assistantSupervisor.readArtifact(artifactId);
      const preview = url.searchParams.get("preview") === "1" && artifact.filename.endsWith(".md");
      response.writeHead(200, {
        "Content-Type": artifact.filename.endsWith(".md") ? "text/markdown; charset=utf-8" : "application/octet-stream",
        "Content-Length": artifact.contents.length,
        "Content-Disposition": `${preview ? "inline" : "attachment"}; filename="${artifact.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
        "Cache-Control": "no-store",
        "X-EV-Artifact-SHA256": artifact.receipt.sha256,
      });
      return response.end(artifact.contents);
    }

    if (method === "POST" && pathname === "/api/assistant/messages") {
      const body = await readJson(request);
      const clientMessageId = String(body.clientMessageId ?? "");
      const conversationId = String(body.conversationId ?? "default");
      const text = String(body.text ?? "").trim();
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(clientMessageId) || /^(update|pane):/.test(clientMessageId)) {
        throw Object.assign(new Error("A safe clientMessageId is required"), { statusCode: 400 });
      }
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(conversationId)) {
        throw Object.assign(new Error("A safe conversationId is required"), { statusCode: 400 });
      }
      if (!text) throw Object.assign(new Error("text is required"), { statusCode: 400 });
      if (text.length > 8000) throw Object.assign(new Error("text must not exceed 8000 characters"), { statusCode: 400 });
      const { message, replayed } = store.receive({ conversationId, clientMessageId, text });
      if (message.conversationId !== conversationId) throw Object.assign(new Error("clientMessageId belongs to another conversation"), { statusCode: 409 });
      if (message.content !== text) throw Object.assign(new Error("clientMessageId belongs to different message text"), { statusCode: 409 });
      if (!replayed && attachments && Array.isArray(body.attachmentIds) && body.attachmentIds.length) {
        attachments.attachToMessage(body.attachmentIds, message.messageId);
      }
      void drainInbox(conversationId);
      const { intent, ...saved } = message;
      return json(response, replayed ? 200 : 202, { replayed, message: { ...saved, status: "received" } });
    }

    return false;
  };
}
