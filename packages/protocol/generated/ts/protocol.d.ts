// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json (v1.0.0). DO NOT EDIT.

export type AgentArchetype = "openclaw_disposable" | "openclaw_specialist" | "external_a2a" | "external_webhook";
export type AgentStatus = "idle" | "running" | "paused" | "retiring";
export type NodeMode = "dedicated" | "personal_sandbox";
export type RunStatus = "queued" | "running" | "paused_offline" | "reviewing" | "completed" | "held" | "failed";
export type ApprovalStatus = "pending" | "approved" | "dismissed" | "expired";
export type ApprovalTier = "tier1_confirm" | "tier2_standing";
export type ApprovalDecisionAction = "approve" | "dismiss";
export type MessageRole = "user" | "kenwise" | "agent" | "system";
export type WorkerRunnerKind = "openclaw" | "cli_claude" | "cli_codex" | "cli_gemini" | "cli_custom";
export type EngineConnectionMode = "local" | "remote";
export type ToolStatusState = "running" | "done" | "error";
export type ScheduleKind = "morning_brief" | "reminder" | "routine" | "consolidation";
export type ActionCardStatus = "pending" | "accepted" | "dismissed";
export type AttachmentKind = "image" | "audio" | "video" | "file";
export type MandateStatus = "active" | "revoked" | "expired";

export interface NodeStatus {
  nodeId: string;
  name: string;
  mode: NodeMode;
  online: boolean;
  lastSeenAt: string;
  capabilitiesJson?: string;
  grantedFoldersJson?: string;
}

export interface AgentRecord {
  agentId: string;
  name: string;
  archetype: AgentArchetype;
  status: AgentStatus;
  nodeId?: string;
  version: number;
  pendingEvolution: boolean;
}

export interface RunRecord {
  runId: string;
  taskId: string;
  agentId: string;
  nodeId?: string;
  status: RunStatus;
  title?: string;
  startedAt: string;
  endedAt?: string;
}

export interface ApprovalCard {
  approvalId: string;
  runId?: string;
  agentId?: string;
  tier: ApprovalTier;
  status: ApprovalStatus;
  kind?: string;
  title: string;
  summary: string;
  targetPath?: string;
  previewDiff?: string;
  executedCount?: number;
  createdAt: string;
  resolvedAt?: string;
}

export interface ApprovalDecision {
  approvalId: string;
  decision: ApprovalDecisionAction;
  note?: string;
  decidedAt?: string;
}

export interface NodeHello {
  nodeId: string;
  name: string;
  mode: NodeMode;
  protocolVersion: string;
  hostname?: string;
  platform?: string;
}

export interface NodeHeartbeat {
  nodeId: string;
  at: string;
  activeTasks?: number;
  load?: number;
  capabilitiesJson?: string;
  grantedFoldersJson?: string;
}

export interface NodeTaskDispatch {
  taskId: string;
  nodeId: string;
  agentId: string;
  runId?: string;
  title: string;
  payloadJson: string;
  dispatchedAt: string;
}

export interface NodeTaskPause {
  taskId: string;
  nodeId: string;
  reason: string;
  pausedAt: string;
}

export interface NodeTaskResult {
  taskId: string;
  nodeId: string;
  status: RunStatus;
  summary?: string;
  outputJson?: string;
  error?: string;
  completedAt: string;
}

export interface MessageRecord {
  messageId: string;
  conversationId: string;
  role: MessageRole;
  text: string;
  createdAt: string;
}

export interface EngineEventEnvelope {
  seq: number;
  type: string;
  at: string;
  message?: MessageRecord;
  run?: RunRecord;
  approval?: ApprovalCard;
  node?: NodeStatus;
  agent?: AgentRecord;
  assistantDelta?: AssistantDeltaEvent;
  toolStatus?: ToolStatusEvent;
  actionCard?: ActionCard;
  schedule?: Schedule;
  project?: Project;
  attachment?: Attachment;
}

export interface AssistantDeltaEvent {
  conversationId: string;
  messageId: string;
  delta: string;
  done: boolean;
}

export interface ToolStatusEvent {
  conversationId: string;
  tool: string;
  label: string;
  state: ToolStatusState;
}

export interface Project {
  projectId: string;
  slug: string;
  title: string;
  description: string;
  folderPath?: string;
  memoryPath: string;
  specialistId?: string;
  conversationId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Schedule {
  scheduleId: string;
  name: string;
  kind: ScheduleKind;
  cron: string;
  prompt: string;
  agentId?: string;
  projectId?: string;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  lastOutcome?: string;
}

export interface ActionCard {
  cardId: string;
  conversationId: string;
  title: string;
  summary: string;
  kind: string;
  actionLabel: string;
  payloadJson: string;
  status: ActionCardStatus;
  createdAt: string;
  resolvedAt?: string;
}

export interface Attachment {
  attachmentId: string;
  conversationId: string;
  filename: string;
  mimeType: string;
  bytes: number;
  mediaPath: string;
  kind: AttachmentKind;
  createdAt: string;
}

export interface ClientPairingCode {
  codeId: string;
  code: string;
  expiresAt: string;
  connectUri?: string;
  serverUrl?: string;
}

export interface PairedClient {
  clientId: string;
  name: string;
  platform?: string;
  createdAt: string;
  lastSeenAt?: string;
}

export interface HarnessInfo {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  version?: string;
  enabled: boolean;
  preferredForWorkers: boolean;
  brainFallback: boolean;
  authHint?: string;
}

export interface StandingMandate {
  mandateId: string;
  title: string;
  description?: string;
  kind: string;
  agentId?: string;
  scopePrefix?: string;
  maxRunsPerWindow: number;
  windowMs: number;
  maxSpendUsd?: number;
  spentUsd: number;
  status: MandateStatus;
  expiresAt?: string;
  createdAt: string;
  revokedAt?: string;
}

export interface MandateAuditEntry {
  auditId: string;
  mandateId: string;
  approvalId?: string;
  agentId?: string;
  kind: string;
  targetPath?: string;
  spendUsd: number;
  outcome: string;
  at: string;
}

export interface EnvironmentInfo {
  environmentId: string;
  name: string;
  place: string;
  protocolVersion: string;
  version: string;
  wsPath: string;
  nodeWsPath: string;
  relayUrl?: string;
}

export interface WsTicketResponse {
  ticket: string;
  expiresAt: string;
  wsPath: string;
}
