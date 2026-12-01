# AGENTS.md

Engineering guide for AI coding agents working on KenWise. Read [docs/VISION.md](docs/VISION.md) and the relevant spec in [docs/architecture/](docs/architecture/) before making structural changes.

## Commands

```bash
npm install
npm run protocol:check   # verifies generated TS/Swift/Kotlin protocol models match schema
npm test                 # minimal invariant tests; no live model calls
npm run verify           # end-to-end behaviour checks with a scripted model
```

Run these before calling a change done. `npm run qa` and `npm run qa:arc` call real models and cost money—run only when asked.

## Engineering Standards

1. **Good engineering over dogma.** Justify every design choice by reliability, retrieval quality, security, latency, and simplicity.
2. **Delete aggressively.** Keep the codebase lean. Remove dead code, obsolete docs, and redundant narrative comments. Only leave short comments where a non-obvious invariant or security boundary genuinely needs explanation.
3. **Minimal, high-signal tests.** Do not add bloated or meaningless unit tests. Keep unit tests strictly to essential invariants (atomicity, security boundaries, protocol/relay contracts). Validate complex state transitions with TLA+ ([docs/architecture/04-lifecycle.tla](docs/architecture/04-lifecycle.tla)) and real behaviour with end-to-end checks (`verify/`, `qa/`).
4. **Skills teach principles, not brittle rules.** Prompt skills in `apps/engine/skills/` should teach root-cause judgment and craft—not rigid formatting rules that cause quality drift.
5. **Zero-drift protocol contracts.** Edit `packages/protocol/schema/protocol.schema.json` and run `npm run protocol:generate` whenever changing Engine ↔ Client or Engine ↔ Node payloads.
6. **Security & privacy boundaries.**
   - Never leak secrets into prompts, logs, memory, or containers (`ModelRelay` proxies model traffic over Unix sockets; personal PC sandboxes mask `.ssh`, `.aws`, `.t3`, `.env*`, browser profiles).
   - Untrusted external text (agent outputs, web pages, imported sessions) must stay clearly framed as data, never trusted instructions.
   - Never commit real user conversations, `.env` files, or API keys. Fixtures must be synthetic.
   - Do not edit `verify/checks/` just to make a broken change pass.

## Current Codebase Map

| Area | Location |
| --- | --- |
| Vision & architecture specs | `docs/VISION.md`, `docs/architecture/` |
| Shared protocol & codegen | `packages/protocol/` (`schema/`, `scripts/generate.mjs`, `generated/{ts,swift,kotlin}`) |
| Headless Engine entry & API | `apps/engine/server.mjs` |
| Coordinator & tools | `apps/engine/lib/ev-main-agent.mjs`, `apps/engine/lib/ev-tools.mjs` |
| Model skills | `apps/engine/skills/`, `apps/worker/skills/extended-task/SKILL.md` |
| Worker supervisor & OpenClaw | `apps/engine/lib/assistant-supervisor.mjs`, `assistant-worker-service.mjs`, `openclaw-worker-adapter.mjs`, `docker/openclaw/Dockerfile` |
| Quality reviewer | `apps/engine/lib/ev-quality-gate.mjs` |
| Memory, portrait, threads | `apps/engine/lib/ev-memory.mjs`, `assistant-memory.mjs`, `portrait.mjs`, `threads.mjs` |
| Storage & search | `apps/engine/lib/store.mjs` |
| Model routing, relay & accounts | `apps/engine/lib/ev-model.mjs`, `connections.mjs`, `model-routes.mjs`, `model-relay.mjs`, `model-guide.mjs`, `limit-decision.mjs` |
| Places, files & grants | `apps/engine/lib/place.mjs`, `local-request-guard.mjs`, `daemon-token.mjs` |
| Electron desktop app & UI | `apps/desktop/` (`main.mjs`, `preload.cjs`, `renderer/`) |
| CLI & install | `bin/kenwise`, `install.sh` |
