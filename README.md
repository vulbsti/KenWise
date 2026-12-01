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

The current codebase runs the core local daemon (`apps/daemon`), containerized OpenClaw execution (`docker/openclaw`), multi-account model routing & relay (API keys, OAuth subscriptions, local/self-hosted endpoints), places & folder grants, memory/portrait/threads, and the initial UI (`apps/web`, preserved for the upcoming Electron shell transition).

**Requirements:** Node.js 22.19+, Docker or Podman.

```bash
npm install
npm run openclaw:image   # builds the ev-openclaw container image
npm start                # starts the local daemon
```

For environment variables, accounts, local endpoints, places, and file permissions, see [docs/configuration.md](docs/configuration.md).

---

## Development & Verification

```bash
npm test          # minimal invariant tests (no live model calls)
npm run verify    # end-to-end behaviour checks against scripted model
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
