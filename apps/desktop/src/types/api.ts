import type {
  ActionCard,
  ActionCardStatus,
  AgentArchetype,
  AgentRecord,
  AgentStatus,
  ApprovalCard,
  ApprovalDecisionAction,
  ApprovalStatus,
  ApprovalTier,
  AssistantDeltaEvent,
  Attachment,
  AttachmentKind,
  ClientPairingCode,
  EngineConnectionMode,
  EngineEventEnvelope,
  EnvironmentInfo,
  HarnessInfo,
  MandateAuditEntry,
  MandateStatus,
  MessageRecord,
  MessageRole,
  NodeMode,
  NodeStatus,
  PairedClient,
  Project,
  RunRecord,
  RunStatus,
  Schedule,
  ScheduleKind,
  StandingMandate,
  ToolStatusEvent,
  ToolStatusState,
  WorkerRunnerKind,
  WsTicketResponse,
} from "@protocol";

export type {
  ActionCard,
  ActionCardStatus,
  AgentArchetype,
  AgentRecord,
  AgentStatus,
  ApprovalCard,
  ApprovalDecisionAction,
  ApprovalStatus,
  ApprovalTier,
  AssistantDeltaEvent,
  Attachment,
  AttachmentKind,
  ClientPairingCode,
  EngineConnectionMode,
  EngineEventEnvelope,
  EnvironmentInfo,
  HarnessInfo,
  MandateAuditEntry,
  MandateStatus,
  MessageRecord,
  MessageRole,
  NodeMode,
  NodeStatus,
  PairedClient,
  Project,
  RunRecord,
  RunStatus,
  Schedule,
  ScheduleKind,
  StandingMandate,
  ToolStatusEvent,
  ToolStatusState,
  WorkerRunnerKind,
  WsTicketResponse,
};

export type ProjectRecord = Project;
export type ScheduleRecord = Schedule & {
  runAt?: string | null;
  conversationId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};
export type ActionCardRecord = ActionCard;
export type AttachmentRecord = Attachment & { url?: string };

export interface ChatWorkLink {
  taskId: string;
}

export interface ChatGrant {
  id: string;
  shown: string;
  scope: string;
  taken?: boolean;
}

export interface ChatMessage {
  messageId: string;
  clientMessageId?: string;
  conversationId: string;
  sequence: number;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  replyTo?: string | null;
  taskId?: string | null;
  work?: ChatWorkLink[];
  grants?: ChatGrant[];
  readAs?: Array<{ workId?: string; text: string }>;
  attachments?: AttachmentRecord[];
  attachmentIds?: string[];
  status?: string;
  toAgent?: boolean;
  pending?: boolean;
  failed?: boolean;
}

export interface TaskStep {
  id?: string;
  seq: number;
  taskId: string;
  kind: string;
  label: string;
  startedAt?: string;
  endedAt?: string;
  failed?: boolean;
  cut?: boolean;
  accepted?: boolean;
}

export interface TaskArtifact {
  artifactId: string;
  relativePath?: string;
  title?: string;
}

export interface TaskLiveState {
  taskId?: string;
  now?: string;
  nowAt?: string;
  model?: string;
  browserUrl?: string;
  liveViewUrl?: string;
  queued?: string[];
  step?: { running?: boolean; startedAt?: string };
}

export interface TaskRecord {
  taskId: string;
  capability?: string | null;
  title: string;
  status: string;
  outcome?: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
  parentTaskId?: string | null;
  model?: string | null;
  brief?: { objective?: string; successCriteria?: string[] } | null;
  request?: string | null;
  live?: TaskLiveState | null;
  artifacts?: TaskArtifact[];
  reviews?: Array<{ round?: number; verdict?: string; summary?: string; missing?: string[] }>;
  result?: {
    summary?: string;
    report?: {
      outcome?: string;
      goal?: string;
      answer?: string;
      limitations?: string[];
      checks?: string[];
      evidence?: Array<{ title?: string; url?: string; supports?: string; observedAt?: string }>;
    };
  } | null;
  history?: Array<{ type: string; question?: string }>;
}

export interface PairedNodeView extends NodeStatus {
  capabilities?: string[];
  grantedFolders?: string[];
}

export interface SpecialistView extends AgentRecord {
  description?: string;
  dir?: string;
  workspace?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface GitHistoryEntry {
  sha: string;
  date: string;
  message: string;
  files?: string[];
  diff?: string;
  evolutionId?: string;
  status?: string;
  versionAfter?: number;
}

export interface MemoryFileSummary {
  path: string;
  category: string;
  bytes: number;
  summary: string;
}

export interface MemoryFileResponse {
  path: string;
  content: string;
  bytes: number;
  history?: GitHistoryEntry[];
}

export interface SetupProvider {
  id: string;
  name: string;
  key?: boolean;
  signIn?: boolean;
  connected?: boolean;
}

export interface SetupConnection {
  id: string;
  provider: string;
  providerName: string;
  method: "key" | "oauth" | "env" | string;
  status: "ready" | "limited" | "needs-sign-in" | string;
  label?: string | null;
  hint?: string | null;
  source?: string | null;
  active?: boolean;
  until?: string | null;
  endpoint?: { baseUrl: string; model: string; api?: string } | null;
}

export interface LimitPolicyView {
  choice: "decide" | "wait" | "switch" | "ask" | string;
  monthlyCapUsd?: number | null;
  spentThisMonthUsd?: number;
  outNow?: string[];
  paidReady?: boolean;
  allowedNow?: boolean;
}

export interface HarnessesView {
  harnesses: Array<HarnessInfo & { supportsBrainFallback?: boolean }>;
  preferredWorker: string;
  brainFallback: string | null;
  scannedAt?: string | null;
}

export interface FilesSettingsView {
  place: string;
  contained: boolean;
  home: string;
  workFolder: string;
  grants: Array<{ id: string; path: string; shown: string; scope: string; source?: string }>;
  readRoots: string[];
  hidden: string[];
  defaultHidden: string[];
  runtime?: string | null;
}

export interface HeldState {
  reason: string;
  account?: string;
  until?: string | null;
  paid?: string | null;
  capUsd?: number | null;
}

export interface LookSettings {
  theme: "dark" | "light";
  accent: "sky" | "iris" | "mint" | "amber" | "rose" | "mono";
  density: "cosy" | "compact";
  font: "sans" | "serif" | "mono";
}

export interface ArtifactPreview {
  title: string;
  language: string;
  code: string;
}

export interface DesktopEngineStatus {
  mode: EngineConnectionMode;
  url: string | null;
  connected: boolean;
  dataDir: string;
  nodeActive: boolean;
  nodeId: string | null;
  backgroundService: {
    supported: boolean;
    enabled: boolean;
    active: boolean;
    reason?: string;
  };
}

export interface KenWiseDesktopBridge {
  platform: string;
  runtime: "electron";
  engineStatus: () => Promise<DesktopEngineStatus | null>;
  getDesktopConfig: () => Promise<Record<string, unknown> | null>;
  openConnectScreen: (opts?: { mode?: string; reason?: string; detail?: string }) => Promise<{ ok: boolean }>;
  testEngine: (url: string) => Promise<{ ok: boolean; error?: string; version?: string; place?: string }>;
  pairAndConnectRemote: (payload: Record<string, unknown>) => Promise<{ mode: string; url: string | null }>;
  switchToLocal: () => Promise<{ mode: string; url: string | null }>;
  reconnect: () => Promise<{ mode: string; url: string | null }>;
  toggleLocalNode: (payload: { enabled: boolean; grantedFolders?: string[] }) => Promise<{ nodeActive: boolean; nodeId: string | null }>;
  toggleBackgroundService: (enabled: boolean) => Promise<{ supported: boolean; enabled: boolean; active: boolean }>;
  notifyApproval: (payload: { approvalId: string; title: string; summary: string }) => Promise<{ shown: boolean }>;
  notifyEvent?: (payload: { kind: string; id?: string; title: string; body: string }) => Promise<{ shown: boolean }>;
  setBadgeCount?: (count: number) => Promise<void>;
  openQuickCapture?: () => Promise<void>;
  onFocusApproval?: (handler: (approvalId: string) => void) => () => void;
  onFocusSurface?: (handler: (payload: { surface: string; id?: string }) => void) => () => void;
  onQuickCaptureSubmit?: (handler: (payload: { text: string; conversationId?: string }) => void) => () => void;
  onConnectLink?: (handler: (link: { url: string; code: string }) => void) => () => void;
}

declare global {
  interface Window {
    kenwiseDesktop?: KenWiseDesktopBridge;
  }
}
