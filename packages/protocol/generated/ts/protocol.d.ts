// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json (v1.0.0). DO NOT EDIT.

export type AgentArchetype = "openclaw_disposable" | "openclaw_specialist" | "external_a2a" | "external_webhook";
export type AgentStatus = "idle" | "running" | "paused" | "retiring";
export type NodeMode = "dedicated" | "personal_sandbox";
export type RunStatus = "queued" | "running" | "paused_offline" | "reviewing" | "completed" | "held" | "failed";
export type ApprovalStatus = "pending" | "approved" | "dismissed" | "expired";
export type ApprovalTier = "tier1_confirm" | "tier2_standing";
export type MessageRole = "user" | "kenwise" | "agent" | "system";

export interface NodeStatus {
  nodeId: string;
  name: string;
  mode: NodeMode;
  online: boolean;
  lastSeenAt: string;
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
  title: string;
  summary: string;
  previewDiff?: string;
  createdAt: string;
  resolvedAt?: string;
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
}
