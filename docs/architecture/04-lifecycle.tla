---------------------------- MODULE KenWiseLifecycle ----------------------------
(*
 * TLA+ specification of KenWise's three critical concurrency & safety boundaries:
 *   1. Persistent Specialist Run vs. Atomic SOUL/SKILL Evolution Handoff
 *   2. Tier 1 Approval Card At-Most-Once Execution
 *   3. Paired Local PC Execution Node Online/Offline Task Handoff
 *
 * Verify with TLC using small finite model bounds:
 *   Agents = {"finance"}, Nodes = {"cloud", "laptop"},
 *   Tasks = {"t1", "t2"}, Approvals = {"a1"}
 *)

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Agents,       \* Persistent specialist IDs (e.g., {"finance"})
  Nodes,        \* Execution host IDs (e.g., {"cloud", "laptop"})
  Tasks,        \* Delegated task IDs (e.g., {"t1", "t2"})
  Approvals     \* Tier 1 approval card IDs (e.g., {"a1"})

VARIABLES
  \* 1. Specialist state & atomic soul/skill versioning
  agentState,        \* [Agents -> {"idle", "running", "paused"}]
  agentVersion,      \* [Agents -> Nat] (git commit version of SOUL/USER/skills)
  activeRunVersion,  \* [Agents -> Nat \cup {0}] (version locked for current run)
  pendingEvolution,  \* [Agents -> BOOLEAN] (queued soul/skill update waiting for idle)

  \* 2. Paired Execution Node state & task routing
  nodeOnline,        \* [Nodes -> BOOLEAN]
  taskState,         \* [Tasks -> {"queued", "running", "paused_offline", "completed"}]
  taskTargetNode,    \* [Tasks -> Nodes]
  taskAgent,         \* [Tasks -> Agents]
  taskExecCount,     \* [Tasks -> Nat] (tracks side-effect completion count)

  \* 3. Tier 1 Approval Cards (external mutations / personal PC writes)
  approvalState,     \* [Approvals -> {"none", "pending", "approved", "dismissed", "expired"}]
  approvalExecCount  \* [Approvals -> Nat] (must never exceed 1; must be 0 unless approved)

vars == << agentState, agentVersion, activeRunVersion, pendingEvolution,
           nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
           approvalState, approvalExecCount >>

-----------------------------------------------------------------------------
(* Type invariant *)

TypeOK ==
  /\ agentState       \in [Agents -> {"idle", "running", "paused"}]
  /\ agentVersion     \in [Agents -> Nat]
  /\ activeRunVersion \in [Agents -> Nat]
  /\ pendingEvolution \in [Agents -> BOOLEAN]
  /\ nodeOnline       \in [Nodes -> BOOLEAN]
  /\ taskState        \in [Tasks -> {"queued", "running", "paused_offline", "completed"}]
  /\ taskTargetNode   \in [Tasks -> Nodes]
  /\ taskAgent        \in [Tasks -> Agents]
  /\ taskExecCount    \in [Tasks -> Nat]
  /\ approvalState    \in [Approvals -> {"none", "pending", "approved", "dismissed", "expired"}]
  /\ approvalExecCount \in [Approvals -> Nat]

-----------------------------------------------------------------------------
(* Initial state *)

Init ==
  /\ agentState       = [a \in Agents |-> "idle"]
  /\ agentVersion     = [a \in Agents |-> 1]
  /\ activeRunVersion = [a \in Agents |-> 0]
  /\ pendingEvolution = [a \in Agents |-> FALSE]
  /\ nodeOnline       = [n \in Nodes  |-> TRUE]
  /\ taskState        = [t \in Tasks  |-> "queued"]
  /\ taskTargetNode   \in [Tasks -> Nodes]
  /\ taskAgent        \in [Tasks -> Agents]
  /\ taskExecCount    = [t \in Tasks  |-> 0]
  /\ approvalState    = [p \in Approvals |-> "none"]
  /\ approvalExecCount = [p \in Approvals |-> 0]

-----------------------------------------------------------------------------
(* 1. Specialist Run & Atomic SOUL/SKILL Evolution Actions *)

\* KenWise queues an evolution patch (SOUL.md / USER.md / skills/) at any time.
QueueEvolution(a) ==
  /\ ~pendingEvolution[a]
  /\ pendingEvolution' = [pendingEvolution EXCEPT ![a] = TRUE]
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion,
                  nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalState, approvalExecCount >>

\* Queued evolution applies ONLY when the specialist is idle (atomic git commit).
ApplyEvolution(a) ==
  /\ agentState[a] = "idle"
  /\ pendingEvolution[a] = TRUE
  /\ agentVersion'     = [agentVersion EXCEPT ![a] = @ + 1]
  /\ pendingEvolution' = [pendingEvolution EXCEPT ![a] = FALSE]
  /\ UNCHANGED << agentState, activeRunVersion,
                  nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalState, approvalExecCount >>

-----------------------------------------------------------------------------
(* 2. Paired Execution Node & Task Lifecycle Actions *)

\* Dispatch a queued task ONLY if its specialist is idle, no evolution is blocking
\* (optional: evolutions take precedence cleanly), and the target node is online.
DispatchTask(t) ==
  LET a == taskAgent[t]
      n == taskTargetNode[t]
  IN
  /\ taskState[t] = "queued"
  /\ agentState[a] = "idle"
  /\ pendingEvolution[a] = FALSE
  /\ nodeOnline[n] = TRUE
  /\ taskState'        = [taskState EXCEPT ![t] = "running"]
  /\ agentState'       = [agentState EXCEPT ![a] = "running"]
  /\ activeRunVersion' = [activeRunVersion EXCEPT ![a] = agentVersion[a]]
  /\ UNCHANGED << agentVersion, pendingEvolution, nodeOnline,
                  taskTargetNode, taskAgent, taskExecCount,
                  approvalState, approvalExecCount >>

\* A paired PC node goes offline (laptop sleep / disconnect):
\* any task running on that node pauses cleanly without losing state.
NodeGoOffline(n) ==
  /\ nodeOnline[n] = TRUE
  /\ nodeOnline' = [nodeOnline EXCEPT ![n] = FALSE]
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
                  approvalState, approvalExecCount >>

\* A paired PC node comes back online.
NodeComeOnline(n) ==
  /\ nodeOnline[n] = FALSE
  /\ nodeOnline' = [nodeOnline EXCEPT ![n] = TRUE]
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion, pendingEvolution,
                  taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalState, approvalExecCount >>

\* Resume a paused task once its paired node returns online (keeps same locked run version).
ResumeTask(t) ==
  LET a == taskAgent[t]
      n == taskTargetNode[t]
  IN
  /\ taskState[t] = "paused_offline"
  /\ agentState[a] = "paused"
  /\ nodeOnline[n] = TRUE
  /\ taskState'  = [taskState EXCEPT ![t] = "running"]
  /\ agentState' = [agentState EXCEPT ![a] = "running"]
  /\ UNCHANGED << agentVersion, activeRunVersion, pendingEvolution, nodeOnline,
                  taskTargetNode, taskAgent, taskExecCount,
                  approvalState, approvalExecCount >>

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
  /\ UNCHANGED << agentVersion, pendingEvolution, nodeOnline,
                  taskTargetNode, taskAgent,
                  approvalState, approvalExecCount >>

-----------------------------------------------------------------------------
(* 3. Tier 1 Approval Card Actions (External Mutations / Personal PC Writes) *)

\* Propose a Tier 1 approval card (e.g., diff-and-apply or outbound email).
ProposeApproval(p) ==
  /\ approvalState[p] = "none"
  /\ approvalState' = [approvalState EXCEPT ![p] = "pending"]
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion, pendingEvolution,
                  nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalExecCount >>

\* User approves from Electron or Mobile.
ApproveCard(p) ==
  /\ approvalState[p] = "pending"
  /\ approvalState' = [approvalState EXCEPT ![p] = "approved"]
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion, pendingEvolution,
                  nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalExecCount >>

\* User dismisses or card expires before approval.
DismissOrExpireCard(p) ==
  /\ approvalState[p] = "pending"
  /\ approvalState' \in { [approvalState EXCEPT ![p] = "dismissed"],
                          [approvalState EXCEPT ![p] = "expired"] }
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion, pendingEvolution,
                  nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalExecCount >>

\* Idempotent execution of an approved Tier 1 action (at-most-once).
ExecuteApprovedCard(p) ==
  /\ approvalState[p] = "approved"
  /\ approvalExecCount[p] = 0
  /\ approvalExecCount' = [approvalExecCount EXCEPT ![p] = 1]
  /\ UNCHANGED << agentState, agentVersion, activeRunVersion, pendingEvolution,
                  nodeOnline, taskState, taskTargetNode, taskAgent, taskExecCount,
                  approvalState >>

-----------------------------------------------------------------------------
(* Next-state relation *)

Next ==
  \/ \E a \in Agents    : QueueEvolution(a) \/ ApplyEvolution(a)
  \/ \E t \in Tasks     : DispatchTask(t) \/ ResumeTask(t) \/ CompleteTask(t)
  \/ \E n \in Nodes     : NodeGoOffline(n) \/ NodeComeOnline(n)
  \/ \E p \in Approvals : ProposeApproval(p) \/ ApproveCard(p)
                          \/ DismissOrExpireCard(p) \/ ExecuteApprovedCard(p)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Core Safety Invariants — MUST HOLD IN EVERY REACHABLE STATE *)

\* Invariant 1: No specialist's SOUL/SKILL version ever mutates mid-run.
NoMidRunEvolution ==
  \A a \in Agents :
    (agentState[a] \in {"running", "paused"}) => (activeRunVersion[a] = agentVersion[a])

\* Invariant 2: Every task completes at most once (no duplicate completion on node reconnect).
TaskAtMostOnce ==
  \A t \in Tasks : taskExecCount[t] <= 1

\* Invariant 3: A task never runs while its paired Execution Node is offline.
NoRunningOnOfflineNode ==
  \A t \in Tasks : (taskState[t] = "running") => nodeOnline[taskTargetNode[t]]

\* Invariant 4: At most one task actively runs per persistent specialist at a time.
SingleActiveRunPerSpecialist ==
  \A t1, t2 \in Tasks :
    (t1 # t2 /\ taskAgent[t1] = taskAgent[t2])
      => ~(taskState[t1] \in {"running", "paused_offline"}
           /\ taskState[t2] \in {"running", "paused_offline"})

\* Invariant 5: Tier 1 side effects NEVER execute without approval, and execute at most once.
ApprovalSafety ==
  \A p \in Approvals :
    /\ approvalExecCount[p] <= 1
    /\ (approvalExecCount[p] > 0) => (approvalState[p] = "approved")

Safety ==
  /\ TypeOK
  /\ NoMidRunEvolution
  /\ TaskAtMostOnce
  /\ NoRunningOnOfflineNode
  /\ SingleActiveRunPerSpecialist
  /\ ApprovalSafety

=============================================================================
