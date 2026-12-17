# KenWise

**KenWise** is an open-source personal chief-of-staff ("second you") that learns how you think, decide, and judge quality—and uses that understanding to manage a workforce of specialized agents on your behalf.

> **Direction & Specs:** See [docs/VISION.md](docs/VISION.md) and [docs/architecture/](docs/architecture/) for the locked target architecture (two-plane memory, Postgres/PGlite + `EmbeddingGemma 2`, persistent OpenClaw specialists + external bots via Remote MCP, Electron desktop + Pure Native iOS/Android clients, and 24/7 Cloud Engine paired with your Local PC Execution Node).

![KenWise interface](assets/hero.jpg)

---

## Architecture Overview

KenWise separates **understanding the user** from **executing work**:

- **KenWise Engine:** Headless control plane owning your Active Memory (git-versioned `.md` files with progressive disclosure), Deep Archive (searchable history + multimodal media), Agent Registry, Coordinator/Reviewer loop, Model Router + `ModelRelay`, and Scoped Remote MCP Server.
- **Agent Workforce:** Disposable OpenClaw workers for nominal errands, persistent specialized OpenClaw agents whose skills and souls KenWise evolves from real outcomes, and external cloud bots (e.g., Grok Bots) connected via MCP + A2A/API directives.
- **Clients:** Moving from the initial local web UI to a fast **Electron** desktop app and **Pure Native** iOS (SwiftUI) and Android (Jetpack Compose) companion apps driven by a single generated protocol contract (`packages/protocol`).

---

## Current Status & Quick Start

The codebase is organized around the headless **Engine** (`apps/engine`), **Electron Desktop App** (`apps/desktop`, React 19 + Vite + TypeScript under `apps/desktop/src`), **Zero-Drift Protocol** (`packages/protocol`, emitting TS/Swift/Kotlin models), and containerized **OpenClaw** execution (`docker/openclaw`).

**Requirements:** Node.js 22.19+, Docker or Podman.

```bash
# Seamless Desktop install (Linux/macOS — builds UI, installs app icon & .desktop entry):
curl -fsSL https://raw.githubusercontent.com/vulbsti/KenWise/main/install.sh | bash -s -- --desktop

# Or from a local checkout:
npm install
npm --prefix apps/desktop install
npm --prefix apps/desktop run build
npm run openclaw:image                # builds the ev-openclaw container image
npm run desktop                       # launches the Electron desktop app (auto-starts Engine)
# Headless server mode:
npm run engine                        # starts the headless KenWise Engine only
```

For environment variables, accounts, local endpoints, places, and file permissions, see [docs/configuration.md](docs/configuration.md).

---

## Development & Verification

```bash
npm run protocol:check   # verifies generated TS/Swift/Kotlin models match schema
npm test                 # minimal invariant tests (no live model calls)
npm run verify           # end-to-end behaviour checks against scripted model
```

`npm run qa` and `npm run qa:arc` invoke live models and incur API cost—run only when explicitly needed.

---

## Documentation

- [docs/VISION.md](docs/VISION.md) — North-star direction and phased roadmap
- [docs/architecture/01-memory-and-storage.md](docs/architecture/01-memory-and-storage.md) — Two-plane memory, Postgres/PGlite, `EmbeddingGemma 2`
- [docs/architecture/02-agents-and-control.md](docs/architecture/02-agents-and-control.md) — Agent Registry, persistent specialists, external bot control
- [docs/architecture/03-engine-nodes-and-clients.md](docs/architecture/03-engine-nodes-and-clients.md) — Headless Engine, Paired Local PC Node, zero-drift protocol, Electron & Pure Native mobile
- [docs/architecture/04-lifecycle.tla](docs/architecture/04-lifecycle.tla) — TLA+ lifecycle & safety specification
- [docs/configuration.md](docs/configuration.md) — Runtime settings and paths
- [AGENTS.md](AGENTS.md) — Engineering guide for AI coding agents
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md)
