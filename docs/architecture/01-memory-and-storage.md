# 01 — Memory & Storage Architecture

> Concrete engineering spec for KenWise's **Two-Plane Memory Architecture** and **PostgreSQL / PGlite** storage layer.

---

## 1. Design Goals

1. **Zero retrieval overhead on normal conversation turns:** KenWise already knows who you are, what you're doing, your preferences, and your active schedules via compact prompt-cached Active Memory.
2. **Context-frame relevance, not surface similarity:** When searching history, retrieve genuinely relevant cross-domain material (e.g., an old note on evolutionary biology or a video with a clock) while rejecting surface-similar noise from the wrong frame (e.g., fictional character relationship notes during analytical relationship research).
3. **Clean conflict resolution without duplicate state:** Active truth updates in place with git history; archive records remain immutable and timestamped.
4. **Full multimodal recall:** Search text, code, docs, images, screenshots, audio memos, and video clips natively in one unified embedding space (**EmbeddingGemma 2**).
5. **Same database schema locally and in the cloud:** Zero dialect divergence between a laptop and a 24/7 cloud VM.

---

## 2. Database Engine: PostgreSQL (Cloud) + PGlite (Local)

| Deployment | Engine | Vector Extension | Full-Text | Transport |
| --- | --- | --- | --- | --- |
| **Cloud / Dedicated Host** | PostgreSQL 16+ | `pgvector` (HNSW) | Native `tsvector` + GIN | Connection pool (`pg` / `postgres`) |
| **Personal Computer (Standalone)** | **PGlite** (in-process WASM Postgres, persisted to disk) | `pgvector` (WASM build) | Native `tsvector` + GIN | Single shared in-process handle |

One SQL migration set runs identically on both backends.

### Core Relational Schema

```sql
-- 1. Immutable raw log of all messages, agent outputs, and imported events
CREATE TABLE events (
  id              UUID PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  actor           TEXT NOT NULL,          -- 'user' | 'kenwise' | 'agent:<id>' | 'external:<id>'
  scope           TEXT NOT NULL DEFAULT 'user_global',
  content         TEXT NOT NULL,
  metadata        JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  tsv             TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX idx_events_time ON events (created_at DESC);
CREATE INDEX idx_events_conv_time ON events (conversation_id, created_at DESC);
CREATE INDEX idx_events_tsv ON events USING GIN (tsv);

-- 2. Coherent conversation episodes & imported documents (indexed for semantic search)
CREATE TABLE archive_items (
  id              UUID PRIMARY KEY,
  kind            TEXT NOT NULL,          -- 'episode' | 'doc' | 'agent_run' | 'image' | 'audio' | 'video'
  scope           TEXT NOT NULL DEFAULT 'user_global',
  title           TEXT NOT NULL,
  preview         TEXT NOT NULL,          -- compact 1-2 line preview shown to the filter model
  body            TEXT,                   -- full text (NULL for binary-only media)
  media_path      TEXT,                   -- local/object-store path for raw image/audio/video
  mime_type       TEXT,
  event_ids       UUID[] NOT NULL DEFAULT '{}',
  tags            TEXT[] NOT NULL DEFAULT '{}',
  occurred_at     TIMESTAMPTZ NOT NULL,   -- when the conversation/event actually happened
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  emb_256         vector(256),            -- Matryoshka L2-normalized fast scan (EmbeddingGemma 2)
  emb_768         vector(768),            -- Full precision EmbeddingGemma 2 vector for rescoring
  tsv             TSVECTOR GENERATED ALWAYS AS (
                    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(preview, '') || ' ' || coalesce(body, ''))
                  ) STORED
);
CREATE INDEX idx_archive_occurred ON archive_items (occurred_at DESC);
CREATE INDEX idx_archive_scope ON archive_items (scope, occurred_at DESC);
CREATE INDEX idx_archive_emb256 ON archive_items USING hnsw (emb_256 vector_cosine_ops);
CREATE INDEX idx_archive_tsv ON archive_items USING GIN (tsv);

-- 3. Watermarks for scheduled consolidation & archive episode chunking
CREATE TABLE memory_watermarks (
  job_name        TEXT PRIMARY KEY,       -- 'active_memory_consolidate' | 'episode_chunker' | 'session_import:<src>'
  last_event_time TIMESTAMPTZ NOT NULL,
  last_event_id   UUID,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

Operational tables (`agents`, `tasks`, `runs`, `approvals`, `grants`, `nodes`, `schedules`) live in the same database so state transitions commit atomically.

---

## 3. Plane 1 — Active Memory (Git-Versioned `.md` Files, Progressive Disclosure)

Active Memory is a plain, git-versioned directory owned by the KenWise Engine (`$KENWISE_DATA/memory/`):

```text
memory/
├── INDEX.md               # Always injected into prompt-cached context (~1-2 KB max)
├── user.md                # Who the user is: taste, communication style, principles, key facts
├── schedules.md           # Active reminders, recurring routines, upcoming commitments
├── projects/
│   ├── kenwise.md         # Current goals, decisions, open questions per active project
│   └── ...
├── agents/
│   └── <agent-id>.md      # KenWise's manager notes on each specialist / external bot
└── notes/
    └── <slug>.md          # Curated standing reference notes & pointers to deeper archive topics
```

### Progressive Disclosure Rules
1. **`INDEX.md` stays tiny (~1–2 KB):** Contains a concise snapshot of current focus, active reminders/schedules, and a short directory listing of linked `.md` files with 1-line summaries of what each holds.
2. **On-demand reading:** KenWise reads any linked `.md` file via `read_memory(path)` (~1ms local read) only when relevant to the turn.
3. **Never dump raw logs into Active Memory:** Active Memory holds *current, curated truth*—not conversation transcripts.

### Two Update Paths
1. **Scheduled Consolidation (default: every few hours / nightly / after N new turns):**
   - Reads `events` since `memory_watermarks['active_memory_consolidate']`.
   - Reviews what actually changed about the user, active projects, preferences, schedules, or lessons from specialist runs.
   - Edits the relevant `.md` files directly—**replacing outdated statements in place** (resolving old-vs-new conflicts cleanly)—updates `INDEX.md`, commits to git with a clear commit message, and advances the watermark.
   - Triggers propagation of relevant updates to managed OpenClaw specialists' `USER.md` / `SOUL.md` / `skills/` (see [02-agents-and-control.md](./02-agents-and-control.md)).
2. **Immediate User Invocation:**
   - When the user explicitly asks (*"remember X"*, *"remind me about Y"*, *"forget Z"*), KenWise updates the `.md` file immediately in that turn (and commits to git).
   - **`forget` cascades everywhere:** Deletes matching rows from `events` and `archive_items`, removes media files, edits Active Memory `.md` files, and rewrites/prunes git history if requested for hard erasure.

---

## 4. Plane 2 — Deep Archive & `EmbeddingGemma 2` Indexing

Everything that happens is preserved in `events` and indexed asynchronously into `archive_items`:

### What Gets Indexed
- **Episode Blocks (`kind = 'episode'`):** An async background worker groups consecutive turns on the same sub-topic (typically 3–10 turns, or session boundaries) into one coherent episode with an auto-generated crisp `title`, 1–2 line `preview`, `occurred_at`, `event_ids`, and light `tags`. *(Never embed isolated 3-word turns like "ok sounds good".)*
- **Documents & Agent Runs (`doc`, `agent_run`):** Imported notes, deliverables, and specialist run summaries.
- **Multimodal Artifacts (`image`, `audio`, `video`):** Embedded **directly** via EmbeddingGemma 2's native vision and audio towers—no lossy captioning pipeline required to find *"the video with a clock talking about xyz"*.

### EmbeddingGemma 2 Pipeline Details
- **Modular runtime loading:** Load text-only (~191MB quantized) if a host has no media; load full multimodal (~567MB quantized, 740M params) on hosts indexing images/audio/video.
- **Asymmetric instruction prefixes (text only):**
  - Indexed text item: `title: {title} | text: {content}`
  - Search probe: `task: search result | query: {probe}` (or `task: code retrieval | query: {probe}` for code)
  - Non-text media (image/audio/video): raw modality input, no prefix.
- **Two-stage Matryoshka cascade:**
  1. Truncate 768d embedding to **256d + L2-normalize** → stored in `emb_256` with HNSW index for ~10ms candidate fetch.
  2. Rescore top candidates using full **768d** `emb_768` before passing previews to the reasoning filter.

---

## 5. The Archive Retriever (`search_archive`)

Archive retrieval runs as a dedicated, fast **Memory Specialist** (`EmbeddingGemma 2` + fast reasoning model such as `gpt-6-luna` / Flash-class) with **two distinct modes**:

### Mode 1: Chronological / Targeted Lookup
- Used for time- or source-anchored requests (*"what did we discuss last Tuesday?"*, *"check our March notes on pricing"*).
- Runs a direct SQL filter on `occurred_at`, `kind`, `scope`, and optional `tsv` keywords—skipping unnecessary vector guesswork—then summarizes or returns exact verbatim `events`.

### Mode 2: Associative / Multimodal Deep Search
- Used when searching broadly across months of conversations, docs, and media for context-relevant insights:
  1. **Multi-Angle Probe Generation (~150ms):** Fast model reads the active conversation frame (what the user is actually trying to do/research) and emits **2–4 conceptual/cross-domain probes** plus exact keywords (and explicit `exclude` frame guidance, e.g., *"exclude fictional story notes"*).
  2. **Parallel Wide Search (~15–30ms):** Runs all probes in parallel over `archive_items` (256d HNSW → 768d rescore) + BM25 `tsvector`, returning **25–40 compact items** (`id`, `kind`, `occurred_at`, `title`, `preview`).
  3. **Context-Frame Filter & Optional 2nd Hop (~300–500ms):**
     - The fast reasoning model evaluates the ~25–40 compact previews (~1.5K tokens) strictly against the **current conversation frame** and **Active Memory truth** (catching stale archive entries by date).
     - Rejects surface-similar wrong-frame fluff (e.g., character drama notes during analytical relationship research).
     - If a selected item points to a linked entity/event needed to answer (multi-hop chain), fires **at most 1 follow-up search** (~15ms).
  4. **Selective Hydration:** Fetches full `body` / verbatim `events` / `media_path` **only** for the 2–5 kept items, returning a crisp, timestamped, source-linked brief to the caller.

### Latency & Trigger Strategy
- **Normal turns:** `0ms` archive latency (Active Memory `INDEX.md` is prompt-cached; linked `.md` files read in ~1ms).
- **Explicit `search_archive` tool:** Called synchronously by KenWise (or an external bot via MCP) when it knows it needs historical dates, media, or deeper context before replying.
- **Quiet Background Scout (non-blocking):** On a clear shift into a substantive topic (research, planning, strategy), runs Mode 2 asynchronously in the background. If it finds nothing high-signal, it stays silent; if it finds a genuine non-obvious gem not in Active Memory, it attaches it to the conversation's working buffer for the next turn.

---

## 6. Verification Plan (No Meaningless Unit Tests)

Instead of mocking embeddings in brittle unit tests, validate the memory engine with a **25-scenario Real-Model Memory Eval Harness** seeded with realistic multi-month histories + sample images/videos:
- **Context-Frame Precision:** Finds cross-domain analytical note (abdomen evolution) while rejecting surface-similar narrative note (Alice & Bob).
- **Multimodal Recall:** Finds specific media (*"video with a clock discussing xyz"*) from a noisy library.
- **Temporal & Conflict Accuracy:** Date-range lookups (*"last Tuesday"*) and superseded decisions (Active `.md` overrides stale archive log).
- **Multi-Hop Recall:** Connects 2 separate sessions across weeks via the 2nd-hop follow-up.
- **Silence on Noise:** Returns zero items when nothing in the archive genuinely helps.
