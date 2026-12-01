# 03 — Engine, Paired Execution Nodes & Native-Grade Clients

> Concrete engineering spec for KenWise's decoupled Control Plane, **first-class 24/7 Cloud Engine + Paired Local PC Node** model, **zero-drift protocol codegen**, Electron desktop app, Pure Native mobile apps, and the target monorepo layout for Step 2b.

---

## 1. Three Decoupled Planes

1. **KenWise Engine (`apps/engine` — Headless):**
   - Runs anywhere: your personal PC, a dedicated home machine, or a 24/7 isolated cloud VM.
   - Owns Active Memory (`.md`), Deep Archive (`Postgres` / `PGlite`), Agent Registry, Coordinator/Reviewer/Proactive loop, Model Router + `ModelRelay`, Secrets Vault, and Scoped Remote MCP Server.
   - Exposes **one versioned Control API** (HTTP + WebSocket push) — zero dependency on any browser tab being open.

2. **Paired Execution Hosts / Nodes (First-Class Multi-Host):**
   - An **Execution Node** is any machine paired with the Engine that can run managed workers (OpenClaw specialists, disposables) and file/browser operations.
   - **Standalone PC setup:** Engine + local PC Node run on the same laptop.
   - **24/7 Cloud + Paired PC setup (Core Feature):** The Engine and its dedicated Cloud Execution Node run 24/7 on an isolated cloud VM, while your **personal laptop/desktop pairs as a secondary Execution Node** whenever awake.
     - Cloud tasks, schedules, web research, and specialist bots keep running 24/7 even when your laptop is shut.
     - Whenever a task needs files on your personal PC, the Engine routes it to your paired PC Node (queueing cleanly if asleep, resuming when awake, verified in [04-lifecycle.tla](./04-lifecycle.tla)).
   - **Host Trust Modes:**
     - `dedicated` (cloud VM / dedicated device): full autonomy inside that computer (persistent specialist dirs, full browser, terminal, background work). External real-world mutations still follow approval tiers.
     - `personal_sandbox` (your personal PC): agents have full freedom + browser + persistent specialist dirs *inside* the isolated sandbox zone; reading personal folders is opt-in globally (always masking `.ssh`, `.aws`, `.t3`, `.env*`, browser profiles); writing/mutating outside the sandbox requires explicit permission or a Tier 1 diff-and-apply approval card.

3. **Thin, Fast Clients (Desktop + Mobile):**
   - Pure UI + OS integration (notifications, tray, file pickers, live agent browser preview).
   - Zero heavy business logic in the clients; all state streams reactively over WebSocket from the Engine.

---

## 2. Zero-Drift Protocol Without KMP (`packages/protocol`)

Instead of sharing a heavy cross-platform runtime (like KMP's Gradle/Kotlin-Native/Xcode bridge) just to avoid DTO drift across thin clients, **the protocol schema itself is the single source of truth**:

```text
packages/protocol/
├── schema/
│   ├── rpc.schema.json          # All client → engine commands (send_message, approve_card, ...)
│   ├── events.schema.json       # All engine → client WebSocket events (delta, step, approval, ...)
│   ├── models.schema.json       # Core types: Conversation, Agent, Run, ApprovalCard, NodeStatus
│   └── node.schema.json         # Engine ↔ Paired Execution Node protocol
├── scripts/
│   └── generate.mjs             # Emits TS/Zod + Swift Codable + Kotlin @Serializable
└── generated/
    ├── ts/                      # Consumed by apps/engine & apps/desktop
    ├── swift/                   # Consumed by apps/mobile-ios (pure Swift Codable)
    └── kotlin/                  # Consumed by apps/mobile-android (pure Kotlin @Serializable)
```

### Why This Guarantees Zero Drift With Fewer Bugs
- Any protocol change (e.g., adding a field to `ApprovalCard` or a new `RunEvent` variant) regenerates TypeScript, Swift, and Kotlin models in one command.
- **Engine, Electron, iOS, and Android all fail to compile immediately** if a consumer hasn't handled the change—no silent runtime drift.
- AI coding agents write 100% idiomatic TypeScript, SwiftUI, and Jetpack Compose with zero KMP/Objective-C/Gradle-in-Xcode bridge errors.
- CI runs `protocol:check` to fail any PR where `generated/` is out of date with `schema/`.

### Wire Protocol (Fast, Optimistic, Zero Polling)
- **WebSocket (`/ws/v1`):** Authenticated persistent duplex channel with monotonic `seq` numbers for lossless catch-up on reconnect (especially on flaky mobile networks).
- **HTTP (`/api/v1/*`):** Binary uploads/downloads (images, audio, video, artifacts), pairing handshake, health checks, and scoped remote MCP endpoint (`/mcp/v1`).
- **Node Tunnel (`/ws/node/v1`):** Authenticated outbound WebSocket initiated *from* the Paired Local PC Node *to* the Cloud Engine (so your home/laptop PC never needs inbound port forwarding!).

---

## 3. Connectivity Bridge (Anywhere Access)

1. **Same Machine (Electron ↔ Local Engine):** Direct loopback (`127.0.0.1`) or Unix domain socket + local auth token.
2. **Cross-Device (Mobile / Remote Desktop ↔ Home PC or Cloud Engine):**
   - **Primary:** Native **Tailscale / WireGuard** private mesh (zero open ports, automatic NAT traversal, end-to-end WireGuard encryption).
   - **Optional Zero-Config Relay:** Lightweight E2E-encrypted relay tunnel for users who don't want to set up Tailscale, and for terminating scoped HTTPS MCP/webhook endpoints required by external cloud bots (e.g., Grok Bots).

---

## 4. Client Architectures

### Desktop App — Electron (`apps/desktop`)
Following the proven architecture that keeps apps like T3 Code fast and smooth:
- **Shell:** Electron main process (spawns/connects to local Engine or connects to remote Cloud Engine, manages OS tray, native notifications, secure keychain token storage, and optional paired local PC Node toggle).
- **Renderer:** Fast decoupled frontend over WebSocket push (optimistic updates, normalized client store, virtualized message/log lists, zero polling).
- **Key Surfaces:**
  - Single-stream conversation & threads,
  - **Approval Cards** (including **Diff & Apply** for personal-PC sandbox edits and Tier 1 external actions),
  - **Agent Workforce view** (persistent specialists, live steps, git-diff history of `SOUL`/`SKILL`/`USER` evolutions with 1-click revert, external bot status),
  - **Live Agent Browser Viewer** (watch container Chromium live and click to take over logins/2FA/checkout cleanly).
- **Transition Rule (Step 2b):** Keep the existing clean UI (`assistant.html`/`assistant.css`/`assistant.js`) intact and working inside the Electron shell during reorganization, then upgrade incrementally to React + Vite + TypeScript once the monorepo layout and protocol are settled.

### Mobile Apps — Pure Native (`apps/mobile-ios`, `apps/mobile-android`)
- **iOS (`apps/mobile-ios`):** Pure **Swift + SwiftUI**, `URLSessionWebSocketTask`, generated `Codable` models, SwiftData/SQLite lightweight display cache, APNs push notifications + interactive Approve/Dismiss notification actions.
- **Android (`apps/mobile-android`):** Pure **Kotlin + Jetpack Compose**, `OkHttp` WebSocket, generated `@Serializable` models, Room lightweight display cache, FCM/UnifiedPush notifications + quick-action approvals.
- **Target footprint & UX:** ~5–8 MB binaries, true 120fps native scrolling/gestures, instant cold start, works even when the Desktop Electron window is closed because Mobile connects straight to the Engine.

---

## 5. Target Monorepo Layout (Step 2b Reorganization)

After **Step 2a** deletes obsolete code/docs/comments, **Step 2b** reorganizes the repository into this clean, agent-friendly structure (moving away from the old `apps/daemon` + browser-tab `apps/web` framing while keeping the working UI intact inside `apps/desktop`):

```text
KenWise/
├── apps/
│   ├── engine/                 # Headless KenWise Engine (formerly apps/daemon)
│   │   ├── server.mjs          # Control API + WS server entry
│   │   ├── lib/                # Engine modules (memory, agents, nodes, models, relay, place)
│   │   ├── skills/             # Principle-oriented agent/engine skills
│   │   └── tests/              # Minimal high-signal invariant tests only
│   ├── desktop/                # Electron desktop shell + UI (wraps preserved UI from apps/web)
│   │   ├── main.mjs            # Electron main process (engine lifecycle, tray, window)
│   │   ├── preload.mjs         # Minimal secure IPC bridge
│   │   └── renderer/           # Existing UI preserved & evolved here (no longer a browser tab)
│   └── worker/                 # OpenClaw worker runtime skills & extensions
├── packages/
│   └── protocol/               # Single-source JSON/OpenAPI schemas + TS/Swift/Kotlin codegen
├── docker/
│   └── openclaw/               # Hardened OpenClaw container image
├── docs/
│   ├── VISION.md               # Locked north-star direction
│   ├── architecture/           # Concrete specs (01..04)
│   └── configuration.md        # Clean, current config reference
├── verify/                     # Real-behaviour end-to-end checks
├── qa/                         # Real-model evaluation scenarios & memory evals
├── bin/                        # CLI entry (`kenwise`)
└── scripts/                    # Dev/build/eval runners
```

*(Native `apps/mobile-ios/` and `apps/mobile-android/` are added in Step 5 once `packages/protocol` codegen is live.)*
