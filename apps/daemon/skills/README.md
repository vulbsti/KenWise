# KenWise skills

Every model role in KenWise has a prompt skill here (plus [`apps/worker/skills/extended-task/SKILL.md`](../../worker/skills/extended-task/SKILL.md)).

- **Skills (`.md`)** describe *how to think*: the role's goal, failure modes to avoid, and judgment principles.
- **Code (`.mjs`)** owns tool schemas, JSON formats, storage, sandboxing, and hard safety boundaries.

## Roles

| Skill | Loaded by | Role |
| --- | --- | --- |
| `coordinator.md` | `apps/daemon/lib/ev-main-agent.mjs` | Main agent: reading intent, coordinating work, choosing models |
| `memory.md` | `apps/daemon/lib/ev-memory.mjs` | Background memory learner: attributing cause, separating said vs. guessed, forgetting |
| `history.md` | `apps/daemon/lib/ev-memory.mjs` | Dated timeline writer and folder |
| `portrait.md` | `apps/daemon/lib/portrait.mjs` | Portrait writer: synthesising situated understanding of the user |
| `review.md` | `apps/daemon/lib/ev-quality-gate.mjs` | Quality reviewer: inspecting deliverables, altitude checks, loop-stall awareness |
| `worker.md` | `apps/daemon/lib/ev-work-prompts.mjs` | Execution agent: owning work end-to-end, adapting to obstacles, verifying outcomes |
| `grouping.md` | `apps/daemon/lib/threads.mjs` | Thread organiser |
| `filing.md` | `apps/daemon/lib/threads.mjs` | Fast background thread filer |
| `model-guide.md` | `apps/daemon/lib/model-learning.mjs` | Personal model guide analyst |
| `limit-decision.md` | `apps/daemon/lib/limit-decision.mjs` | Subscription limit weigher |
