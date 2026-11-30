# KenWise skills

Every model role in KenWise has a written skill here (plus the scoped local worker skill in [`apps/worker/skills/extended-task/SKILL.md`](../../worker/skills/extended-task/SKILL.md)).

## Separation of thinking and contract

KenWise follows one rule: **code owns facts, models own meaning.**

- **Skills (`.md`)** teach *how to think*: the role's purpose, the naïve failure modes to avoid, the causal distinctions that matter, and diagnostic self-tests to run before acting. They avoid step-by-step clerical checklists, arbitrary word/sentence caps, and repeating hard invariants that code already enforces.
- **Code (`.mjs`)** owns the *contract*: tool schemas, JSON output formats, data framing, and hard invariants (quote verification, compare-and-swap, pinning, sandboxing, caps, forget reach, and untrusted-data boundaries).

## Roles

| Skill | Loaded by | Role |
| --- | --- | --- |
| `coordinator.md` | `apps/daemon/lib/ev-main-agent.mjs` | EV's main agent: reading intent, investigating the store, coordinating work, choosing models |
| `memory.md` | `apps/daemon/lib/ev-memory.mjs` | Background memory learner: attributing cause, anchoring situations, separating said vs. guessed, forgetting |
| `history.md` | `apps/daemon/lib/ev-memory.mjs` | Dated timeline writer and folder: keeping concrete turning points searchable over time |
| `portrait.md` | `apps/daemon/lib/portrait.mjs` | Portrait writer: synthesising situated understanding of who the person is to work with |
| `review.md` | `apps/daemon/lib/ev-quality-gate.mjs` | Quality reviewer: inspecting real deliverables, altitude checks, loop-stall awareness, handoffs |
| `worker.md` | `apps/daemon/lib/ev-work-prompts.mjs` | Execution agent: owning work end-to-end, adapting to obstacles, verifying real outcomes |
| `standing-prep.md` | `apps/daemon/lib/standing-runner.mjs` | Standing-responsibility prep worker: turning watched changes into prepare-only drafts |
| `grouping.md` | `apps/daemon/lib/threads.mjs` | Thread organiser: maintaining a clear, stable map of ongoing work across days |
| `filing.md` | `apps/daemon/lib/threads.mjs` | Fast background filer: high-precision thread attachment and reference-resolved gists |
| `model-guide.md` | `apps/daemon/lib/model-learning.mjs` | Personal model guide analyst: causal attribution of model performance from real work |
| `limit-decision.md` | `apps/daemon/lib/limit-decision.mjs` | Subscription limit weigher: trading off waiting time against pay-per-token spend |
