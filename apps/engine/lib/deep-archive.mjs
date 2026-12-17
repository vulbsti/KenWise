import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import pg from "pg";
import { ensurePrivateDirectorySync } from "./file-permissions.mjs";
import { FAST_DIM, FULL_DIM, l2Normalize, toPgVector, truncateAndNormalize } from "./embeddings.mjs";
import { codedError } from "./store.mjs";

export const ARCHIVE_KINDS = new Set([
  "episode",
  "doc",
  "agent_run",
  "image",
  "audio",
  "video",
  "daily_digest",
  "decision",
  "learning",
  "work_outcome",
  "research",
  "media_anchor",
]);
const MEDIA_KINDS = new Set(["image", "audio", "video"]);

export const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS events (
  id              UUID PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  actor           TEXT NOT NULL,
  scope           TEXT NOT NULL DEFAULT 'user_global',
  content         TEXT NOT NULL,
  metadata        JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  tsv             TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_conv_time ON events (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_tsv ON events USING GIN (tsv);

CREATE TABLE IF NOT EXISTS archive_items (
  id              UUID PRIMARY KEY,
  kind            TEXT NOT NULL,
  scope           TEXT NOT NULL DEFAULT 'user_global',
  title           TEXT NOT NULL,
  preview         TEXT NOT NULL,
  body            TEXT,
  media_path      TEXT,
  mime_type       TEXT,
  event_ids       UUID[] NOT NULL DEFAULT '{}',
  source_ids      TEXT[] NOT NULL DEFAULT '{}',
  slug            TEXT,
  supersedes_id   UUID,
  superseded_by   UUID,
  tags            TEXT[] NOT NULL DEFAULT '{}',
  occurred_at     TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  emb_model       TEXT,
  emb_256         vector(256),
  emb_768         vector(768),
  tsv             TSVECTOR GENERATED ALWAYS AS (
                    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(preview, '') || ' ' || coalesce(body, ''))
                  ) STORED
);
ALTER TABLE archive_items ADD COLUMN IF NOT EXISTS source_ids TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE archive_items ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE archive_items ADD COLUMN IF NOT EXISTS supersedes_id UUID;
ALTER TABLE archive_items ADD COLUMN IF NOT EXISTS superseded_by UUID;
ALTER TABLE archive_items ADD COLUMN IF NOT EXISTS emb_model TEXT;
CREATE INDEX IF NOT EXISTS idx_archive_slug ON archive_items (slug, occurred_at DESC) WHERE slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_archive_occurred ON archive_items (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_scope ON archive_items (scope, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_emb256 ON archive_items USING hnsw (emb_256 vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_archive_tsv ON archive_items USING GIN (tsv);

CREATE TABLE IF NOT EXISTS memory_watermarks (
  job_name        TEXT PRIMARY KEY,
  last_event_time TIMESTAMPTZ NOT NULL,
  last_event_id   UUID,
  metadata        JSONB NOT NULL DEFAULT '{}',
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE memory_watermarks ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}';
`;

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw codedError("INVALID_TIMESTAMP", `Invalid timestamp: ${value}`);
  return parsed.toISOString();
}

function mapEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    actor: row.actor,
    scope: row.scope,
    content: row.content,
    metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata ?? {}),
    createdAt: toIso(row.created_at),
  };
}

function mapArchivePreview(row) {
  return {
    id: row.id,
    kind: row.kind,
    scope: row.scope,
    title: row.title,
    preview: row.preview,
    mediaPath: row.media_path ?? null,
    mimeType: row.mime_type ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    slug: row.slug ?? null,
    supersedesId: row.supersedes_id ?? null,
    supersededBy: row.superseded_by ?? null,
    embModel: row.emb_model ?? null,
    occurredAt: toIso(row.occurred_at),
    createdAt: toIso(row.created_at),
  };
}

function mapArchiveFull(row) {
  return {
    ...mapArchivePreview(row),
    body: row.body ?? null,
    eventIds: Array.isArray(row.event_ids) ? row.event_ids : [],
    sourceIds: Array.isArray(row.source_ids) ? row.source_ids : [],
  };
}

async function openBackend({ dataDir = null, databaseUrl = null } = {}) {
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    await pool.query(SCHEMA_SQL);
    return {
      engine: "postgres",
      query: (sql, params = []) => pool.query(sql, params),
      exec: (sql) => pool.query(sql),
      close: () => pool.end(),
    };
  }
  const options = { extensions: { vector } };
  if (dataDir && dataDir !== ":memory:") {
    const resolvedDir = resolve(dataDir);
    ensurePrivateDirectorySync(resolvedDir);
    options.dataDir = resolvedDir;
  }
  const db = await PGlite.create(options);
  await db.exec(SCHEMA_SQL);
  return {
    engine: "pglite",
    query: (sql, params = []) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
  };
}

export class DeepArchive {
  constructor({ backend, embeddings = null }) {
    this.backend = backend;
    this.engine = backend.engine;
    this.embeddings = embeddings;
  }

  static async open({ dataDir = null, databaseUrl = process.env.DATABASE_URL || null, embeddings = null } = {}) {
    const backend = await openBackend({ dataDir, databaseUrl });
    return new DeepArchive({ backend, embeddings });
  }

  async close() {
    await this.backend.close();
  }

  async appendEvent({ id = randomUUID(), conversationId, actor, scope = "user_global", content, metadata = {}, createdAt = null } = {}) {
    if (!conversationId || !actor || typeof content !== "string") {
      throw codedError("INVALID_ARCHIVE_EVENT", "appendEvent requires conversationId, actor, and string content");
    }
    const ts = createdAt ? toIso(createdAt) : new Date().toISOString();
    const { rows } = await this.backend.query(
      `INSERT INTO events (id, conversation_id, actor, scope, content, metadata, created_at)
       VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7::timestamptz)
       RETURNING id, conversation_id, actor, scope, content, metadata, created_at`,
      [id, String(conversationId), String(actor), String(scope), content, JSON.stringify(metadata ?? {}), ts]
    );
    return mapEvent(rows[0]);
  }

  async listEventsSince({ since = null, scope = null, conversationId = null, limit = 500 } = {}) {
    const clauses = [];
    const params = [];
    if (since) {
      params.push(toIso(since));
      clauses.push(`created_at > $${params.length}::timestamptz`);
    }
    if (scope) {
      params.push(String(scope));
      clauses.push(`scope = $${params.length}`);
    }
    if (conversationId) {
      params.push(String(conversationId));
      clauses.push(`conversation_id = $${params.length}`);
    }
    params.push(Math.max(1, Math.min(2000, Number(limit) || 500)));
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const { rows } = await this.backend.query(
      `SELECT id, conversation_id, actor, scope, content, metadata, created_at
       FROM events ${where}
       ORDER BY created_at ASC, id ASC
       LIMIT $${params.length}`,
      params
    );
    return rows.map(mapEvent);
  }

  async indexArchiveItem({
    id = randomUUID(),
    kind,
    scope = "user_global",
    title,
    preview,
    body = null,
    mediaPath = null,
    mimeType = null,
    eventIds = [],
    sourceIds = [],
    slug = null,
    supersedesId = null,
    tags = [],
    occurredAt = new Date().toISOString(),
    emb768 = null,
    emb256 = null,
    embModel = null,
  } = {}) {
    if (!ARCHIVE_KINDS.has(kind)) {
      throw codedError("INVALID_ARCHIVE_ITEM", `Unsupported archive kind: ${kind}`);
    }
    const cleanTitle = String(title ?? "").trim();
    const cleanPreview = String(preview ?? "").trim();
    if (!cleanTitle || !cleanPreview) {
      throw codedError("INVALID_ARCHIVE_ITEM", "indexArchiveItem requires title and preview");
    }

    let v768 = emb768 ? l2Normalize(emb768) : null;
    let v256 = emb256 ? l2Normalize(emb256) : (v768 ? truncateAndNormalize(v768, FAST_DIM) : null);
    let vectorModel = embModel ? String(embModel).trim() : null;

    if (!v768 && this.embeddings) {
      const canEmbed = this.embeddings.isAvailable
        ? await this.embeddings.isAvailable().catch(() => false)
        : Boolean(this.embeddings.isConfigured?.());
      if (canEmbed) {
        try {
          const computed = MEDIA_KINDS.has(kind) && mediaPath
            ? await this.embeddings.embedMedia({ mediaPath, mimeType })
            : await this.embeddings.embedDocument({ title: cleanTitle, text: body || cleanPreview });
          v768 = computed.emb768;
          v256 = computed.emb256;
          vectorModel = computed.embModel ?? vectorModel;
        } catch {
          // Graceful FTS-only fallback when an embedding backend is unreachable or does not support media.
        }
      }
    }

    if (v768 && v768.length !== FULL_DIM) {
      throw codedError("INVALID_VECTOR", `emb768 must have ${FULL_DIM} dimensions`);
    }
    if (v256 && v256.length !== FAST_DIM) {
      throw codedError("INVALID_VECTOR", `emb256 must have ${FAST_DIM} dimensions`);
    }

    const occurredIso = toIso(occurredAt);
    const cleanSlug = slug ? String(slug).trim().slice(0, 64) : null;
    const cleanSupersedesId = supersedesId && supersedesId !== id ? supersedesId : null;
    const { rows } = await this.backend.query(
      `INSERT INTO archive_items (
         id, kind, scope, title, preview, body, media_path, mime_type,
         event_ids, source_ids, slug, supersedes_id, tags, occurred_at, emb_model, emb_256, emb_768
       )
       VALUES (
         $1::uuid, $2, $3, $4, $5, $6, $7, $8,
         $9::uuid[], $10::text[], $11, $12::uuid, $13::text[], $14::timestamptz, $15, $16::vector, $17::vector
       )
       ON CONFLICT (id) DO UPDATE SET
         kind = EXCLUDED.kind,
         scope = EXCLUDED.scope,
         title = EXCLUDED.title,
         preview = EXCLUDED.preview,
         body = EXCLUDED.body,
         media_path = EXCLUDED.media_path,
         mime_type = EXCLUDED.mime_type,
         event_ids = EXCLUDED.event_ids,
         source_ids = EXCLUDED.source_ids,
         slug = COALESCE(EXCLUDED.slug, archive_items.slug),
         supersedes_id = COALESCE(EXCLUDED.supersedes_id, archive_items.supersedes_id),
         tags = EXCLUDED.tags,
         occurred_at = EXCLUDED.occurred_at,
         emb_model = CASE WHEN EXCLUDED.emb_768 IS NOT NULL THEN EXCLUDED.emb_model ELSE archive_items.emb_model END,
         emb_256 = COALESCE(EXCLUDED.emb_256, archive_items.emb_256),
         emb_768 = COALESCE(EXCLUDED.emb_768, archive_items.emb_768)
       RETURNING id, kind, scope, title, preview, body, media_path, mime_type, event_ids, source_ids, slug, supersedes_id, superseded_by, tags, emb_model, occurred_at, created_at`,
      [
        id,
        kind,
        String(scope),
        cleanTitle,
        cleanPreview,
        body ?? null,
        mediaPath ?? null,
        mimeType ?? null,
        eventIds ?? [],
        (sourceIds ?? []).map(String),
        cleanSlug,
        cleanSupersedesId,
        tags ?? [],
        occurredIso,
        v768 ? vectorModel : null,
        v256 ? toPgVector(v256) : null,
        v768 ? toPgVector(v768) : null,
      ]
    );
    if (cleanSupersedesId) {
      await this.backend.query(
        `UPDATE archive_items SET superseded_by = $2::uuid WHERE id = $1::uuid`,
        [cleanSupersedesId, id]
      );
    }
    return mapArchiveFull(rows[0]);
  }

  async findLatestBySlug(slug, { kind = null, excludeId = null } = {}) {
    const clean = String(slug ?? "").trim();
    if (!clean) return null;
    const clauses = ["slug = $1"];
    const params = [clean];
    if (kind) {
      params.push(String(kind));
      clauses.push(`kind = $${params.length}`);
    }
    if (excludeId) {
      params.push(String(excludeId));
      clauses.push(`id <> $${params.length}::uuid`);
    }
    const { rows } = await this.backend.query(
      `SELECT id, kind, scope, title, preview, body, media_path, mime_type, event_ids, source_ids, slug, supersedes_id, superseded_by, tags, emb_model, occurred_at, created_at
       FROM archive_items
       WHERE ${clauses.join(" AND ")}
       ORDER BY occurred_at DESC, created_at DESC
       LIMIT 1`,
      params
    );
    return rows.length ? mapArchiveFull(rows[0]) : null;
  }

  async getArchiveItems(ids, { includeEvents = false } = {}) {
    const cleanIds = [...new Set((ids ?? []).filter(Boolean))];
    if (!cleanIds.length) return [];
    const { rows } = await this.backend.query(
      `SELECT id, kind, scope, title, preview, body, media_path, mime_type, event_ids, source_ids, supersedes_id, superseded_by, tags, emb_model, occurred_at, created_at
       FROM archive_items
       WHERE id = ANY($1::uuid[])`,
      [cleanIds]
    );
    const byId = new Map(rows.map((r) => [r.id, mapArchiveFull(r)]));
    const ordered = cleanIds.map((id) => byId.get(id)).filter(Boolean);

    if (includeEvents) {
      const allEventIds = [...new Set(ordered.flatMap((item) => item.eventIds ?? []))];
      if (allEventIds.length) {
        const evRes = await this.backend.query(
          `SELECT id, conversation_id, actor, scope, content, metadata, created_at
           FROM events
           WHERE id = ANY($1::uuid[])
           ORDER BY created_at ASC`,
          [allEventIds]
        );
        const evMap = new Map(evRes.rows.map((r) => [r.id, mapEvent(r)]));
        for (const item of ordered) {
          item.events = (item.eventIds ?? []).map((eid) => evMap.get(eid)).filter(Boolean);
        }
      } else {
        for (const item of ordered) item.events = [];
      }
    }
    return ordered;
  }

  async listUnembeddedItems({ limit = 100, model = null } = {}) {
    const maxRows = Math.max(1, Math.min(500, Number(limit) || 100));
    const params = [];
    const where = model
      ? (params.push(String(model)), "WHERE emb_768 IS NULL OR emb_model IS DISTINCT FROM $1")
      : "WHERE emb_768 IS NULL";
    params.push(maxRows);
    const { rows } = await this.backend.query(
      `SELECT id, kind, scope, title, preview, body, media_path, mime_type, event_ids, source_ids, supersedes_id, superseded_by, tags, emb_model, occurred_at, created_at
       FROM archive_items
       ${where}
       ORDER BY occurred_at DESC, created_at DESC
       LIMIT $${params.length}`,
      params
    );
    return rows.map(mapArchiveFull);
  }

  async updateItemEmbeddings(id, { emb256 = null, emb768 = null, embModel = null } = {}) {
    if (!id || typeof id !== "string") {
      throw codedError("INVALID_ARCHIVE_ITEM", "updateItemEmbeddings requires an item id");
    }
    const v768 = emb768 ? l2Normalize(emb768) : null;
    const v256 = emb256 ? l2Normalize(emb256) : (v768 ? truncateAndNormalize(v768, FAST_DIM) : null);
    if (!v768 && !v256) {
      throw codedError("INVALID_VECTOR", "updateItemEmbeddings requires emb768 or emb256");
    }
    if (v768 && v768.length !== FULL_DIM) {
      throw codedError("INVALID_VECTOR", `emb768 must have ${FULL_DIM} dimensions`);
    }
    if (v256 && v256.length !== FAST_DIM) {
      throw codedError("INVALID_VECTOR", `emb256 must have ${FAST_DIM} dimensions`);
    }
    const { rows } = await this.backend.query(
      `UPDATE archive_items
       SET emb_256 = COALESCE($2::vector, emb_256),
           emb_768 = COALESCE($3::vector, emb_768),
           emb_model = COALESCE($4, emb_model)
       WHERE id = $1::uuid
       RETURNING id, kind, scope, title, preview, body, media_path, mime_type, event_ids, source_ids, supersedes_id, superseded_by, tags, emb_model, occurred_at, created_at`,
      [id, v256 ? toPgVector(v256) : null, v768 ? toPgVector(v768) : null, embModel ? String(embModel) : null]
    );
    return rows.length ? mapArchiveFull(rows[0]) : null;
  }

  async searchChronological({
    from = null,
    to = null,
    scope = null,
    kind = null,
    query = null,
    conversationId = null,
    includeEvents = false,
    limit = 25,
  } = {}) {
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 25));
    const clauses = [];
    const params = [];
    if (from) {
      params.push(toIso(from));
      clauses.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(toIso(to));
      clauses.push(`occurred_at <= $${params.length}::timestamptz`);
    }
    if (scope) {
      params.push(String(scope));
      clauses.push(`scope = $${params.length}`);
    }
    if (kind) {
      params.push(String(kind));
      clauses.push(`kind = $${params.length}`);
    }

    const q = String(query ?? "").trim();
    let rankExpr = "0::real";
    if (q) {
      params.push(q);
      const qIdx = params.length;
      clauses.push(`tsv @@ plainto_tsquery('english', $${qIdx})`);
      rankExpr = `ts_rank_cd(tsv, plainto_tsquery('english', $${qIdx}))`;
    }

    params.push(maxRows);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const { rows } = await this.backend.query(
      `SELECT id, kind, scope, title, preview, body, media_path, mime_type, event_ids, source_ids, supersedes_id, superseded_by, tags, emb_model, occurred_at, created_at,
              ${rankExpr} AS bm25_score
       FROM archive_items
       ${where}
       ORDER BY occurred_at DESC, bm25_score DESC
       LIMIT $${params.length}`,
      params
    );
    const items = rows.map((r) => ({ ...mapArchiveFull(r), bm25Score: Number(r.bm25_score ?? 0) }));

    let events = [];
    if (includeEvents || conversationId) {
      const evClauses = [];
      const evParams = [];
      if (from) {
        evParams.push(toIso(from));
        evClauses.push(`created_at >= $${evParams.length}::timestamptz`);
      }
      if (to) {
        evParams.push(toIso(to));
        evClauses.push(`created_at <= $${evParams.length}::timestamptz`);
      }
      if (scope) {
        evParams.push(String(scope));
        evClauses.push(`scope = $${evParams.length}`);
      }
      if (conversationId) {
        evParams.push(String(conversationId));
        evClauses.push(`conversation_id = $${evParams.length}`);
      }
      if (q) {
        evParams.push(q);
        evClauses.push(`tsv @@ plainto_tsquery('english', $${evParams.length})`);
      }
      evParams.push(maxRows * 2);
      const evWhere = evClauses.length ? `WHERE ${evClauses.join(" AND ")}` : "";
      const evRes = await this.backend.query(
        `SELECT id, conversation_id, actor, scope, content, metadata, created_at
         FROM events ${evWhere}
         ORDER BY created_at DESC
         LIMIT $${evParams.length}`,
        evParams
      );
      events = evRes.rows.map(mapEvent);
    }

    return { items, events };
  }

  async _vectorSearchOne({ emb256, emb768, embModel = null, scope, kind, from, to, excludeIds, candidateLimit, perProbeLimit, minVectorScore = 0.05 }) {
    const clauses = ["emb_256 IS NOT NULL", "emb_768 IS NOT NULL"];
    const params = [toPgVector(emb256), toPgVector(emb768)];
    if (embModel) {
      params.push(String(embModel));
      clauses.push(`emb_model = $${params.length}`);
    }
    if (scope) {
      params.push(String(scope));
      clauses.push(`scope = $${params.length}`);
    }
    if (kind) {
      params.push(String(kind));
      clauses.push(`kind = $${params.length}`);
    }
    if (from) {
      params.push(toIso(from));
      clauses.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(toIso(to));
      clauses.push(`occurred_at <= $${params.length}::timestamptz`);
    }
    if (excludeIds?.length) {
      params.push(excludeIds);
      clauses.push(`NOT (id = ANY($${params.length}::uuid[]))`);
    }
    params.push(candidateLimit);
    const candIdx = params.length;
    params.push(minVectorScore);
    const minScoreIdx = params.length;
    params.push(perProbeLimit);
    const outIdx = params.length;

    const { rows } = await this.backend.query(
      `WITH stage1 AS (
         SELECT id, kind, scope, title, preview, media_path, mime_type, tags, supersedes_id, superseded_by, emb_model, occurred_at, created_at, emb_768,
                (1 - (emb_256 <=> $1::vector)) AS score_256
         FROM archive_items
         WHERE ${clauses.join(" AND ")}
         ORDER BY emb_256 <=> $1::vector
         LIMIT $${candIdx}
       )
       SELECT id, kind, scope, title, preview, media_path, mime_type, tags, supersedes_id, superseded_by, emb_model, occurred_at, created_at,
              score_256,
              (1 - (emb_768 <=> $2::vector)) AS score_768
       FROM stage1
       WHERE (1 - (emb_768 <=> $2::vector)) > $${minScoreIdx}
       ORDER BY emb_768 <=> $2::vector
       LIMIT $${outIdx}`,
      params
    );
    return rows.map((r) => ({
      ...mapArchivePreview(r),
      score256: Number(r.score_256 ?? 0),
      score768: Number(r.score_768 ?? 0),
    }));
  }

  async _bm25SearchOne({ text, scope, kind, from, to, excludeIds, limit }) {
    const clean = String(text ?? "").trim();
    if (!clean) return [];
    const clauses = [];
    const params = [clean];
    clauses.push(`tsv @@ plainto_tsquery('english', $1)`);
    if (scope) {
      params.push(String(scope));
      clauses.push(`scope = $${params.length}`);
    }
    if (kind) {
      params.push(String(kind));
      clauses.push(`kind = $${params.length}`);
    }
    if (from) {
      params.push(toIso(from));
      clauses.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(toIso(to));
      clauses.push(`occurred_at <= $${params.length}::timestamptz`);
    }
    if (excludeIds?.length) {
      params.push(excludeIds);
      clauses.push(`NOT (id = ANY($${params.length}::uuid[]))`);
    }
    params.push(limit);

    const { rows } = await this.backend.query(
      `SELECT id, kind, scope, title, preview, media_path, mime_type, tags, supersedes_id, superseded_by, emb_model, occurred_at, created_at,
              ts_rank_cd(tsv, plainto_tsquery('english', $1)) AS bm25_score
       FROM archive_items
       WHERE ${clauses.join(" AND ")}
       ORDER BY bm25_score DESC, occurred_at DESC
       LIMIT $${params.length}`,
      params
    );
    return rows.map((r) => ({
      ...mapArchivePreview(r),
      bm25Score: Number(r.bm25_score ?? 0),
    }));
  }

  /**
   * Two-stage Matryoshka vector search (256d HNSW -> 768d exact cosine rescore)
   * fused with BM25 tsvector full-text search. Returns compact previews only.
   */
  async searchSemantic({
    probes = [],
    keywords = [],
    scope = null,
    kind = null,
    from = null,
    to = null,
    excludeIds = [],
    candidateLimit = 60,
    minVectorScore = 0.05,
    limit = 35,
  } = {}) {
    const normalizedProbes = (Array.isArray(probes) ? probes : [probes])
      .filter(Boolean)
      .map((p) => (typeof p === "string" ? { query: p, task: "search" } : p));
    const lexicalTerms = [
      ...normalizedProbes.map((p) => p.query).filter(Boolean),
      ...(Array.isArray(keywords) ? keywords : []).filter(Boolean),
    ];

    const perProbeLimit = Math.max(limit, 30);
    const merged = new Map();
    const RRF_K = 40;

    const addCandidate = (row, { rank, vectorScore768 = null, vectorScore256 = null, bm25Score = null, source }) => {
      const existing = merged.get(row.id) ?? {
        ...row,
        score: 0,
        score256: null,
        score768: null,
        bm25Score: 0,
        matchedBy: [],
      };
      existing.score += 1 / (RRF_K + rank + 1);
      if (vectorScore768 !== null) {
        existing.score768 = existing.score768 === null ? vectorScore768 : Math.max(existing.score768, vectorScore768);
        existing.score += Math.max(0, vectorScore768) * 0.5;
      }
      if (vectorScore256 !== null) {
        existing.score256 = existing.score256 === null ? vectorScore256 : Math.max(existing.score256, vectorScore256);
      }
      if (bm25Score !== null) {
        existing.bm25Score = Math.max(existing.bm25Score, bm25Score);
        existing.score += Math.min(1, bm25Score) * 0.35;
      }
      if (!existing.matchedBy.includes(source)) existing.matchedBy.push(source);
      merged.set(row.id, existing);
    };

    const vectorTasks = normalizedProbes.map(async (probe) => {
      let emb768 = probe.emb768 ? l2Normalize(probe.emb768) : null;
      let emb256 = probe.emb256 ? l2Normalize(probe.emb256) : (emb768 ? truncateAndNormalize(emb768, FAST_DIM) : null);
      let embModel = probe.embModel ? String(probe.embModel).trim() : null;
      if (!emb768 && probe.query && this.embeddings) {
        const canEmbed = this.embeddings.isAvailable
          ? await this.embeddings.isAvailable().catch(() => false)
          : Boolean(this.embeddings.isConfigured?.());
        if (canEmbed) {
          try {
            const res = await this.embeddings.embedQuery(probe.query, { task: probe.task || "search" });
            emb768 = res.emb768;
            emb256 = res.emb256;
            embModel = res.embModel ?? embModel;
          } catch {
            // Graceful FTS-only fallback when embedding call fails.
          }
        }
      }
      if (!emb768 || !emb256) return [];
      return this._vectorSearchOne({ emb256, emb768, embModel, scope, kind, from, to, excludeIds, candidateLimit, perProbeLimit, minVectorScore });
    });

    const bm25Tasks = [...new Set(lexicalTerms)].map((text) =>
      this._bm25SearchOne({ text, scope, kind, from, to, excludeIds, limit: perProbeLimit })
    );

    const [vectorResults, bm25Results] = await Promise.all([
      Promise.all(vectorTasks),
      Promise.all(bm25Tasks),
    ]);

    for (const list of vectorResults) {
      list.forEach((row, rank) => addCandidate(row, { rank, vectorScore768: row.score768, vectorScore256: row.score256, source: "vector" }));
    }
    for (const list of bm25Results) {
      list.forEach((row, rank) => addCandidate(row, { rank, bm25Score: row.bm25Score, source: "bm25" }));
    }

    return [...merged.values()]
      .sort((a, b) => b.score - a.score || (b.score768 ?? -1) - (a.score768 ?? -1))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 35)));
  }

  async getWatermark(jobName) {
    const { rows } = await this.backend.query(
      `SELECT job_name, last_event_time, last_event_id, metadata, updated_at
       FROM memory_watermarks
       WHERE job_name = $1`,
      [String(jobName)]
    );
    if (!rows.length) return null;
    const row = rows[0];
    return {
      jobName: row.job_name,
      lastEventTime: toIso(row.last_event_time),
      lastEventId: row.last_event_id ?? null,
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata ?? {}),
      updatedAt: toIso(row.updated_at),
    };
  }

  async setWatermark(jobName, { lastEventTime, lastEventId = null, metadata = {} } = {}) {
    const ts = toIso(lastEventTime);
    const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
    const { rows } = await this.backend.query(
      `INSERT INTO memory_watermarks (job_name, last_event_time, last_event_id, metadata, updated_at)
       VALUES ($1, $2::timestamptz, $3::uuid, $4::jsonb, NOW())
       ON CONFLICT (job_name) DO UPDATE SET
         last_event_time = EXCLUDED.last_event_time,
         last_event_id = EXCLUDED.last_event_id,
         metadata = EXCLUDED.metadata,
         updated_at = NOW()
       RETURNING job_name, last_event_time, last_event_id, metadata, updated_at`,
      [String(jobName), ts, lastEventId ?? null, JSON.stringify(meta)]
    );
    const row = rows[0];
    return {
      jobName: row.job_name,
      lastEventTime: toIso(row.last_event_time),
      lastEventId: row.last_event_id ?? null,
      metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata ?? {}),
      updatedAt: toIso(row.updated_at),
    };
  }

  async erase({ ids = [], eventIds = [], query = null, scope = null } = {}) {
    const deletedArchiveIds = [];
    const mediaPaths = [];
    const deletedEventIds = [];

    if (ids?.length) {
      const res = await this.backend.query(
        `DELETE FROM archive_items WHERE id = ANY($1::uuid[]) RETURNING id, media_path`,
        [ids]
      );
      for (const row of res.rows) {
        deletedArchiveIds.push(row.id);
        if (row.media_path) mediaPaths.push(row.media_path);
      }
    }

    if (eventIds?.length) {
      const res = await this.backend.query(
        `DELETE FROM events WHERE id = ANY($1::uuid[]) RETURNING id`,
        [eventIds]
      );
      for (const row of res.rows) deletedEventIds.push(row.id);
    }

    const q = String(query ?? "").trim();
    if (q) {
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
      const archiveParams = [q, like];
      const scopeFilter = scope ? (archiveParams.push(String(scope)), `AND scope = $${archiveParams.length}`) : "";
      const aRes = await this.backend.query(
        `DELETE FROM archive_items
         WHERE (tsv @@ plainto_tsquery('english', $1)
                OR title ILIKE $2 ESCAPE '\\'
                OR preview ILIKE $2 ESCAPE '\\'
                OR coalesce(body, '') ILIKE $2 ESCAPE '\\')
           ${scopeFilter}
         RETURNING id, media_path`,
        archiveParams
      );
      for (const row of aRes.rows) {
        deletedArchiveIds.push(row.id);
        if (row.media_path) mediaPaths.push(row.media_path);
      }

      const evParams = [q, like];
      const evScopeFilter = scope ? (evParams.push(String(scope)), `AND scope = $${evParams.length}`) : "";
      const eRes = await this.backend.query(
        `DELETE FROM events
         WHERE (tsv @@ plainto_tsquery('english', $1) OR content ILIKE $2 ESCAPE '\\')
           ${evScopeFilter}
         RETURNING id`,
        evParams
      );
      for (const row of eRes.rows) deletedEventIds.push(row.id);
    }

    const result = {
      deletedArchiveIds: [...new Set(deletedArchiveIds)],
      deletedEventIds: [...new Set(deletedEventIds)],
      mediaPaths: [...new Set(mediaPaths)],
    };
    if (result.deletedArchiveIds.length || result.deletedEventIds.length) {
      try {
        await this.backend.exec("VACUUM FULL archive_items; VACUUM FULL events; CHECKPOINT;");
      } catch {}
    }
    return result;
  }
}
