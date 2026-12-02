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
enum class MessageRole {
    @SerialName("user") USER,
    @SerialName("kenwise") KENWISE,
    @SerialName("agent") AGENT,
    @SerialName("system") SYSTEM
}

@Serializable
data class NodeStatus(
    val nodeId: String,
    val name: String,
    val mode: NodeMode,
    val online: Boolean,
    val lastSeenAt: String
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
    val title: String,
    val summary: String,
    val previewDiff: String? = null,
    val createdAt: String,
    val resolvedAt: String? = null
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
    val agent: AgentRecord? = null
)
