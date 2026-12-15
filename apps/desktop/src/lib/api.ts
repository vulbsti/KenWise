import type {
  ActionCardRecord,
  ApprovalCard,
  ApprovalDecisionAction,
  AttachmentRecord,
  ChatMessage,
  ClientPairingCode,
  FilesSettingsView,
  GitHistoryEntry,
  HarnessesView,
  LimitPolicyView,
  LookSettings,
  MandateAuditEntry,
  MemoryFileResponse,
  MemoryFileSummary,
  PairedClient,
  PairedNodeView,
  ProjectRecord,
  ScheduleKind,
  ScheduleRecord,
  SetupConnection,
  SetupProvider,
  SpecialistView,
  StandingMandate,
  TaskLiveState,
  TaskRecord,
  TaskStep,
} from "../types/api";

export class ApiError extends Error {
  status: number;
  code?: string | null;
  constructor(message: string, status: number, code?: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let onAuthMissing: (() => void) | null = null;
export function setAuthMissingHandler(fn: (() => void) | null): void {
  onAuthMissing = fn;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { cache: "no-store", ...init, headers });
  if (res.status === 401) {
    onAuthMissing?.();
  }
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    throw new ApiError(
      typeof data.error === "string" ? data.error : `HTTP ${res.status}`,
      res.status,
      typeof data.code === "string" ? data.code : null,
    );
  }
  return data as T;
}

export const api = {
  // Chat & Tasks
  sendMessage(payload: {
    conversationId: string;
    clientMessageId: string;
    text: string;
    attachmentIds?: string[];
  }) {
    return request<{ replayed: boolean; message: ChatMessage }>("/api/assistant/messages", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  loadEarlierMessages(conversationId: string, before: number) {
    return request<{ conversationId: string; messages: ChatMessage[]; earlier: boolean }>(
      `/api/assistant/conversation?conversationId=${encodeURIComponent(conversationId)}&before=${before}`,
    );
  },

  searchAll(query: string) {
    return request<{ query: string; hits: Array<Record<string, unknown>> }>(
      `/api/assistant/search?q=${encodeURIComponent(query)}`,
    );
  },

  taskCommand(taskId: string, payload: { commandId: string; type: "hold" | "carry_on"; expectedRevision: number }) {
    return request<{ replayed: boolean; task: TaskRecord }>(
      `/api/assistant/tasks/${encodeURIComponent(taskId)}/commands`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  taskSteps(taskId: string, before?: number) {
    const q = before ? `?before=${before}` : "";
    return request<{ steps: TaskStep[]; earlier: boolean; live?: TaskLiveState }>(
      `/api/assistant/tasks/${encodeURIComponent(taskId)}/steps${q}`,
    );
  },

  stepOutput(taskId: string, stepId: string) {
    return request<{ output?: { text?: string } | null }>(
      `/api/assistant/tasks/${encodeURIComponent(taskId)}/steps/${encodeURIComponent(stepId)}/output`,
    );
  },

  steerTask(taskId: string, payload: { clientMessageId: string; text: string; mode: "next" | "interrupt" | "after" }) {
    return request<{ replayed: boolean; message: ChatMessage; live?: TaskLiveState }>(
      `/api/assistant/tasks/${encodeURIComponent(taskId)}/messages`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  taskDrafts(taskId: string) {
    return request<{ files: Array<{ path: string; bytes?: number }> }>(
      `/api/assistant/tasks/${encodeURIComponent(taskId)}/drafts`,
    );
  },

  taskDraftContent(taskId: string, relPath: string) {
    return request<{ draft?: { text?: string; binary?: boolean; bytes?: number; modifiedAt?: string } | null }>(
      `/api/assistant/tasks/${encodeURIComponent(taskId)}/drafts?path=${encodeURIComponent(relPath)}`,
    );
  },

  // Projects
  listProjects() {
    return request<{ projects: ProjectRecord[] }>("/api/v1/projects");
  },
  createProject(payload: {
    title: string;
    slug?: string;
    description?: string;
    folderPath?: string;
    specialistId?: string;
  }) {
    return request<{ project: ProjectRecord }>("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  updateProject(projectId: string, patch: Partial<ProjectRecord>) {
    return request<{ project: ProjectRecord }>(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },
  deleteProject(projectId: string) {
    return request<{ deleted: boolean }>(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
    });
  },

  // Attachments
  async uploadAttachment(file: File, conversationId: string): Promise<{ attachment: AttachmentRecord; url: string }> {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    const dataBase64 = btoa(binary);
    return request<{ attachment: AttachmentRecord; url: string }>("/api/v1/attachments", {
      method: "POST",
      body: JSON.stringify({
        filename: file.name || `paste-${Date.now()}.png`,
        mimeType: file.type || "application/octet-stream",
        dataBase64,
        conversationId,
      }),
    });
  },

  deleteAttachment(attachmentId: string) {
    return request<{ deleted: boolean }>(`/api/v1/attachments/${encodeURIComponent(attachmentId)}`, {
      method: "DELETE",
    });
  },

  // Action Cards (Proactive)
  listActionCards(conversationId?: string) {
    const q = conversationId ? `?status=pending&conversationId=${encodeURIComponent(conversationId)}` : "?status=pending";
    return request<{ actionCards: ActionCardRecord[] }>(`/api/v1/action-cards${q}`);
  },
  resolveActionCard(cardId: string, decision: "accept" | "dismiss", note?: string) {
    return request<{ card: ActionCardRecord; executed?: boolean }>(
      `/api/v1/action-cards/${encodeURIComponent(cardId)}/resolve`,
      { method: "POST", body: JSON.stringify({ decision, note }) },
    );
  },

  // Schedules / Routines
  listSchedules() {
    return request<{ schedules: ScheduleRecord[] }>("/api/v1/schedules");
  },
  createSchedule(payload: {
    name: string;
    kind: ScheduleKind;
    cron?: string;
    runAt?: string;
    prompt?: string;
    agentId?: string;
    projectId?: string;
    conversationId?: string;
    enabled?: boolean;
  }) {
    return request<{ schedule: ScheduleRecord }>("/api/v1/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  updateSchedule(scheduleId: string, patch: Partial<ScheduleRecord>) {
    return request<{ schedule: ScheduleRecord }>(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },
  deleteSchedule(scheduleId: string) {
    return request<{ deleted: boolean }>(`/api/v1/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "DELETE",
    });
  },
  runScheduleNow(scheduleId: string) {
    return request<{ schedule: ScheduleRecord; actionCard?: ActionCardRecord }>(
      `/api/v1/schedules/${encodeURIComponent(scheduleId)}/run`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },

  // Approvals & Nodes
  listApprovals(status = "pending") {
    return request<{ approvals: ApprovalCard[] }>(`/api/v1/approvals?status=${encodeURIComponent(status)}`);
  },
  decideApproval(approvalId: string, decision: ApprovalDecisionAction, note?: string) {
    return request<{ approval: ApprovalCard }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: "POST", body: JSON.stringify({ decision, note }) },
    );
  },
  listMandates(status?: string) {
    const q = status ? `?status=${encodeURIComponent(status)}` : "";
    return request<{ mandates: StandingMandate[] }>(`/api/v1/mandates${q}`);
  },
  createMandate(payload: {
    title: string;
    description?: string;
    kind: string;
    agentId?: string;
    scopePrefix?: string;
    maxRunsPerWindow?: number;
    windowMs?: number;
    maxSpendUsd?: number;
    expiresAt?: string;
  }) {
    return request<{ mandate: StandingMandate }>("/api/v1/mandates", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  revokeMandate(mandateId: string, reason?: string) {
    return request<{ mandate: StandingMandate }>(`/api/v1/mandates/${encodeURIComponent(mandateId)}/revoke`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    });
  },
  getMandateAudit(mandateId: string) {
    return request<{ entries: MandateAuditEntry[] }>(`/api/v1/mandates/${encodeURIComponent(mandateId)}/audit`);
  },
  listNodes() {
    return request<{ nodes: PairedNodeView[] }>("/api/v1/nodes");
  },

  // Specialists & Evolution Diff Inspector
  listAgents() {
    return request<{ agents: SpecialistView[] }>("/api/v1/agents");
  },
  createAgent(payload: { name: string; description?: string; soul?: string; archetype?: string }) {
    return request<{ agent: SpecialistView }>("/api/v1/agents", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  agentDetail(agentId: string) {
    return request<{ agent: SpecialistView; context: Record<string, unknown> | null }>(
      `/api/v1/agents/${encodeURIComponent(agentId)}`,
    );
  },
  agentHistory(agentId: string) {
    return request<{ agentId: string; history: GitHistoryEntry[] }>(
      `/api/v1/agents/${encodeURIComponent(agentId)}/history?limit=25&diff=1`,
    );
  },
  revertAgent(agentId: string, payload: { commitSha?: string; evolutionId?: string }) {
    return request<{ agent: SpecialistView; revertCommitSha?: string }>(
      `/api/v1/agents/${encodeURIComponent(agentId)}/revert`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  // Active Memory & Deep Archive
  memoryIndex() {
    return request<{ path: string; content: string; files: MemoryFileSummary[] }>("/api/v1/memory/index");
  },
  readMemoryFile(relPath: string, withHistory = true) {
    const q = withHistory ? "&history=1&diff=1" : "";
    return request<MemoryFileResponse>(`/api/v1/memory/file?path=${encodeURIComponent(relPath)}${q}`);
  },
  writeMemoryFile(path: string, content: string, rationale?: string) {
    return request<{ path: string; commitSha: string; bytes: number }>("/api/v1/memory/file", {
      method: "PUT",
      body: JSON.stringify({ path, content, rationale }),
    });
  },
  revertMemory(path: string, commitSha: string) {
    return request<{ path: string; commitSha: string; revertCommitSha?: string; content?: string }>(
      "/api/v1/memory/revert",
      { method: "POST", body: JSON.stringify({ path, commitSha }) },
    );
  },
  searchArchive(query: string) {
    return request<{ items?: Array<Record<string, unknown>>; brief?: string }>(
      `/api/v1/memory/archive/search?q=${encodeURIComponent(query)}&limit=10`,
    );
  },

  // Accounts, Harnesses, Limits, Files, Clients, Look
  getSetup() {
    return request<{ providers: SetupProvider[]; connections: SetupConnection[] }>("/api/assistant/setup");
  },
  addApiKey(payload: { provider: string; key: string; label?: string | null }) {
    return request<{ connection: SetupConnection }>("/api/assistant/setup/connections", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  addEndpoint(payload: { name: string; baseUrl: string; api: string; model: string; key?: string }) {
    return request<{ connection: SetupConnection }>("/api/assistant/setup/endpoints", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  updateConnection(id: string, payload: { active?: boolean; label?: string }) {
    return request<{ connection: SetupConnection }>(`/api/assistant/setup/connections/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  deleteConnection(id: string) {
    return request<{ removed: boolean }>(`/api/assistant/setup/connections/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },
  startSignIn(provider: string) {
    return request<Record<string, unknown>>("/api/assistant/setup/signin", {
      method: "POST",
      body: JSON.stringify({ provider }),
    });
  },
  pollSignIn(attemptId: string) {
    return request<Record<string, unknown>>(`/api/assistant/setup/signin/${encodeURIComponent(attemptId)}`);
  },
  cancelSignIn(attemptId: string) {
    return request<Record<string, unknown>>(`/api/assistant/setup/signin/${encodeURIComponent(attemptId)}`, {
      method: "DELETE",
    });
  },
  submitSignInCode(attemptId: string, code: string) {
    return request<Record<string, unknown>>(`/api/assistant/setup/signin/${encodeURIComponent(attemptId)}/code`, {
      method: "POST",
      body: JSON.stringify({ code }),
    });
  },
  getLimit() {
    return request<LimitPolicyView>("/api/assistant/setup/limit");
  },
  saveLimit(payload: { choice?: string; monthlyCapUsd?: number | null }) {
    return request<LimitPolicyView>("/api/assistant/setup/limit", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  allowPaidNow() {
    return request<LimitPolicyView>("/api/assistant/setup/limit/allow", {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
  syncTimeZone() {
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const hour12 = Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 === true;
      if (timeZone) {
        void request("/api/assistant/setup/time-zone", {
          method: "POST",
          body: JSON.stringify({ timeZone, hour12 }),
        }).catch(() => {});
      }
    } catch {
      // ignore
    }
  },
  getHarnesses() {
    return request<HarnessesView>("/api/v1/harnesses");
  },
  updateHarnesses(payload: { enabled?: Record<string, boolean>; preferredWorker?: string; brainFallback?: string | null }) {
    return request<HarnessesView>("/api/v1/harnesses", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  rescanHarnesses() {
    return request<HarnessesView>("/api/v1/harnesses/rescan", {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
  getFiles() {
    return request<FilesSettingsView>("/api/assistant/files");
  },
  updateFiles(payload: { readRoots?: string[]; hidden?: string[] }) {
    return request<FilesSettingsView>("/api/assistant/files", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  grantFolder(folder: string, scope = "always") {
    return request<FilesSettingsView>("/api/assistant/files/grants", {
      method: "POST",
      body: JSON.stringify({ folder, scope }),
    });
  },
  revokeGrant(grantId: string) {
    return request<FilesSettingsView>(`/api/assistant/files/grants/${encodeURIComponent(grantId)}`, {
      method: "DELETE",
    });
  },
  listClients() {
    return request<{ clients: PairedClient[] }>("/api/v1/clients");
  },
  createPairCode(serverUrl?: string) {
    return request<ClientPairingCode>("/api/v1/clients/pair-code", {
      method: "POST",
      body: JSON.stringify({ serverUrl: serverUrl || window.location.origin }),
    });
  },
  revokeClient(clientId: string) {
    return request<{ revoked: boolean }>(`/api/v1/clients/${encodeURIComponent(clientId)}`, {
      method: "DELETE",
    });
  },
  saveLook(look: Partial<LookSettings>) {
    return request<{ look: Record<string, string> }>("/api/assistant/settings/look", {
      method: "POST",
      body: JSON.stringify({ look }),
    });
  },
};
