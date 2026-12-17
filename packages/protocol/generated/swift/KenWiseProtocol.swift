// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json (v1.0.0). DO NOT EDIT.
import Foundation

public enum AgentArchetype: String, Codable, Sendable, Equatable {
    case openclawDisposable = "openclaw_disposable"
    case openclawSpecialist = "openclaw_specialist"
    case externalA2a = "external_a2a"
    case externalWebhook = "external_webhook"
}

public enum AgentStatus: String, Codable, Sendable, Equatable {
    case idle = "idle"
    case running = "running"
    case paused = "paused"
    case retiring = "retiring"
}

public enum NodeMode: String, Codable, Sendable, Equatable {
    case dedicated = "dedicated"
    case personalSandbox = "personal_sandbox"
}

public enum RunStatus: String, Codable, Sendable, Equatable {
    case queued = "queued"
    case running = "running"
    case pausedOffline = "paused_offline"
    case reviewing = "reviewing"
    case completed = "completed"
    case held = "held"
    case failed = "failed"
}

public enum ApprovalStatus: String, Codable, Sendable, Equatable {
    case pending = "pending"
    case approved = "approved"
    case dismissed = "dismissed"
    case expired = "expired"
}

public enum ApprovalTier: String, Codable, Sendable, Equatable {
    case tier1Confirm = "tier1_confirm"
    case tier2Standing = "tier2_standing"
}

public enum ApprovalDecisionAction: String, Codable, Sendable, Equatable {
    case approve = "approve"
    case dismiss = "dismiss"
}

public enum MessageRole: String, Codable, Sendable, Equatable {
    case user = "user"
    case kenwise = "kenwise"
    case agent = "agent"
    case system = "system"
}

public enum WorkerRunnerKind: String, Codable, Sendable, Equatable {
    case openclaw = "openclaw"
    case cliClaude = "cli_claude"
    case cliCodex = "cli_codex"
    case cliGemini = "cli_gemini"
    case cliCustom = "cli_custom"
}

public enum EngineConnectionMode: String, Codable, Sendable, Equatable {
    case local = "local"
    case remote = "remote"
}

public enum ToolStatusState: String, Codable, Sendable, Equatable {
    case running = "running"
    case done = "done"
    case error = "error"
}

public enum ScheduleKind: String, Codable, Sendable, Equatable {
    case morningBrief = "morning_brief"
    case reminder = "reminder"
    case routine = "routine"
    case consolidation = "consolidation"
}

public enum ActionCardStatus: String, Codable, Sendable, Equatable {
    case pending = "pending"
    case accepted = "accepted"
    case dismissed = "dismissed"
}

public enum AttachmentKind: String, Codable, Sendable, Equatable {
    case image = "image"
    case audio = "audio"
    case video = "video"
    case file = "file"
}

public enum MandateStatus: String, Codable, Sendable, Equatable {
    case active = "active"
    case revoked = "revoked"
    case expired = "expired"
}

public struct NodeStatus: Codable, Sendable, Equatable {
    public let nodeId: String
    public let name: String
    public let mode: NodeMode
    public let online: Bool
    public let lastSeenAt: String
    public let capabilitiesJson: String?
    public let grantedFoldersJson: String?
}

public struct AgentRecord: Codable, Sendable, Equatable {
    public let agentId: String
    public let name: String
    public let archetype: AgentArchetype
    public let status: AgentStatus
    public let nodeId: String?
    public let version: Int
    public let pendingEvolution: Bool
}

public struct RunRecord: Codable, Sendable, Equatable {
    public let runId: String
    public let taskId: String
    public let agentId: String
    public let nodeId: String?
    public let status: RunStatus
    public let title: String?
    public let startedAt: String
    public let endedAt: String?
}

public struct ApprovalCard: Codable, Sendable, Equatable {
    public let approvalId: String
    public let runId: String?
    public let agentId: String?
    public let tier: ApprovalTier
    public let status: ApprovalStatus
    public let kind: String?
    public let title: String
    public let summary: String
    public let targetPath: String?
    public let previewDiff: String?
    public let executedCount: Int?
    public let createdAt: String
    public let resolvedAt: String?
}

public struct ApprovalDecision: Codable, Sendable, Equatable {
    public let approvalId: String
    public let decision: ApprovalDecisionAction
    public let note: String?
    public let decidedAt: String?
}

public struct NodeHello: Codable, Sendable, Equatable {
    public let nodeId: String
    public let name: String
    public let mode: NodeMode
    public let protocolVersion: String
    public let hostname: String?
    public let platform: String?
}

public struct NodeHeartbeat: Codable, Sendable, Equatable {
    public let nodeId: String
    public let at: String
    public let activeTasks: Int?
    public let load: Double?
    public let capabilitiesJson: String?
    public let grantedFoldersJson: String?
}

public struct NodeTaskDispatch: Codable, Sendable, Equatable {
    public let taskId: String
    public let nodeId: String
    public let agentId: String
    public let runId: String?
    public let title: String
    public let payloadJson: String
    public let dispatchedAt: String
}

public struct NodeTaskPause: Codable, Sendable, Equatable {
    public let taskId: String
    public let nodeId: String
    public let reason: String
    public let pausedAt: String
}

public struct NodeTaskResult: Codable, Sendable, Equatable {
    public let taskId: String
    public let nodeId: String
    public let status: RunStatus
    public let summary: String?
    public let outputJson: String?
    public let error: String?
    public let completedAt: String
}

public struct MessageRecord: Codable, Sendable, Equatable {
    public let messageId: String
    public let conversationId: String
    public let role: MessageRole
    public let text: String
    public let createdAt: String
}

public struct EngineEventEnvelope: Codable, Sendable, Equatable {
    public let seq: Int
    public let type: String
    public let at: String
    public let message: MessageRecord?
    public let run: RunRecord?
    public let approval: ApprovalCard?
    public let node: NodeStatus?
    public let agent: AgentRecord?
    public let assistantDelta: AssistantDeltaEvent?
    public let toolStatus: ToolStatusEvent?
    public let actionCard: ActionCard?
    public let schedule: Schedule?
    public let project: Project?
    public let attachment: Attachment?
}

public struct AssistantDeltaEvent: Codable, Sendable, Equatable {
    public let conversationId: String
    public let messageId: String
    public let delta: String
    public let done: Bool
}

public struct ToolStatusEvent: Codable, Sendable, Equatable {
    public let conversationId: String
    public let tool: String
    public let label: String
    public let state: ToolStatusState
}

public struct Project: Codable, Sendable, Equatable {
    public let projectId: String
    public let slug: String
    public let title: String
    public let description: String
    public let folderPath: String?
    public let memoryPath: String
    public let specialistId: String?
    public let conversationId: String?
    public let createdAt: String
    public let updatedAt: String
}

public struct Schedule: Codable, Sendable, Equatable {
    public let scheduleId: String
    public let name: String
    public let kind: ScheduleKind
    public let cron: String
    public let prompt: String
    public let agentId: String?
    public let projectId: String?
    public let enabled: Bool
    public let lastRunAt: String?
    public let nextRunAt: String?
    public let lastOutcome: String?
}

public struct ActionCard: Codable, Sendable, Equatable {
    public let cardId: String
    public let conversationId: String
    public let title: String
    public let summary: String
    public let kind: String
    public let actionLabel: String
    public let payloadJson: String
    public let status: ActionCardStatus
    public let createdAt: String
    public let resolvedAt: String?
}

public struct Attachment: Codable, Sendable, Equatable {
    public let attachmentId: String
    public let conversationId: String
    public let filename: String
    public let mimeType: String
    public let bytes: Int
    public let mediaPath: String
    public let kind: AttachmentKind
    public let createdAt: String
}

public struct ClientPairingCode: Codable, Sendable, Equatable {
    public let codeId: String
    public let code: String
    public let expiresAt: String
    public let connectUri: String?
    public let serverUrl: String?
}

public struct PairedClient: Codable, Sendable, Equatable {
    public let clientId: String
    public let name: String
    public let platform: String?
    public let createdAt: String
    public let lastSeenAt: String?
}

public struct HarnessInfo: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let binary: String
    public let available: Bool
    public let version: String?
    public let enabled: Bool
    public let preferredForWorkers: Bool
    public let brainFallback: Bool
    public let authHint: String?
}

public struct StandingMandate: Codable, Sendable, Equatable {
    public let mandateId: String
    public let title: String
    public let description: String?
    public let kind: String
    public let agentId: String?
    public let scopePrefix: String?
    public let maxRunsPerWindow: Int
    public let windowMs: Int
    public let maxSpendUsd: Double?
    public let spentUsd: Double
    public let status: MandateStatus
    public let expiresAt: String?
    public let createdAt: String
    public let revokedAt: String?
}

public struct MandateAuditEntry: Codable, Sendable, Equatable {
    public let auditId: String
    public let mandateId: String
    public let approvalId: String?
    public let agentId: String?
    public let kind: String
    public let targetPath: String?
    public let spendUsd: Double
    public let outcome: String
    public let at: String
}

public struct EnvironmentInfo: Codable, Sendable, Equatable {
    public let environmentId: String
    public let name: String
    public let place: String
    public let protocolVersion: String
    public let version: String
    public let wsPath: String
    public let nodeWsPath: String
    public let relayUrl: String?
}

public struct WsTicketResponse: Codable, Sendable, Equatable {
    public let ticket: String
    public let expiresAt: String
    public let wsPath: String
}
