import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, setAuthMissingHandler } from "../lib/api";
import { KenWiseTransportClient } from "../lib/ws";
import type {
  ActionCardRecord,
  ApprovalCard,
  AttachmentRecord,
  ChatMessage,
  DesktopEngineStatus,
  HarnessesView,
  HeldState,
  LookSettings,
  PairedNodeView,
  ProjectRecord,
  ScheduleRecord,
  SetupConnection,
  SetupProvider,
  SpecialistView,
  TaskRecord,
  TaskStep,
  ToolStatusEvent,
} from "../types/api";

const LOOK_STORAGE_KEY = "kenwise.look.v2";
const CONVERSATIONS_KEY = "kenwise.conversations.v1";

export interface ConversationEntry {
  id: string;
  title: string;
  projectId?: string | null;
}

export interface StreamingMessageState {
  messageId: string;
  text: string;
  done: boolean;
}

const DEFAULT_LOOK: LookSettings = {
  theme: "dark",
  accent: "sky",
  density: "cosy",
  font: "sans",
};

function readInitialLook(): LookSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(LOOK_STORAGE_KEY) || "{}") as Partial<LookSettings>;
    return {
      theme: raw.theme === "light" ? "light" : "dark",
      accent: ["sky", "iris", "mint", "amber", "rose", "mono"].includes(raw.accent ?? "")
        ? (raw.accent as LookSettings["accent"])
        : "sky",
      density: raw.density === "compact" ? "compact" : "cosy",
      font: ["sans", "serif", "mono"].includes(raw.font ?? "") ? (raw.font as LookSettings["font"]) : "sans",
    };
  } catch {
    return { ...DEFAULT_LOOK };
  }
}

function normalizeServerLook(raw?: Record<string, string> | null): Partial<LookSettings> {
  if (!raw || typeof raw !== "object") return {};
  const next: Partial<LookSettings> = {};
  if (raw.theme === "light" || raw.theme === "frost" || raw.theme === "dawn") next.theme = "light";
  else if (raw.theme === "dark" || raw.theme === "aurora" || raw.theme === "graphite") next.theme = "dark";
  if (raw.accent && ["sky", "iris", "mint", "amber", "rose", "mono"].includes(raw.accent)) {
    next.accent = raw.accent as LookSettings["accent"];
  }
  if (raw.density === "compact" || raw.density === "cosy") next.density = raw.density;
  if (raw.font === "sans" || raw.font === "serif" || raw.font === "mono") next.font = raw.font;
  return next;
}

function readSavedConversations(): ConversationEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(CONVERSATIONS_KEY) || "[]") as ConversationEntry[];
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch {
    // ignore
  }
  return [{ id: "default", title: "General" }];
}

export function useKenWiseStore() {
  const initialConv = (() => {
    const fromUrl = new URLSearchParams(window.location.search).get("conversation");
    return fromUrl && /^[A-Za-z0-9._:-]{1,128}$/.test(fromUrl) ? fromUrl : "default";
  })();

  const [conversationId, setConversationId] = useState<string>(initialConv);
  const [conversations, setConversations] = useState<ConversationEntry[]>(readSavedConversations);
  const [connectionState, setConnectionState] = useState<"connecting" | "live" | "lost">("connecting");
  const [authMissing, setAuthMissing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [loaded, setLoaded] = useState(false);

  const [messagesMap, setMessagesMap] = useState<Map<string, ChatMessage>>(() => new Map());
  const [pendingMap, setPendingMap] = useState<Map<string, ChatMessage>>(() => new Map());
  const [tasksMap, setTasksMap] = useState<Map<string, TaskRecord>>(() => new Map());
  const [stepsMap, setStepsMap] = useState<Map<string, TaskStep[]>>(() => new Map());
  const [thinking, setThinking] = useState(false);
  const [earlier, setEarlier] = useState(false);
  const [held, setHeld] = useState<HeldState | null>(null);

  // Live streaming state
  const [streaming, setStreaming] = useState<StreamingMessageState | null>(null);
  const [toolStatuses, setToolStatuses] = useState<ToolStatusEvent[]>([]);

  // Control plane entities
  const [approvals, setApprovals] = useState<ApprovalCard[]>([]);
  const [actionCards, setActionCards] = useState<ActionCardRecord[]>([]);
  const [snoozedCards, setSnoozedCards] = useState<Set<string>>(() => new Set());
  const [nodes, setNodes] = useState<PairedNodeView[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [agents, setAgents] = useState<SpecialistView[]>([]);
  const [attachmentsById, setAttachmentsById] = useState<Map<string, AttachmentRecord>>(() => new Map());

  // Setup & Desktop bridge
  const [setupLoaded, setSetupLoaded] = useState(false);
  const [providers, setProviders] = useState<SetupProvider[]>([]);
  const [connections, setConnections] = useState<SetupConnection[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessesView>({
    harnesses: [],
    preferredWorker: "auto",
    brainFallback: null,
  });
  const [desktopStatus, setDesktopStatus] = useState<DesktopEngineStatus | null>(null);
  const [look, setLook] = useState<LookSettings>(readInitialLook);

  // Track notified IDs so OS notifications only fire once per event
  const notifiedApprovals = useRef<Set<string>>(new Set());
  const notifiedCards = useRef<Set<string>>(new Set());
  const completedTasks = useRef<Set<string>>(new Set());

  // Apply theme attributes to documentElement
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.theme = look.theme;
    el.dataset.accent = look.accent;
    el.dataset.density = look.density;
    el.dataset.font = look.font;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", look.theme === "light" ? "#f6f7f9" : "#0b0d12");
    try {
      localStorage.setItem(LOOK_STORAGE_KEY, JSON.stringify(look));
    } catch {
      // ignore
    }
  }, [look]);

  // Persist conversation list
  useEffect(() => {
    try {
      localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(conversations));
    } catch {
      // ignore
    }
  }, [conversations]);

  // Sync badge count to Electron system tray
  const pendingApprovalCount = useMemo(
    () => approvals.filter((a) => a.status === "pending").length,
    [approvals],
  );
  const pendingActionCardCount = useMemo(
    () => actionCards.filter((c) => c.status === "pending" && !snoozedCards.has(c.cardId)).length,
    [actionCards, snoozedCards],
  );

  useEffect(() => {
    void window.kenwiseDesktop?.setBadgeCount?.(pendingApprovalCount + pendingActionCardCount).catch(() => {});
  }, [pendingApprovalCount, pendingActionCardCount]);

  const updateLook = useCallback((patch: Partial<LookSettings>) => {
    setLook((prev) => {
      const next = { ...prev, ...patch };
      void api.saveLook(next).catch(() => {});
      return next;
    });
  }, []);

  const flashStatus = useCallback((msg: string, ms = 4500) => {
    setStatusMessage(msg);
    if (ms > 0) {
      window.setTimeout(() => {
        setStatusMessage((curr) => (curr === msg ? "" : curr));
      }, ms);
    }
  }, []);

  const refreshAuxData = useCallback(async () => {
    const [setupRes, harnessRes, projRes, schedRes, agentRes, desktopRes] = await Promise.allSettled([
      api.getSetup(),
      api.getHarnesses(),
      api.listProjects(),
      api.listSchedules(),
      api.listAgents(),
      window.kenwiseDesktop?.engineStatus?.() ?? Promise.resolve(null),
    ]);
    if (setupRes.status === "fulfilled") {
      setProviders(setupRes.value.providers ?? []);
      setConnections(setupRes.value.connections ?? []);
      setSetupLoaded(true);
    }
    if (harnessRes.status === "fulfilled") {
      setHarnesses(harnessRes.value);
    }
    if (projRes.status === "fulfilled") {
      setProjects(projRes.value.projects ?? []);
    }
    if (schedRes.status === "fulfilled") {
      setSchedules(schedRes.value.schedules ?? []);
    }
    if (agentRes.status === "fulfilled") {
      setAgents(agentRes.value.agents ?? []);
    }
    if (desktopRes.status === "fulfilled" && desktopRes.value) {
      setDesktopStatus(desktopRes.value);
    }
  }, []);

  useEffect(() => {
    setAuthMissingHandler(() => setAuthMissing(true));
    api.syncTimeZone();
    void refreshAuxData();
    return () => setAuthMissingHandler(null);
  }, [refreshAuxData]);

  // Connect SSE stream per active conversationId
  useEffect(() => {
    setLoaded(false);
    setStreaming(null);
    setToolStatuses([]);
    setMessagesMap(new Map());
    setTasksMap(new Map());

    const client = new KenWiseTransportClient(conversationId, {
      onStatus: (st) => {
        setConnectionState(st);
        if (st === "live") setAuthMissing(false);
      },
      onSnapshot: (data) => {
        const nextMsgs = new Map<string, ChatMessage>();
        for (const m of data.messages ?? []) {
          if (m?.messageId) nextMsgs.set(m.messageId, m);
        }
        setMessagesMap(nextMsgs);

        const nextTasks = new Map<string, TaskRecord>();
        for (const t of data.tasks ?? []) {
          if (t?.taskId) {
            nextTasks.set(t.taskId, t);
            if (t.status === "completed") completedTasks.current.add(t.taskId);
          }
        }
        setTasksMap(nextTasks);

        if (Array.isArray(data.attachments)) {
          setAttachmentsById((prev) => {
            const next = new Map(prev);
            for (const att of data.attachments!) next.set(att.attachmentId, att);
            return next;
          });
        }
        if (Array.isArray(data.approvals)) {
          const pend = data.approvals.filter((a) => a?.status === "pending");
          for (const a of pend) notifiedApprovals.current.add(a.approvalId);
          setApprovals(pend);
        }
        if (Array.isArray(data.actionCards)) {
          for (const c of data.actionCards) notifiedCards.current.add(c.cardId);
          setActionCards(data.actionCards);
        }
        if (Array.isArray(data.nodes)) setNodes(data.nodes);
        if (Array.isArray(data.projects)) setProjects(data.projects);
        if (Array.isArray(data.schedules)) setSchedules(data.schedules);
        if (data.look) {
          const normalized = normalizeServerLook(data.look);
          if (Object.keys(normalized).length) setLook((prev) => ({ ...prev, ...normalized }));
        }
        setThinking(Boolean(data.thinking));
        setEarlier(Boolean(data.earlier));
        setHeld(data.held ?? null);
        setLoaded(true);
      },
      onChange: (data) => {
        if (data.messages?.length) {
          setMessagesMap((prev) => {
            const next = new Map(prev);
            for (const m of data.messages!) {
              if (m?.messageId) next.set(m.messageId, m);
            }
            return next;
          });
          setPendingMap((prev) => {
            if (!prev.size) return prev;
            const next = new Map(prev);
            for (const m of data.messages!) {
              if (m.clientMessageId) next.delete(m.clientMessageId);
            }
            return next;
          });
          // Clear ephemeral streaming text once persisted assistant message lands
          if (data.messages.some((m) => m.role === "assistant")) {
            setStreaming(null);
            setToolStatuses([]);
          }
        }
        if (data.tasks?.length) {
          setTasksMap((prev) => {
            const next = new Map(prev);
            for (const t of data.tasks!) {
              if (!t?.taskId) continue;
              const existing = next.get(t.taskId);
              if (!existing || (t.revision ?? 0) >= (existing.revision ?? 0)) {
                next.set(t.taskId, { ...t, history: t.history ?? existing?.history });
              }
              if (t.status === "completed" && !completedTasks.current.has(t.taskId)) {
                completedTasks.current.add(t.taskId);
                void window.kenwiseDesktop?.notifyEvent?.({
                  kind: "task_completed",
                  id: t.taskId,
                  title: `Task delivered: ${t.title}`,
                  body: t.result?.summary || "Background work completed.",
                }).catch(() => {});
              }
            }
            return next;
          });
        }
        if (data.live?.length) {
          setTasksMap((prev) => {
            const next = new Map(prev);
            for (const live of data.live!) {
              if (!live.taskId) continue;
              const existing = next.get(live.taskId);
              if (existing) next.set(live.taskId, { ...existing, live });
            }
            return next;
          });
        }
        if (data.steps?.length) {
          setStepsMap((prev) => {
            const next = new Map(prev);
            for (const step of data.steps!) {
              const cur = next.get(step.taskId) ?? [];
              const merged = new Map(cur.map((s) => [s.seq, s]));
              merged.set(step.seq, step);
              next.set(step.taskId, [...merged.values()].sort((a, b) => a.seq - b.seq));
            }
            return next;
          });
        }
        if (typeof data.thinking === "boolean") {
          setThinking(data.thinking);
          if (!data.thinking) {
            setStreaming((curr) => (curr?.done ? null : curr));
          }
        }
        if ("held" in data) setHeld(data.held ?? null);
        if (Array.isArray(data.approvals)) {
          const pend = data.approvals.filter((a) => a?.status === "pending");
          for (const a of pend) {
            if (!notifiedApprovals.current.has(a.approvalId)) {
              notifiedApprovals.current.add(a.approvalId);
              void window.kenwiseDesktop?.notifyApproval?.({
                approvalId: a.approvalId,
                title: a.title,
                summary: a.summary,
              }).catch(() => {});
            }
          }
          setApprovals(pend);
        }
        if (Array.isArray(data.actionCards)) {
          for (const c of data.actionCards) {
            if (c.status === "pending" && !notifiedCards.current.has(c.cardId)) {
              notifiedCards.current.add(c.cardId);
              void window.kenwiseDesktop?.notifyEvent?.({
                kind: "proactive_card",
                id: c.cardId,
                title: c.title,
                body: c.summary,
              }).catch(() => {});
            }
          }
          setActionCards(data.actionCards);
        }
        if (Array.isArray(data.nodes)) setNodes(data.nodes);
        if (Array.isArray(data.projects)) setProjects(data.projects);
        if (Array.isArray(data.schedules)) setSchedules(data.schedules);
      },
      onDelta: (ev) => {
        if (ev.conversationId && ev.conversationId !== conversationId) return;
        setStreaming((prev) => {
          if (!prev || prev.messageId !== ev.messageId) {
            return { messageId: ev.messageId, text: ev.delta || "", done: Boolean(ev.done) };
          }
          return {
            messageId: ev.messageId,
            text: prev.text + (ev.delta || ""),
            done: Boolean(ev.done),
          };
        });
      },
      onToolStatus: (ev) => {
        if (ev.conversationId && ev.conversationId !== conversationId) return;
        setToolStatuses((prev) => {
          const idx = prev.findIndex((item) => item.tool === ev.tool && item.label === ev.label);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = ev;
            return copy;
          }
          return [...prev.slice(-6), ev];
        });
      },
      onActionCard: (card) => {
        setActionCards((prev) => {
          const exists = prev.some((c) => c.cardId === card.cardId);
          return exists ? prev.map((c) => (c.cardId === card.cardId ? card : c)) : [card, ...prev];
        });
        if (card.status === "pending" && !notifiedCards.current.has(card.cardId)) {
          notifiedCards.current.add(card.cardId);
          void window.kenwiseDesktop?.notifyEvent?.({
            kind: "proactive_card",
            id: card.cardId,
            title: card.title,
            body: card.summary,
          }).catch(() => {});
        }
      },
    });

    client.start();
    return () => client.stop();
  }, [conversationId]);

  const sendMessage = useCallback(
    async (text: string, uploadedAttachments: AttachmentRecord[] = [], targetConvId?: string) => {
      const trimmed = text.trim();
      if (!trimmed && !uploadedAttachments.length) return;
      const conv = targetConvId || conversationId;
      const clientMessageId = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const bodyText = trimmed || `Attached ${uploadedAttachments.map((a) => a.filename).join(", ")}`;
      const attachmentIds = uploadedAttachments.map((a) => a.attachmentId);

      if (uploadedAttachments.length) {
        setAttachmentsById((prev) => {
          const next = new Map(prev);
          for (const att of uploadedAttachments) next.set(att.attachmentId, att);
          return next;
        });
      }

      if (conv === conversationId) {
        const optimistic: ChatMessage = {
          messageId: clientMessageId,
          clientMessageId,
          conversationId: conv,
          sequence: Number.MAX_SAFE_INTEGER - 1,
          role: "user",
          content: bodyText,
          createdAt,
          attachments: uploadedAttachments,
          attachmentIds,
          pending: true,
        };
        setPendingMap((prev) => new Map(prev).set(clientMessageId, optimistic));
        setToolStatuses([]);
      }

      try {
        const res = await api.sendMessage({
          conversationId: conv,
          clientMessageId,
          text: bodyText,
          ...(attachmentIds.length ? { attachmentIds } : {}),
        });
        if (conv === conversationId) {
          setPendingMap((prev) => {
            const next = new Map(prev);
            next.delete(clientMessageId);
            return next;
          });
          if (res.message?.messageId) {
            setMessagesMap((prev) => new Map(prev).set(res.message.messageId, { ...res.message, attachments: uploadedAttachments }));
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        flashStatus(`Message not sent: ${msg}`);
        if (conv === conversationId) {
          setPendingMap((prev) => {
            const cur = prev.get(clientMessageId);
            if (!cur) return prev;
            const next = new Map(prev);
            next.set(clientMessageId, { ...cur, failed: true });
            return next;
          });
        }
      }
    },
    [conversationId, flashStatus],
  );

  // Wire Quick-Capture IPC from Electron main process
  useEffect(() => {
    const off = window.kenwiseDesktop?.onQuickCaptureSubmit?.((payload) => {
      if (payload?.text) {
        void sendMessage(payload.text, [], payload.conversationId || conversationId);
      }
    });
    return () => off?.();
  }, [conversationId, sendMessage]);

  const loadEarlier = useCallback(async () => {
    const all = [...messagesMap.values()];
    if (!all.length || !earlier) return;
    const minSeq = Math.min(...all.map((m) => m.sequence));
    if (!Number.isFinite(minSeq) || minSeq <= 1) return;
    try {
      const res = await api.loadEarlierMessages(conversationId, minSeq);
      setMessagesMap((prev) => {
        const next = new Map(prev);
        for (const m of res.messages ?? []) next.set(m.messageId, m);
        return next;
      });
      setEarlier(Boolean(res.earlier));
    } catch (err) {
      flashStatus(`Could not load earlier messages: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [conversationId, earlier, flashStatus, messagesMap]);

  const switchConversation = useCallback((id: string, title?: string, projectId?: string | null) => {
    setConversationId(id);
    setConversations((prev) => {
      if (prev.some((c) => c.id === id)) return prev;
      return [{ id, title: title || id, projectId: projectId ?? null }, ...prev];
    });
  }, []);

  const createConversation = useCallback(() => {
    const id = `conv-${Date.now().toString(36)}`;
    const title = `Conversation ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    setConversations((prev) => [{ id, title }, ...prev]);
    setConversationId(id);
  }, []);

  const holdOrResumeTask = useCallback(
    async (task: TaskRecord, type: "hold" | "carry_on") => {
      try {
        const res = await api.taskCommand(task.taskId, {
          commandId: crypto.randomUUID(),
          type,
          expectedRevision: task.revision,
        });
        if (res.task?.taskId) {
          setTasksMap((prev) => new Map(prev).set(res.task.taskId, res.task));
        }
      } catch (err) {
        flashStatus(err instanceof Error ? err.message : String(err));
      }
    },
    [flashStatus],
  );

  const loadTaskSteps = useCallback(async (taskId: string) => {
    try {
      const res = await api.taskSteps(taskId);
      setStepsMap((prev) => new Map(prev).set(taskId, res.steps ?? []));
      if (res.live) {
        setTasksMap((prev) => {
          const cur = prev.get(taskId);
          if (!cur) return prev;
          return new Map(prev).set(taskId, { ...cur, live: res.live });
        });
      }
    } catch (err) {
      flashStatus(`Could not load steps: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [flashStatus]);

  const decideApproval = useCallback(
    async (approvalId: string, decision: "approve" | "dismiss") => {
      try {
        await api.decideApproval(approvalId, decision);
        setApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId));
        flashStatus(decision === "approve" ? "Approval applied." : "Approval dismissed.");
      } catch (err) {
        flashStatus(err instanceof Error ? err.message : String(err));
      }
    },
    [flashStatus],
  );

  const resolveActionCard = useCallback(
    async (cardId: string, decision: "accept" | "dismiss" | "snooze") => {
      if (decision === "snooze") {
        setSnoozedCards((prev) => new Set(prev).add(cardId));
        flashStatus("Card snoozed for this session.");
        return;
      }
      try {
        await api.resolveActionCard(cardId, decision);
        setActionCards((prev) => prev.filter((c) => c.cardId !== cardId));
        flashStatus(decision === "accept" ? "Action accepted." : "Action dismissed.");
      } catch (err) {
        flashStatus(err instanceof Error ? err.message : String(err));
      }
    },
    [flashStatus],
  );

  const messages = useMemo(() => {
    const confirmed = [...messagesMap.values()].sort((a, b) => a.sequence - b.sequence);
    const confirmedClientIds = new Set(confirmed.map((m) => m.clientMessageId).filter(Boolean));
    const pending = [...pendingMap.values()]
      .filter((p) => !p.clientMessageId || !confirmedClientIds.has(p.clientMessageId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return [...confirmed, ...pending];
  }, [messagesMap, pendingMap]);

  const tasks = useMemo(
    () => [...tasksMap.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
    [tasksMap],
  );

  const visibleActionCards = useMemo(
    () => actionCards.filter((c) => c.status === "pending" && !snoozedCards.has(c.cardId)),
    [actionCards, snoozedCards],
  );

  const hasModelConfigured = useMemo(() => {
    if (connections.length > 0) return true;
    return Boolean(
      harnesses.brainFallback &&
        harnesses.harnesses.some((h) => h.id === harnesses.brainFallback && h.available && h.enabled),
    );
  }, [connections, harnesses]);

  return {
    conversationId,
    conversations,
    switchConversation,
    createConversation,
    connectionState,
    authMissing,
    statusMessage,
    flashStatus,
    loaded,
    messages,
    tasks,
    tasksMap,
    stepsMap,
    thinking,
    earlier,
    held,
    streaming,
    toolStatuses,
    approvals,
    actionCards: visibleActionCards,
    nodes,
    projects,
    setProjects,
    schedules,
    setSchedules,
    agents,
    setAgents,
    attachmentsById,
    setupLoaded,
    providers,
    connections,
    harnesses,
    desktopStatus,
    look,
    updateLook,
    hasModelConfigured,
    pendingApprovalCount,
    pendingActionCardCount,
    sendMessage,
    loadEarlier,
    holdOrResumeTask,
    loadTaskSteps,
    decideApproval,
    resolveActionCard,
    refreshAuxData,
  };
}
