// AUTO-GENERATED from packages/protocol/schema/protocol.schema.json (v1.0.0). DO NOT EDIT.
package dev.kenwise.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class AgentArchetype {
    @SerialName("openclaw_disposable") OPENCLAW_DISPOSABLE,
    @SerialName("openclaw_specialist") OPENCLAW_SPECIALIST,
    @SerialName("external_a2a") EXTERNAL_A2A,
    @SerialName("external_webhook") EXTERNAL_WEBHOOK
}

@Serializable
enum class AgentStatus {
    @SerialName("idle") IDLE,
    @SerialName("running") RUNNING,
    @SerialName("paused") PAUSED,
    @SerialName("retiring") RETIRING
}

@Serializable
enum class NodeMode {
    @SerialName("dedicated") DEDICATED,
    @SerialName("personal_sandbox") PERSONAL_SANDBOX
}

@Serializable
enum class RunStatus {
    @SerialName("queued") QUEUED,
    @SerialName("running") RUNNING,
    @SerialName("paused_offline") PAUSED_OFFLINE,
    @SerialName("reviewing") REVIEWING,
    @SerialName("completed") COMPLETED,
    @SerialName("held") HELD,
    @SerialName("failed") FAILED
}

@Serializable
enum class ApprovalStatus {
    @SerialName("pending") PENDING,
    @SerialName("approved") APPROVED,
    @SerialName("dismissed") DISMISSED,
    @SerialName("expired") EXPIRED
}

@Serializable
enum class ApprovalTier {
    @SerialName("tier1_confirm") TIER1_CONFIRM,
    @SerialName("tier2_standing") TIER2_STANDING
}

@Serializable
enum class ApprovalDecisionAction {
    @SerialName("approve") APPROVE,
    @SerialName("dismiss") DISMISS
}

@Serializable
enum class MessageRole {
    @SerialName("user") USER,
    @SerialName("kenwise") KENWISE,
    @SerialName("agent") AGENT,
    @SerialName("system") SYSTEM
}

@Serializable
enum class WorkerRunnerKind {
    @SerialName("openclaw") OPENCLAW,
    @SerialName("cli_claude") CLI_CLAUDE,
    @SerialName("cli_codex") CLI_CODEX,
    @SerialName("cli_gemini") CLI_GEMINI,
    @SerialName("cli_custom") CLI_CUSTOM
}

@Serializable
enum class EngineConnectionMode {
    @SerialName("local") LOCAL,
    @SerialName("remote") REMOTE
}

@Serializable
enum class ToolStatusState {
    @SerialName("running") RUNNING,
    @SerialName("done") DONE,
    @SerialName("error") ERROR
}

@Serializable
enum class ScheduleKind {
    @SerialName("morning_brief") MORNING_BRIEF,
    @SerialName("reminder") REMINDER,
    @SerialName("routine") ROUTINE,
    @SerialName("consolidation") CONSOLIDATION
}

@Serializable
enum class ActionCardStatus {
    @SerialName("pending") PENDING,
    @SerialName("accepted") ACCEPTED,
    @SerialName("dismissed") DISMISSED
}

@Serializable
enum class AttachmentKind {
    @SerialName("image") IMAGE,
    @SerialName("audio") AUDIO,
    @SerialName("video") VIDEO,
    @SerialName("file") FILE
}

@Serializable
enum class MandateStatus {
    @SerialName("active") ACTIVE,
    @SerialName("revoked") REVOKED,
    @SerialName("expired") EXPIRED
}

@Serializable
data class NodeStatus(
    val nodeId: String,
    val name: String,
    val mode: NodeMode,
    val online: Boolean,
    val lastSeenAt: String,
    val capabilitiesJson: String? = null,
    val grantedFoldersJson: String? = null
)

@Serializable
data class AgentRecord(
    val agentId: String,
    val name: String,
    val archetype: AgentArchetype,
    val status: AgentStatus,
    val nodeId: String? = null,
    val version: Int,
    val pendingEvolution: Boolean
)

@Serializable
data class RunRecord(
    val runId: String,
    val taskId: String,
    val agentId: String,
    val nodeId: String? = null,
    val status: RunStatus,
    val title: String? = null,
    val startedAt: String,
    val endedAt: String? = null
)

@Serializable
data class ApprovalCard(
    val approvalId: String,
    val runId: String? = null,
    val agentId: String? = null,
    val tier: ApprovalTier,
    val status: ApprovalStatus,
    val kind: String? = null,
    val title: String,
    val summary: String,
    val targetPath: String? = null,
    val previewDiff: String? = null,
    val executedCount: Int? = null,
    val createdAt: String,
    val resolvedAt: String? = null
)

@Serializable
data class ApprovalDecision(
    val approvalId: String,
    val decision: ApprovalDecisionAction,
    val note: String? = null,
    val decidedAt: String? = null
)

@Serializable
data class NodeHello(
    val nodeId: String,
    val name: String,
    val mode: NodeMode,
    val protocolVersion: String,
    val hostname: String? = null,
    val platform: String? = null
)

@Serializable
data class NodeHeartbeat(
    val nodeId: String,
    val at: String,
    val activeTasks: Int? = null,
    val load: Double? = null,
    val capabilitiesJson: String? = null,
    val grantedFoldersJson: String? = null
)

@Serializable
data class NodeTaskDispatch(
    val taskId: String,
    val nodeId: String,
    val agentId: String,
    val runId: String? = null,
    val title: String,
    val payloadJson: String,
    val dispatchedAt: String
)

@Serializable
data class NodeTaskPause(
    val taskId: String,
    val nodeId: String,
    val reason: String,
    val pausedAt: String
)

@Serializable
data class NodeTaskResult(
    val taskId: String,
    val nodeId: String,
    val status: RunStatus,
    val summary: String? = null,
    val outputJson: String? = null,
    val error: String? = null,
    val completedAt: String
)

@Serializable
data class MessageRecord(
    val messageId: String,
    val conversationId: String,
    val role: MessageRole,
    val text: String,
    val createdAt: String
)

@Serializable
data class EngineEventEnvelope(
    val seq: Int,
    val type: String,
    val at: String,
    val message: MessageRecord? = null,
    val run: RunRecord? = null,
    val approval: ApprovalCard? = null,
    val node: NodeStatus? = null,
    val agent: AgentRecord? = null,
    val assistantDelta: AssistantDeltaEvent? = null,
    val toolStatus: ToolStatusEvent? = null,
    val actionCard: ActionCard? = null,
    val schedule: Schedule? = null,
    val project: Project? = null,
    val attachment: Attachment? = null
)

@Serializable
data class AssistantDeltaEvent(
    val conversationId: String,
    val messageId: String,
    val delta: String,
    val done: Boolean
)

@Serializable
data class ToolStatusEvent(
    val conversationId: String,
    val tool: String,
    val label: String,
    val state: ToolStatusState
)

@Serializable
data class Project(
    val projectId: String,
    val slug: String,
    val title: String,
    val description: String,
    val folderPath: String? = null,
    val memoryPath: String,
    val specialistId: String? = null,
    val conversationId: String? = null,
    val createdAt: String,
    val updatedAt: String
)

@Serializable
data class Schedule(
    val scheduleId: String,
    val name: String,
    val kind: ScheduleKind,
    val cron: String,
    val prompt: String,
    val agentId: String? = null,
    val projectId: String? = null,
    val enabled: Boolean,
    val lastRunAt: String? = null,
    val nextRunAt: String? = null,
    val lastOutcome: String? = null
)

@Serializable
data class ActionCard(
    val cardId: String,
    val conversationId: String,
    val title: String,
    val summary: String,
    val kind: String,
    val actionLabel: String,
    val payloadJson: String,
    val status: ActionCardStatus,
    val createdAt: String,
    val resolvedAt: String? = null
)

@Serializable
data class Attachment(
    val attachmentId: String,
    val conversationId: String,
    val filename: String,
    val mimeType: String,
    val bytes: Int,
    val mediaPath: String,
    val kind: AttachmentKind,
    val createdAt: String
)

@Serializable
data class ClientPairingCode(
    val codeId: String,
    val code: String,
    val expiresAt: String,
    val connectUri: String? = null,
    val serverUrl: String? = null
)

@Serializable
data class PairedClient(
    val clientId: String,
    val name: String,
    val platform: String? = null,
    val createdAt: String,
    val lastSeenAt: String? = null
)

@Serializable
data class HarnessInfo(
    val id: String,
    val name: String,
    val binary: String,
    val available: Boolean,
    val version: String? = null,
    val enabled: Boolean,
    val preferredForWorkers: Boolean,
    val brainFallback: Boolean,
    val authHint: String? = null
)

@Serializable
data class StandingMandate(
    val mandateId: String,
    val title: String,
    val description: String? = null,
    val kind: String,
    val agentId: String? = null,
    val scopePrefix: String? = null,
    val maxRunsPerWindow: Int,
    val windowMs: Int,
    val maxSpendUsd: Double? = null,
    val spentUsd: Double,
    val status: MandateStatus,
    val expiresAt: String? = null,
    val createdAt: String,
    val revokedAt: String? = null
)

@Serializable
data class MandateAuditEntry(
    val auditId: String,
    val mandateId: String,
    val approvalId: String? = null,
    val agentId: String? = null,
    val kind: String,
    val targetPath: String? = null,
    val spendUsd: Double,
    val outcome: String,
    val at: String
)

@Serializable
data class EnvironmentInfo(
    val environmentId: String,
    val name: String,
    val place: String,
    val protocolVersion: String,
    val version: String,
    val wsPath: String,
    val nodeWsPath: String,
    val relayUrl: String? = null
)

@Serializable
data class WsTicketResponse(
    val ticket: String,
    val expiresAt: String,
    val wsPath: String
)
