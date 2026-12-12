# Engine Skills

Prompt skills loaded by KenWise Engine roles. Per `AGENTS.md`, skills teach root-cause judgment and craft rather than brittle formatting rules.

| Skill | Used by | Purpose |
| --- | --- | --- |
| `coordinator.md` | `apps/engine/lib/ev-main-agent.mjs` | Chief-of-staff coordinator: intent judgment, delegation, Two-Plane Memory, proactive work |
| `review.md` | `apps/engine/lib/ev-quality-gate.mjs` | Quality reviewer: inspecting real deliverables against intent and user standards |
| `worker.md` | `apps/engine/lib/ev-work-prompts.mjs` | Execution worker: orienting, verifying real outcomes, honoring boundaries |
