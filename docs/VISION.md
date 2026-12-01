# KenWise Vision & Architectural Direction

> **Status:** Locked north-star direction for KenWise. Built on first-principles engineering rather than dogma. Detailed component specs live under [docs/architecture/](./architecture/).

---

## 1. What KenWise Is

KenWise is a **personal chief-of-staff ("second you")** that learns how you think, decide, and judge quality—and uses that understanding to manage a workforce of agents on your behalf.

Rather than acting as a browser chatbot that spawns throwaway containers, KenWise operates in **two distinct layers**:

1. **The KenWise Layer (You, Scaled):**
   - Builds and maintains a deep, accurate model of you over time—your priorities, taste, standards, schedules, context, and decision patterns.
   - Takes routine decisions the way you would, escalating to you only when judgment, risk, or explicit permission genuinely requires you.
   - Acts as an active **manager** over other agents: decides what to spin up, delegates work, reviews and QA-tests outputs, gives concrete feedback, and evolves each agent's skills, memory, and approach as it learns more about you.

2. **The Agent Workforce Layer (Specialists, Disposables, and External Bots):**
   - **Disposable workers** for trivial, nominal one-off tasks.
   - **Persistent managed specialists** (e.g., OpenClaw agents such as a *Finance Manager*, *Content Creator*, *Research/Ops* bot) that live over months, retain domain memory, accumulate playbooks, and improve from what actually worked and what didn't.
   - **External / cloud bots** (e.g., Grok Bots or any third-party agent) plugged into KenWise so KenWise can coordinate across both its own managed agents and external services.

---

## 2. Engineering Principles

No philosophical slogans—just engineering properties that hold up under real use:

- **Decouple UI, brain, and execution:** Clients, the KenWise engine, and execution hosts communicate over one strict, versioned protocol so each runs where it makes the most sense.
- **Keep the codebase lean ("delete, delete, delete"):** Delete stale docs, bloated comments, dead abstractions, and unused modules aggressively so both humans and coding agents work cleanly.
- **Zero drift via generated contracts:** Define the Engine ↔ Client protocol once and codegen strongly typed models for TypeScript, Swift, and Kotlin—preventing silent drift without heavy cross-platform runtime bridges.
- **Match isolation to host risk:** A dedicated machine or cloud computer gives agents broad autonomy inside that box; a personal computer isolates agents in a free sandbox while gating mutations to personal data.
- **Verify real behaviour, not test theater:** Keep unit tests minimal (only essential invariants). Validate concurrency, state transitions, and real workflows through state models (TLA+) and real end-to-end behaviour checks.
- **Model- and runtime-agnostic:** Keep ownership of your context, memory, and agent definitions in open, portable formats—never locked into one vendor or one bot runtime.

---

## 3. Two-Plane Memory Architecture

Memory separates **what KenWise actively knows right now** from the **immutable archive of everything that has happened**.

### Plane 1: Active Memory (Git-Versioned `.md` Files, Progressive Disclosure)
- Human-readable, git-versioned Markdown directory (`memory/INDEX.md` linking progressively to `user.md`, `schedules.md`, `projects/*.md`, `agents/*.md`, `notes/*.md`).
- Compact `INDEX.md` stays in prompt-cached context every turn (**0ms retrieval latency** on normal turns) and tells KenWise *what* it knows and *when/where* to look deeper.
- **Updated in two ways:**
  1. **Regular background schedule:** Processes conversations and agent outcomes since the last watermark, edits `.md` files directly (resolving contradictions naturally with full git diff history), and propagates relevant updates to managed specialists.
  2. **Immediate user invocation:** Explicit *"remember X"*, *"remind me Y"*, or *"forget Z"* commits right away.

### Plane 2: Deep Archive (PostgreSQL / PGlite + `EmbeddingGemma 2` + Media)
- Immutable, timestamped record of all past conversations (raw turns + coherent episode blocks), agent runs, imported docs/notes, and raw multimodal artifacts (**images, screenshots, audio, video clips**).
- Indexed natively with:
  - Exact timestamps and source/entity metadata (fast SQL date-range & targeted queries),
  - BM25 / full-text search (`tsvector`),
  - **EmbeddingGemma 2** multimodal vectors (text + code + image + audio + video in one 768d space, Matryoshka 256d fast scan → 768d exact rescore, with task instruction prefixes).

### The Archive Retriever (`EmbeddingGemma 2` + Fast Reasoning Model)
- **Mode 1 — Chronological / Targeted Lookup:** Date-range or metadata query (*"what did we discuss last Tuesday?"*) → direct SQL lookup + concise summary.
- **Mode 2 — Associative / Multimodal Deep Search:** Multi-angle conceptual probes + BM25 across text and media → a fast reasoning model (e.g., `gpt-6-luna` / Flash-class) evaluates compact previews **strictly against the current conversation frame**, drops surface-similar wrong-frame fluff, performs an optional 2nd hop for multi-hop chains, pulls full verbatim content only for the 2–5 kept items, and hands an organized, timestamped brief to the main agent.
- **Triggering:** Invoked explicitly by KenWise (`search_archive`) when needed, plus a **quiet non-blocking background scout** on substantive topic shifts so hidden gems from months ago surface without slowing down chat.

---

## 4. Database Engine

- **PostgreSQL** (cloud / dedicated host) + **PGlite** (embedded in-process WASM Postgres on personal PCs).
- **One identical SQL schema everywhere** with native **`pgvector`** (HNSW over EmbeddingGemma 2 256d/768d vectors), **`tsvector`** full-text search, JSONB, and ACID transactions for conversations, archive episodes/media, agent registry, task runs, approvals, schedules, and watermarks.

---

## 5. Managing & Evolving Agents (Managed vs. External)

Delegation alone is easy; the core value is **continuous alignment**—keeping every specialist's memory, skills, and approach updated as KenWise learns about you.

- **Tier A — Managed Agents (OpenClaw):** Persistent specialists own git-versioned Markdown workspaces (`SOUL.md`, `USER.md`, `MEMORY.md`, `skills/*/SKILL.md`, workspace, browser session). After reviewing work or updating Active Memory, KenWise directly edits and commits improvements to the specialist's soul, skills, and projected user slice. Disposable OpenClaw instances remain available for trivial one-off errands.
- **Tier B — External / Cloud Bots (e.g., Grok Bots):** Controlled via a **two-way pattern**:
  1. **Pull (Reverse MCP):** KenWise runs a scoped remote **Streamable HTTP MCP Server** (OAuth 2.1 / Bearer) giving each external bot live access to its authorized Active Memory brief/playbook, `search_archive`, and `request_approval`. Updating KenWise's Active Memory updates every connected external bot immediately.
  2. **Push (A2A / API / Webhook + Update Directives):** KenWise delegates tasks, reviews outputs, sends explicit meta-directives when a persistent bot should update its own saved *Skill* / *Routine* / memory, and verifies adherence on subsequent deliverables.

---

## 6. System Topology, Multi-Host Execution & Native-Grade Clients

```
┌──────────────────────┐   ┌──────────────────────────┐
│ Electron Desktop App │   │ Pure Native Mobile Apps  │ ← Client Layer
│ (React + Vite + TS)  │   │ iOS: Swift / SwiftUI     │   (thin, 120fps smooth,
└──────────┬───────────┘   │ Android: Kotlin/Compose  │    ~5-8MB mobile apps)
           │               └────────────┬─────────────┘
           │   Single Typed Protocol    │
           │  (packages/protocol →      │
           │   TS / Swift / Kotlin)     │
           │  Loopback / Tailscale /    │
           │      E2E Relay Tunnel      │
           ▼                            ▼
┌─────────────────────────────────────────────────────┐
│             KenWise Engine (Headless)               │ ← Brain & Control Plane
│  - Coordinator / Manager / Reviewer / Proactive     │   (PC, home server, or
│  - Active Memory (.md) + Deep Archive (PG/PGlite)   │    24/7 isolated cloud VM)
│  - Agent Registry + Model Router + Secrets Vault    │
│  - Scoped Remote MCP Server (for External Bots)     │
└──────────────┬──────────────────────────┬───────────┘
               │                          │
               ▼                          ▼
┌────────────────────────────┐  ┌─────────────────────┐
│ Paired Execution Hosts     │  │ External Cloud Bots │ ← Execution Layer
│ - 24/7 Cloud / Dedicated   │  │ - Grok Bots         │
│ - Paired Personal PC       │  │ - A2A / MCP / APIs  │
│   Sandbox (FIRST-CLASS)    │  │   & third-party     │
└────────────────────────────┘  └─────────────────────┘
```

### Core Topology Decisions
- **First-Class Hybrid Multi-Host Execution:** Running the KenWise Engine 24/7 on a dedicated/cloud host while **pairing your personal PC as a local Execution Host when awake** is a core capability. KenWise runs continuously in the cloud *and* seamlessly accesses your personal PC's files (under your permission rules) whenever your PC is online.
- **Desktop Client — Electron (Moving Off Browser Tabs):** React + Vite + TypeScript UI inside an Electron shell (mirroring T3 Code's decoupled WebSocket + typed contracts + optimistic state architecture). During transition, we preserve the existing web UI while moving out of the browser-tab model.
- **Mobile Clients — Pure Native + Zero-Drift Codegen (No KMP):**
  - **iOS:** Pure Native **Swift + SwiftUI** (`URLSessionWebSocketTask`, `Codable`).
  - **Android:** Pure Native **Kotlin + Jetpack Compose** (`OkHttp`, `kotlinx.serialization`).
  - **How we guarantee ZERO drift without KMP:** Define every Engine ↔ Client RPC and WebSocket event once in `packages/protocol` (JSON Schema / OpenAPI). A codegen step emits strongly typed **TypeScript/Zod**, **Swift `Codable`**, and **Kotlin `@Serializable`** models on every protocol change. Any contract change becomes an immediate compile error across Engine, Electron, iOS, and Android—giving zero silent drift, ~5–8 MB binaries, 120fps native UX, and zero KMP/Xcode build-bridge bugs for coding agents.

---

## 7. Deployment-Aware Isolation & Permissions

| Host Mode | Where It Runs | Inside Workspace | Outside Workspace |
| --- | --- | --- | --- |
| **Dedicated / Cloud Host** | Rented isolated cloud VM or dedicated hardware solely for KenWise | **Full freedom:** persistent specialist workspaces, full browser, terminal, background autonomy, schedules | Isolated by the VM/machine boundary; external real-world actions follow approval tiers |
| **Personal Computer** | Your daily laptop/desktop (standalone or paired node) | **Free isolated sandbox:** agents freely browse, run tools, write code, and keep persistent specialist state inside the sandbox | **Read:** personal folders allowed if opted-in globally (always hiding `.ssh`, `.aws`, `.env`, browser profiles). **Write / mutate:** explicit permission or one-tap diff approval |

**External Action Tiers (both modes):**
- **Tier 0 (Autonomous):** Observe, research, browse, draft, prepare artifacts in workspace.
- **Tier 1 (One-Tap Approval Cards):** Preview exact diff/payload (file patch, email, calendar invite, external API mutation) and approve/edit/dismiss from Electron or Mobile.
- **Tier 2 (Scoped Standing Mandates):** Explicitly authorized recurring permissions bounded by scope, spend/rate cap, audit log, and instant revoke.

---

## 8. Execution Roadmap

1. **Step 1 — Architecture Specs & TLA+ Core Spec:** Lock in [01-memory-and-storage.md](./architecture/01-memory-and-storage.md), [02-agents-and-control.md](./architecture/02-agents-and-control.md), [03-engine-nodes-and-clients.md](./architecture/03-engine-nodes-and-clients.md), and [04-lifecycle.tla](./architecture/04-lifecycle.tla).
2. **Step 2a (PR 1) — Aggressive Codebase Cleanup ("Delete, Delete, Delete"):** Code-review the repo and delete obsolete docs/READMEs/manifestos, bloated comments, dead code, and unused abstractions so agents operate in a razor-clean codebase.
3. **Step 2b (PR 2, in succession) — Codebase Reorganization:** Restructure the monorepo to reflect the decoupled Engine + Electron Desktop (preserving the existing UI for now) + `packages/protocol` architecture and drop localhost-browser-app framing.
4. **Step 3 — Persistent OpenClaw Specialists & Two-Plane Memory Engine:** Fix host container reliability (Ubuntu snap-Docker), upgrade OpenClaw to persistent git-versioned specialists, and implement Active `.md` Memory + Postgres/PGlite Deep Archive with `EmbeddingGemma 2`.
5. **Step 4 — Typed Control Plane, Electron Shell & Paired Local PC Node:** Wire `packages/protocol` codegen, Electron desktop shell (approval cards, specialist diff inspector, live agent browser view), and first-class Cloud Engine ↔ Local PC Node pairing.
6. **Step 5 — Pure Native Mobile Apps (iOS + Android):** Build SwiftUI and Jetpack Compose companion apps against the generated protocol types over Tailscale / E2E relay.
7. **Step 6 — External Bot Federation & Proactive Autonomy:** Ship KenWise's scoped remote MCP server, A2A/API directive adapters (Grok Bots, etc.), and sensor/schedule-driven proactive operation.
