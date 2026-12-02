---------------------------- MODULE KenWiseLifecycle ----------------------------
(*
 * TLA+ specification of KenWise's four critical concurrency & safety boundaries:
 *   1. Persistent Specialist Run vs. Atomic SOUL/SKILL Evolution & Revert
 *   2. Paired Local Execution Node Online/Offline, Heartbeat TTL & Task Handoff
 *   3. Tier 1 Approval Card At-Most-Once Execution & Concurrent Replay Idempotency
 *   4. Two-Plane Memory Watermark Consolidation vs. Permanent Forget Cascade
 *
 * Verified exhaustively with TLC using docs/architecture/04-lifecycle.cfg:
 *   npm run tla:check
 *)

EXTENDS Naturals, FiniteSets

CONSTANTS
  Agents,       \* Persistent specialist IDs (e.g., {"ops"})
  Nodes,        \* Execution host IDs (e.g., {"cloud", "laptop"})
  Tasks,        \* Delegated task IDs (e.g., {"t1", "t2"})
  Approvals,    \* Tier 1 approval card IDs (e.g., {"a1"})
  Facts,        \* User memory facts across Plane 1 & Plane 2 (e.g., {"f1"})
  MaxVersion    \* Finite git version bound for TLC model checking (e.g., 3)

VARIABLES
  \* 1. Specialist state & atomic git-versioned SOUL/USER/skills
  agentState,          \* [Agents -> {"idle", "running", "paused"}]
  agentVersion,        \* [Agents -> 1..MaxVersion]
  activeRunVersion,    \* [Agents -> 0..MaxVersion] (version locked for active run; 0 when idle)
  pendingEvolution,    \* [Agents -> BOOLEAN] (queued evolution waiting for idle boundary)

  \* 2. Paired Execution Node state, heartbeat TTL & task routing
  nodeOnline,          \* [Nodes -> BOOLEAN]
  nodeHeartbeatStale,  \* [Nodes -> BOOLEAN] (missed heartbeat awaiting sweep or recovery)
  taskState,           \* [Tasks -> {"queued", "running", "paused_offline", "completed"}]
  taskTargetNode,      \* [Tasks -> Nodes]
  taskAgent,           \* [Tasks -> Agents]
  taskExecCount,       \* [Tasks -> 0..2] (tracks side-effect completion count)

  \* 3. Tier 1 Approval Cards (Diff & Apply / external mutations)
  approvalState,       \* [Approvals -> {"none", "pending", "approved", "dismissed", "expired"}]
  approvalExecCount,   \* [Approvals -> 0..2] (must never exceed 1; 0 unless approved)

  \* 4. Two-Plane Memory (Plane 2 Deep Archive -> Plane 1 Active .md + Forget Cascade)
  factInArchive,       \* [Facts -> BOOLEAN]
  factInActive,        \* [Facts -> BOOLEAN]
  factErased           \* [Facts -> BOOLEAN]

agentVars    == << agentState, agentVersion, activeRunVersion, pendingEvolution >>
nodeTaskVars == << nodeOnline, nodeHeartbeatStale, taskState, taskTargetNode, taskAgent, taskExecCount >>
approvalVars == << approvalState, approvalExecCount >>
memoryVars   == << factInArchive, factInActive, factErased >>
vars         == << agentState, agentVersion, activeRunVersion, pendingEvolution,
                   nodeOnline, nodeHeartbeatStale, taskState, taskTargetNode, taskAgent, taskExecCount,
                   approvalState, approvalExecCount,
                   factInArchive, factInActive, factErased >>

-----------------------------------------------------------------------------
(* Type invariant *)

TypeOK ==
  /\ agentState         \in [Agents -> {"idle", "running", "paused"}]
  /\ agentVersion       \in [Agents -> 1..MaxVersion]
  /\ activeRunVersion   \in [Agents -> 0..MaxVersion]
  /\ pendingEvolution   \in [Agents -> BOOLEAN]
  /\ nodeOnline         \in [Nodes -> BOOLEAN]
  /\ nodeHeartbeatStale \in [Nodes -> BOOLEAN]
  /\ taskState          \in [Tasks -> {"queued", "running", "paused_offline", "completed"}]
  /\ taskTargetNode     \in [Tasks -> Nodes]
  /\ taskAgent          \in [Tasks -> Agents]
  /\ taskExecCount      \in [Tasks -> 0..2]
  /\ approvalState      \in [Approvals -> {"none", "pending", "approved", "dismissed", "expired"}]
  /\ approvalExecCount  \in [Approvals -> 0..2]
  /\ factInArchive      \in [Facts -> BOOLEAN]
  /\ factInActive       \in [Facts -> BOOLEAN]
  /\ factErased         \in [Facts -> BOOLEAN]

-----------------------------------------------------------------------------
(* Initial state *)

Init ==
  /\ agentState         = [a \in Agents |-> "idle"]
  /\ agentVersion       = [a \in Agents |-> 1]
  /\ activeRunVersion   = [a \in Agents |-> 0]
  /\ pendingEvolution   = [a \in Agents |-> FALSE]
  /\ nodeOnline         = [n \in Nodes  |-> TRUE]
  /\ nodeHeartbeatStale = [n \in Nodes  |-> FALSE]
  /\ taskState          = [t \in Tasks  |-> "queued"]
  /\ taskTargetNode     \in [Tasks -> Nodes]
  /\ taskAgent          \in [Tasks -> Agents]
  /\ taskExecCount      = [t \in Tasks  |-> 0]
  /\ approvalState      = [p \in Approvals |-> "none"]
  /\ approvalExecCount  = [p \in Approvals |-> 0]
  /\ factInArchive      = [f \in Facts |-> FALSE]
  /\ factInActive       = [f \in Facts |-> FALSE]
  /\ factErased         = [f \in Facts |-> FALSE]

-----------------------------------------------------------------------------
(* 1. Specialist Run, Atomic SOUL/SKILL Evolution & Revert Actions *)

\* KenWise queues an evolution patch (SOUL.md / USER.md / skills/) at any time.
QueueEvolution(a) ==
  /\ ~pendingEvolution[a]
  /\ agentVersion[a] < MaxVersion
  /\ pendingEvolution' = [pendingEvolution EXCEPT ![a] = TRUE]
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion,
                  nodeTaskVars, approvalVars, memoryVars >>

\* Queued evolution commits atomically ONLY when the specialist is idle.
ApplyEvolution(a) ==
  /\ agentState[a] = "idle"
  /\ pendingEvolution[a] = TRUE
  /\ agentVersion[a] < MaxVersion
  /\ agentVersion'     = [agentVersion EXCEPT ![a] = @ + 1]
  /\ pendingEvolution' = [pendingEvolution EXCEPT ![a] = FALSE]
  /\ UNCHANGED << agentState, activeRunVersion,
                  nodeTaskVars, approvalVars, memoryVars >>

\* Forward-commit git revert of a specialist to an earlier version; allowed ONLY when idle.
RevertEvolution(a) ==
  /\ agentState[a] = "idle"
  /\ pendingEvolution[a] = FALSE
  /\ agentVersion[a] > 1
  /\ agentVersion[a] < MaxVersion
  /\ agentVersion' = [agentVersion EXCEPT ![a] = @ + 1]
  /\ UNCHANGED << agentState, activeRunVersion, pendingEvolution,
                  nodeTaskVars, approvalVars, memoryVars >>

-----------------------------------------------------------------------------
(* 2. Paired Execution Node, Heartbeat TTL & Task Lifecycle Actions *)

\* Dispatch a queued task ONLY if its specialist is idle, no evolution is pending,
\* and the target node is online with a fresh heartbeat.
DispatchTask(t) ==
  LET a == taskAgent[t]
      n == taskTargetNode[t]
  IN
  /\ taskState[t] = "queued"
  /\ agentState[a] = "idle"
  /\ pendingEvolution[a] = FALSE
  /\ nodeOnline[n] = TRUE
  /\ nodeHeartbeatStale[n] = FALSE
  /\ taskState'        = [taskState EXCEPT ![t] = "running"]
  /\ agentState'       = [agentState EXCEPT ![a] = "running"]
  /\ activeRunVersion' = [activeRunVersion EXCEPT ![a] = agentVersion[a]]
  /\ UNCHANGED << agentVersion, pendingEvolution, nodeOnline, nodeHeartbeatStale,
                  taskTargetNode, taskAgent, taskExecCount,
                  approvalVars, memoryVars >>

\* A paired node misses a heartbeat window (before TTL sweep fires).
NodeHeartbeatMiss(n) ==
  /\ nodeOnline[n] = TRUE
  /\ nodeHeartbeatStale[n] = FALSE
  /\ nodeHeartbeatStale' = [nodeHeartbeatStale EXCEPT ![n] = TRUE]
  /\ UNCHANGED << agentVars, nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalVars, memoryVars >>

\* A late heartbeat arrives before the TTL sweep marks the node offline.
NodeHeartbeatRecover(n) ==
  /\ nodeOnline[n] = TRUE
  /\ nodeHeartbeatStale[n] = TRUE
  /\ nodeHeartbeatStale' = [nodeHeartbeatStale EXCEPT ![n] = FALSE]
  /\ UNCHANGED << agentVars, nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalVars, memoryVars >>

\* A paired PC node disconnects (explicit SIGTERM/offline OR heartbeat TTL sweep):
\* any task running on that node pauses cleanly without losing locked run version.
NodeGoOffline(n) ==
  /\ nodeOnline[n] = TRUE
  /\ nodeOnline'         = [nodeOnline EXCEPT ![n] = FALSE]
  /\ nodeHeartbeatStale' = [nodeHeartbeatStale EXCEPT ![n] = FALSE]
  /\ taskState' =
       [t \in Tasks |->
         IF taskTargetNode[t] = n /\ taskState[t] = "running"
         THEN "paused_offline"
         ELSE taskState[t]]
  /\ agentState' =
       [a \in Agents |->
         IF \E t \in Tasks : taskAgent[t] = a /\ taskTargetNode[t] = n /\ taskState[t] = "running"
         THEN "paused"
         ELSE agentState[a]]
  /\ UNCHANGED << agentVersion, activeRunVersion, pendingEvolution,
                  taskTargetNode, taskAgent, taskExecCount,
                  approvalVars, memoryVars >>

\* A paired PC node reconnects and sends a fresh heartbeat.
NodeComeOnline(n) ==
  /\ nodeOnline[n] = FALSE
  /\ nodeOnline'         = [nodeOnline EXCEPT ![n] = TRUE]
  /\ nodeHeartbeatStale' = [nodeHeartbeatStale EXCEPT ![n] = FALSE]
  /\ UNCHANGED << agentVars, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalVars, memoryVars >>

\* Resume a paused task once its paired node returns online (keeps same locked run version).
ResumeTask(t) ==
  LET a == taskAgent[t]
      n == taskTargetNode[t]
  IN
  /\ taskState[t] = "paused_offline"
  /\ agentState[a] = "paused"
  /\ nodeOnline[n] = TRUE
  /\ nodeHeartbeatStale[n] = FALSE
  /\ taskState'  = [taskState EXCEPT ![t] = "running"]
  /\ agentState' = [agentState EXCEPT ![a] = "running"]
  /\ UNCHANGED << agentVersion, activeRunVersion, pendingEvolution, nodeOnline, nodeHeartbeatStale,
                  taskTargetNode, taskAgent, taskExecCount,
                  approvalVars, memoryVars >>

\* Complete a running task cleanly and release the specialist back to idle.
CompleteTask(t) ==
  LET a == taskAgent[t]
      n == taskTargetNode[t]
  IN
  /\ taskState[t] = "running"
  /\ agentState[a] = "running"
  /\ nodeOnline[n] = TRUE
  /\ taskState'        = [taskState EXCEPT ![t] = "completed"]
  /\ taskExecCount'    = [taskExecCount EXCEPT ![t] = @ + 1]
  /\ agentState'       = [agentState EXCEPT ![a] = "idle"]
  /\ activeRunVersion' = [activeRunVersion EXCEPT ![a] = 0]
  /\ UNCHANGED << agentVersion, pendingEvolution, nodeOnline, nodeHeartbeatStale,
                  taskTargetNode, taskAgent,
                  approvalVars, memoryVars >>

-----------------------------------------------------------------------------
(* 3. Tier 1 Approval Card Actions (Diff & Apply / External Mutations) *)

\* Propose a Tier 1 approval card.
ProposeApproval(p) ==
  /\ approvalState[p] = "none"
  /\ approvalState' = [approvalState EXCEPT ![p] = "pending"]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalExecCount, memoryVars >>

\* User approves from Electron or Mobile (atomic pending -> approved transition).
ApproveCard(p) ==
  /\ approvalState[p] = "pending"
  /\ approvalState' = [approvalState EXCEPT ![p] = "approved"]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalExecCount, memoryVars >>

\* Concurrent / duplicate approve click on an already-approved card is idempotent (no-op).
ReplayApprove(p) ==
  /\ approvalState[p] = "approved"
  /\ UNCHANGED vars

\* User dismisses a pending approval card.
DismissCard(p) ==
  /\ approvalState[p] = "pending"
  /\ approvalState' = [approvalState EXCEPT ![p] = "dismissed"]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalExecCount, memoryVars >>

\* A pending approval card expires before decision.
ExpireCard(p) ==
  /\ approvalState[p] = "pending"
  /\ approvalState' = [approvalState EXCEPT ![p] = "expired"]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalExecCount, memoryVars >>

\* Idempotent execution of an approved Tier 1 action (strictly at-most-once).
ExecuteApprovedCard(p) ==
  /\ approvalState[p] = "approved"
  /\ approvalExecCount[p] = 0
  /\ approvalExecCount' = [approvalExecCount EXCEPT ![p] = 1]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalState, memoryVars >>

-----------------------------------------------------------------------------
(* 4. Two-Plane Memory Consolidation & Permanent Forget Cascade *)

\* Ingest a new conversation event into Plane 2 (Deep Archive).
IngestFact(f) ==
  /\ ~factInArchive[f]
  /\ ~factErased[f]
  /\ factInArchive' = [factInArchive EXCEPT ![f] = TRUE]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalVars, factInActive, factErased >>

\* Scheduled watermark consolidation promotes an un-erased fact into Plane 1 Active .md.
ConsolidateFact(f) ==
  /\ factInArchive[f]
  /\ ~factInActive[f]
  /\ ~factErased[f]
  /\ factInActive' = [factInActive EXCEPT ![f] = TRUE]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalVars, factInArchive, factErased >>

\* User invokes forget()/erase(): cascades atomically across Plane 1 Active .md and Plane 2 Archive.
ForgetFact(f) ==
  /\ (factInArchive[f] \/ factInActive[f])
  /\ ~factErased[f]
  /\ factInArchive' = [factInArchive EXCEPT ![f] = FALSE]
  /\ factInActive'  = [factInActive EXCEPT ![f] = FALSE]
  /\ factErased'    = [factErased EXCEPT ![f] = TRUE]
  /\ UNCHANGED << agentVars, nodeTaskVars, approvalVars >>

-----------------------------------------------------------------------------
(* Next-state relation & fairness *)

Next ==
  \/ \E a \in Agents    : QueueEvolution(a) \/ ApplyEvolution(a) \/ RevertEvolution(a)
  \/ \E t \in Tasks     : DispatchTask(t) \/ ResumeTask(t) \/ CompleteTask(t)
  \/ \E n \in Nodes     : NodeHeartbeatMiss(n) \/ NodeHeartbeatRecover(n)
                          \/ NodeGoOffline(n) \/ NodeComeOnline(n)
  \/ \E p \in Approvals : ProposeApproval(p) \/ ApproveCard(p) \/ ReplayApprove(p)
                          \/ DismissCard(p) \/ ExpireCard(p) \/ ExecuteApprovedCard(p)
  \/ \E f \in Facts     : IngestFact(f) \/ ConsolidateFact(f) \/ ForgetFact(f)

Fairness ==
  /\ \A a \in Agents    : WF_vars(ApplyEvolution(a))
  /\ \A p \in Approvals : WF_vars(ExecuteApprovedCard(p))
  /\ \A n \in Nodes     : SF_vars(NodeComeOnline(n)) /\ SF_vars(NodeHeartbeatRecover(n))
  /\ \A t \in Tasks     : SF_vars(DispatchTask(t)) /\ SF_vars(ResumeTask(t)) /\ SF_vars(CompleteTask(t))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Core Safety Invariants — MUST HOLD IN EVERY REACHABLE STATE *)

\* Invariant 1: No specialist's SOUL/SKILL version ever mutates mid-run.
NoMidRunEvolution ==
  \A a \in Agents :
    (agentState[a] \in {"running", "paused"}) => (activeRunVersion[a] = agentVersion[a])

\* Invariant 2: Idle specialists never hold a stale active run version.
IdleHasNoActiveVersion ==
  \A a \in Agents :
    (agentState[a] = "idle") => (activeRunVersion[a] = 0)

\* Invariant 3: Every task completes at most once, and completion agrees with exec count.
TaskAtMostOnce ==
  \A t \in Tasks :
    /\ taskExecCount[t] <= 1
    /\ (taskState[t] = "completed") <=> (taskExecCount[t] = 1)

\* Invariant 4: A task never runs while its paired Execution Node is offline.
NoRunningOnOfflineNode ==
  \A t \in Tasks : (taskState[t] = "running") => nodeOnline[taskTargetNode[t]]

\* Invariant 5: Offline-paused tasks always keep their specialist paused (blocking evolution & new dispatch).
PausedOfflineLocksSpecialist ==
  \A t \in Tasks : (taskState[t] = "paused_offline") => (agentState[taskAgent[t]] = "paused")

\* Invariant 6: At most one task actively runs or pauses per persistent specialist at a time.
SingleActiveRunPerSpecialist ==
  \A t1, t2 \in Tasks :
    (t1 # t2 /\ taskAgent[t1] = taskAgent[t2])
      => ~(taskState[t1] \in {"running", "paused_offline"}
           /\ taskState[t2] \in {"running", "paused_offline"})

\* Invariant 7: Tier 1 side effects NEVER execute without approval, and execute at most once.
ApprovalSafety ==
  \A p \in Approvals :
    /\ approvalExecCount[p] <= 1
    /\ (approvalExecCount[p] > 0) => (approvalState[p] = "approved")

\* Invariant 8: Erased/forgotten user facts NEVER resurface in Active Memory or Deep Archive.
NoResurrectionAfterForget ==
  \A f \in Facts :
    factErased[f] => (~factInActive[f] /\ ~factInArchive[f])

Safety ==
  /\ TypeOK
  /\ NoMidRunEvolution
  /\ IdleHasNoActiveVersion
  /\ TaskAtMostOnce
  /\ NoRunningOnOfflineNode
  /\ PausedOfflineLocksSpecialist
  /\ SingleActiveRunPerSpecialist
  /\ ApprovalSafety
  /\ NoResurrectionAfterForget

-----------------------------------------------------------------------------
(* Monotonicity Action Properties *)

ApprovalTerminalImmutable ==
  [][\A p \in Approvals :
       approvalState[p] \in {"approved", "dismissed", "expired"}
         => approvalState'[p] = approvalState[p]]_vars

EraseIsPermanent ==
  [][\A f \in Facts : factErased[f] => factErased'[f]]_vars

-----------------------------------------------------------------------------
(* Temporal Liveness Properties — Verified under Fairness *)

\* Every queued specialist evolution eventually commits once the active run ends.
EvolutionEventuallyApplies ==
  \A a \in Agents : pendingEvolution[a] ~> ~pendingEvolution[a]

\* Every approved Tier 1 card eventually executes exactly once.
ApprovedCardEventuallyExecutes ==
  \A p \in Approvals : (approvalState[p] = "approved") ~> (approvalExecCount[p] = 1)

\* Every task eventually completes once its paired node returns online.
TaskEventuallyCompletes ==
  \A t \in Tasks : (taskState[t] \in {"queued", "running", "paused_offline"}) ~> (taskState[t] = "completed")

=============================================================================
