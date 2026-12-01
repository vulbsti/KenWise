# 02 — Agent Registry, Persistent Specialists & External Bot Control

> Concrete engineering spec for how KenWise creates, delegates to, reviews, gives feedback to, and continuously evolves **managed specialists (OpenClaw)**, **disposable workers**, and **external cloud bots (e.g., Grok Bots)**.

---

## 1. Core Model: One `AgentRegistry`, Three Archetypes

Every worker KenWise coordinates is registered in `agents` (in Postgres/PGlite) under one unified **`AgentAdapter`** contract:

| Archetype | Lifespan | Runtime | Control Level | Use Case |
| --- | --- | --- | --- | --- |
| **Disposable Worker** | Single task | Ephemeral OpenClaw container | Task brief only | Nominal one-off errands, quick scripts, isolated throwaway research |
| **Managed Specialist** | Persistent (months/years) | Persistent OpenClaw agent workspace | **Tier A (Direct):** KenWise owns & git-versions `SOUL.md`, `USER.md`, `MEMORY.md`, `skills/` | Ongoing domains: *Finance Manager*, *Content Creator*, *Engineering Ops*, *Travel & Admin* |
| **External Bot** | Persistent (third-party hosted) | Cloud/remote agent (e.g., Grok Bot, A2A agent, custom API bot) | **Tier B (Two-Way):** Pull via KenWise Remote MCP Server + Push via A2A/API/update directives | Specialized external bots the user connects to KenWise |

### Unified `AgentAdapter` Interface

```ts
export interface AgentAdapter {
  readonly kind: 'openclaw_disposable' | 'openclaw_specialist' | 'external_a2a' | 'external_webhook';

  /** Submit a delegated task with scoped context & approval policy */
  dispatch(task: DelegatedTask): Promise<RunHandle>;

  /** Send mid-run steering or review feedback on an active/completed run */
  sendFeedback(runId: string, feedback: ReviewFeedback): Promise<void>;

  /** Stream live steps, tool activity, browser preview URLs, and artifacts */
  subscribe(runId: string, onEvent: (ev: RunEvent) => void): () => void;

  /** Push an evolution update (skill, soul, user-context, or directive) */
  applyEvolution(agentId: string, patch: EvolutionPatch): Promise<EvolutionResult>;

  /** Pause/hold without destroying state */
  hold(runId: string): Promise<void>;
}
```

---

## 2. Tier A — Managed Persistent Specialists (OpenClaw)

Instead of destroying every OpenClaw environment after one task, each persistent specialist owns a durable, git-versioned directory on its assigned Execution Host (`$KENWISE_DATA/agents/<agent-id>/`):

```text
agents/finance-manager/
├── .git/                    # Full diff history of every soul/skill/memory evolution
├── SOUL.md                  # Role, persona, quality standards, risk boundaries
├── AGENTS.md                # Boot routine & standard operating procedure
├── USER.md                  # Auto-projected slice of KenWise Active Memory for finance
├── MEMORY.md                # Specialist's curated long-term domain memory (what worked/failed)
├── memory/
│   └── YYYY-MM-DD.md        # Daily domain execution logs
├── skills/
│   └── <skill-name>/SKILL.md # Domain playbooks & MCP tool bindings
├── workspace/               # Persistent working files, reports, scripts
└── browser-profile/         # Isolated persistent Chromium profile (opt-in per specialist)
```

### How KenWise Evolves Managed Specialists Over Time
1. **Review → Feedback → Root-Cause Evolution Loop:**
   - When a specialist finishes a run, KenWise's Reviewer inspects the deliverables (files, diffs, rendered pages, execution logs) against the user's standards.
   - If quality falls short, KenWise sends concrete `ReviewFeedback` back to the specialist (not just a silent generic retry).
   - **Lessons are principles and aesthetics, not brittle rules:** Recording surface rules (*"never use bullet points; always add table X"*) causes quality drift over time because format gets mistaken for quality. Instead, KenWise analyzes *why* the user liked or rejected an output—the underlying cause, taste, or judgment—and distills a durable principle (keeping hard rules only for genuine invariants or explicit user mandates).
     - *Example (good principle):* *"In financial updates, the user reacted poorly to the summary because it restated raw numbers without showing what actually shifted or why it mattered. Lead with causality and decision-relevant deltas; choose prose, bullets, or tables based on what makes the movement clearest."*
2. **Atomic Boundary Updates (Modelled in `04-lifecycle.tla`):**
   - KenWise **never** mutates `SOUL.md`, `USER.md`, or `skills/` while a specialist run is mid-flight.
   - Pending `EvolutionPatch`es queue cleanly and apply **atomically between runs**, committed to the specialist's git repo with a short rationale (e.g., `chore(soul): clarify financial insight principle — lead with causality and decision-relevant deltas`).
   - Users can inspect every specialist's git diff history in the Electron desktop app and revert any evolution with one click.
3. **Automatic `USER.md` Projection:**
   - Whenever KenWise's scheduled Active Memory consolidation updates `memory/user.md` or relevant project files, KenWise regenerates the scoped `USER.md` slice for affected specialists and queues a clean git commit between runs.

---

## 3. Tier B — External / Cloud Bots (e.g., Grok Bots)

External bots run on third-party clouds where KenWise cannot mount their filesystem. Controlling *how they work* (not just sending one-shot prompts) uses a **Two-Way Control Architecture**:

```
                    ┌──────────────────────────────────────────┐
                    │             KenWise Engine               │
                    │  Active Memory (.md) + Deep Archive      │
                    └───────────┬──────────────────▲───────────┘
                                │                  │
      (1) PUSH: A2A / API /     │                  │ (2) PULL: KenWise Scoped
          Webhook / Directives  │                  │     Remote MCP Server
          • Delegate tasks      │                  │     (Streamable HTTP + OAuth/Bearer)
          • Review feedback     │                  │     • get_user_brief(domain)
          • "Update your Skill/ │                  │     • read_playbook(agent_id)
             Routine/Memory"    │                  │     • search_archive(frame, query)
                                ▼                  │     • request_approval(action)
                    ┌──────────────────────────────┴───────────┐
                    │       External Cloud Bot (Grok Bot)      │
                    │  Persistent VM, browser, saved Skills &  │
                    │  Routines, connected to KenWise via MCP  │
                    └──────────────────────────────────────────┘
```

### Channel 1: Pull — KenWise as a Scoped Remote MCP Server (The Source of Truth)
- KenWise exposes a remote **Streamable HTTP MCP** endpoint (reachable via Tailscale Funnel or the E2E relay tunnel) protected by **per-bot scoped OAuth 2.1 / Bearer tokens**.
- Each connected external bot mounts KenWise as an MCP server with **strictly scoped capabilities**:
  - `kenwise.get_user_brief()` → returns the live projected `USER.md` slice for that bot's domain.
  - `kenwise.get_playbook()` → returns KenWise's latest operating rules, taste guidelines, and recent review lessons for that bot (`agents/<bot-id>.md`).
  - `kenwise.search_archive(frame, query, date_range?)` → runs KenWise's Archive Retriever scoped strictly to domains that bot is allowed to see (never leaking unrelated personal data or secrets).
  - `kenwise.request_approval(action_card)` → lets the external bot submit a Tier 1 approval card to the user's Electron/Mobile app before taking an external side effect.
- **Why this works cleanly:** Whenever KenWise learns something new about you, updating KenWise's Active Memory updates every connected external bot **immediately on its next MCP call**—regardless of the vendor's closed internal memory format.

### Channel 2: Push — Task Delegation, QA Review & Meta-Directives
- KenWise dispatches tasks and receives artifacts over the bot's native protocol (**A2A** `.well-known/agent-card.json` + SSE/webhook, or REST/webhook connector).
- When KenWise wants a persistent external bot to update its own internal saved **Skills**, **Routines**, or **Memory** (e.g., Grok Bot's native Skills/Routines), KenWise sends an explicit **meta-directive** alongside review feedback grounded in *why* the output missed the mark (*"Update your saved weekly-newsletter Skill: the opening felt generic because it recapped background the reader already knows—start with the sharpest non-obvious takeaway and earn every paragraph"*).
- KenWise logs the directive in `agents/<bot-id>.md` and **verifies adherence** during its QA review of subsequent runs.

---

## 4. Proactive Operation & Standing Work

Replacing the legacy Pi-only standing PR prototype:
- **Sensors & Triggers:** Scheduled crons, calendar/email/GitHub/webhook events, and user-created watches live in `schedules` and wake KenWise's **Triage / Anticipation** pass.
- **Triage Decisions:** `ignore` (default—silence is a feature) | `note` (update Active Memory quietly) | `prep` (delegate background work to the right persistent OpenClaw specialist or external bot so the draft/research is ready) | `nudge` (send one concise notification / Tier 1 approval card to Desktop & Mobile).
- **Calibration:** User reactions (`Helpful` / `Not now` / `Stop watching`) feed straight into Active Memory consolidation so KenWise calibrates its interruption threshold to you.

---

## 5. Host Container Reliability (Immediate Fix for Step 3)

Before upgrading OpenClaw to persistent specialists, fix the verified host bug in container launch (`openclaw-worker-adapter.mjs`):
- On Ubuntu Core 24 / snap Docker (`29.8.0`), `--security-opt no-new-privileges` combined with `--init --user uid:gid` fails with `exec /sbin/docker-init: operation not permitted` (exit `255`).
- **Fix:** Run a fast 1-second runtime capability probe on Engine startup (`docker`/`podman` test command) that selects the strongest working isolation flag set for that host (e.g., dropping redundant `--init` or adapting AppArmor/no-new-privileges cleanly when snap-Docker blocks `/sbin/docker-init`), and fail loud with an actionable diagnostic if container launch is genuinely broken.
