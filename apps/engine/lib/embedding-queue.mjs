import { codedError } from "./store.mjs";

const MEDIA_KINDS = new Set(["image", "audio", "video"]);
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([30_000, 120_000, 600_000]);
export const DEFAULT_MAX_ATTEMPTS = 5;

const EMBEDDING_QUEUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS embedding_queue (
  item_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT,
  media_path TEXT,
  mime_type TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_embedding_queue_due
  ON embedding_queue (status, next_retry_at, created_at);
`;

function mapQueueRow(row) {
  if (!row) return null;
  return {
    itemId: row.item_id,
    kind: row.kind,
    title: row.title,
    text: row.text ?? null,
    mediaPath: row.media_path ?? null,
    mimeType: row.mime_type ?? null,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error ?? null,
    nextRetryAt: row.next_retry_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class EmbeddingQueue {
  constructor({
    store,
    deepArchive = null,
    getDeepArchive = null,
    embeddings = null,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    batchSize = 16,
    intervalMs = 15_000,
    clock = () => Date.now(),
    log = () => {},
  } = {}) {
    const db = store?.db ?? store;
    if (!db || typeof db.exec !== "function" || typeof db.prepare !== "function") {
      throw codedError("INVALID_STORE", "EmbeddingQueue requires a SQLite store instance");
    }
    this.store = store;
    this.db = db;
    this.deepArchive = deepArchive;
    this.getDeepArchive = getDeepArchive;
    this.embeddings = embeddings;
    this.maxAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS);
    this.retryDelaysMs = Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
      ? retryDelaysMs.map((n) => Math.max(1, Number(n)))
      : [...DEFAULT_RETRY_DELAYS_MS];
    this.batchSize = Math.max(1, Number(batchSize) || 16);
    this.intervalMs = Math.max(25, Number(intervalMs) || 15_000);
    this.clock = clock;
    this.log = log;

    this._timer = null;
    this._stopped = false;
    this._activePromise = null;
    this._pendingKick = false;
    this._pendingSync = false;

    this.db.exec(EMBEDDING_QUEUE_SCHEMA);
  }

  _nowIso() {
    return new Date(this.clock()).toISOString();
  }

  async _resolveArchive(override = null) {
    if (override) return override;
    if (this.deepArchive) return this.deepArchive;
    if (typeof this.getDeepArchive === "function") {
      return await this.getDeepArchive();
    }
    return null;
  }

  enqueue({ itemId, kind, title, text = null, mediaPath = null, mimeType = null } = {}) {
    const id = String(itemId ?? "").trim();
    const cleanKind = String(kind ?? "").trim();
    const cleanTitle = String(title ?? "").trim();
    if (!id || !cleanKind || !cleanTitle) {
      throw codedError("INVALID_QUEUE_ITEM", "enqueue requires itemId, kind, and title");
    }
    const nowIso = this._nowIso();
    this.db.prepare(`
      INSERT INTO embedding_queue (
        item_id, kind, title, text, media_path, mime_type,
        status, attempts, last_error, next_retry_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        kind = excluded.kind,
        title = excluded.title,
        text = excluded.text,
        media_path = excluded.media_path,
        mime_type = excluded.mime_type,
        status = 'pending',
        attempts = CASE WHEN embedding_queue.status = 'failed' THEN 0 ELSE embedding_queue.attempts END,
        last_error = NULL,
        next_retry_at = NULL,
        updated_at = excluded.updated_at
    `).run(
      id,
      cleanKind,
      cleanTitle,
      text === null || text === undefined ? null : String(text),
      mediaPath === null || mediaPath === undefined ? null : String(mediaPath),
      mimeType === null || mimeType === undefined ? null : String(mimeType),
      nowIso,
      nowIso
    );
    return this.get(id);
  }

  get(itemId) {
    const row = this.db.prepare("SELECT * FROM embedding_queue WHERE item_id = ?").get(String(itemId));
    return mapQueueRow(row);
  }

  list({ status = null, limit = 100 } = {}) {
    const maxRows = Math.max(1, Math.min(1000, Number(limit) || 100));
    const rows = status
      ? this.db.prepare("SELECT * FROM embedding_queue WHERE status = ? ORDER BY created_at ASC, item_id ASC LIMIT ?").all(String(status), maxRows)
      : this.db.prepare("SELECT * FROM embedding_queue ORDER BY created_at ASC, item_id ASC LIMIT ?").all(maxRows);
    return rows.map(mapQueueRow);
  }

  remove(itemId) {
    const info = this.db.prepare("DELETE FROM embedding_queue WHERE item_id = ?").run(String(itemId));
    return Number(info?.changes ?? 0) > 0;
  }

  eraseMatching({ queries = [], itemIds = [] } = {}) {
    let removed = 0;
    for (const id of itemIds ?? []) {
      if (this.remove(id)) removed += 1;
    }
    const needles = (queries ?? []).map((q) => String(q ?? "").trim().toLowerCase()).filter(Boolean);
    if (needles.length) {
      const rows = this.db.prepare("SELECT item_id, title, text FROM embedding_queue").all();
      for (const row of rows) {
        const hay = `${row.title ?? ""} ${row.text ?? ""}`.toLowerCase();
        if (needles.some((needle) => hay.includes(needle))) {
          if (this.remove(row.item_id)) removed += 1;
        }
      }
    }
    return { removed };
  }

  async syncMissingFromArchive(deepArchive = null, { limit = 500 } = {}) {
    const archive = await this._resolveArchive(deepArchive);
    if (!archive || typeof archive.listUnembeddedItems !== "function") {
      return { scanned: 0, enqueued: 0 };
    }

    const activeModel = typeof this.embeddings?.modelTag === "function"
      ? await this.embeddings.modelTag().catch(() => null)
      : null;
    const missing = await archive.listUnembeddedItems({ limit, model: activeModel });
    if (!Array.isArray(missing) || missing.length === 0) {
      return { scanned: 0, enqueued: 0 };
    }

    const nowIso = this._nowIso();
    const insertStmt = this.db.prepare(`
      INSERT INTO embedding_queue (
        item_id, kind, title, text, media_path, mime_type,
        status, attempts, last_error, next_retry_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)
      ON CONFLICT(item_id) DO NOTHING
    `);
    const requeueDoneStmt = this.db.prepare(`
      UPDATE embedding_queue
      SET kind = ?, title = ?, text = ?, media_path = ?, mime_type = ?,
          status = 'pending', attempts = 0, last_error = NULL, next_retry_at = NULL, updated_at = ?
      WHERE item_id = ? AND status = 'done'
    `);

    let enqueued = 0;
    for (const item of missing) {
      const itemId = String(item?.id ?? item?.itemId ?? item?.item_id ?? "").trim();
      const kind = String(item?.kind ?? "").trim();
      const title = String(item?.title ?? "").trim();
      if (!itemId || !kind || !title) continue;
      const text = item.body ?? item.text ?? item.preview ?? null;
      const mediaPath = item.mediaPath ?? item.media_path ?? null;
      const mimeType = item.mimeType ?? item.mime_type ?? null;

      const inserted = insertStmt.run(
        itemId,
        kind,
        title,
        text === null || text === undefined ? null : String(text),
        mediaPath === null || mediaPath === undefined ? null : String(mediaPath),
        mimeType === null || mimeType === undefined ? null : String(mimeType),
        nowIso,
        nowIso
      );
      if (Number(inserted?.changes ?? 0) > 0) {
        enqueued += 1;
      } else {
        const requeued = requeueDoneStmt.run(
          kind,
          title,
          text === null || text === undefined ? null : String(text),
          mediaPath === null || mediaPath === undefined ? null : String(mediaPath),
          mimeType === null || mimeType === undefined ? null : String(mimeType),
          nowIso,
          itemId
        );
        if (Number(requeued?.changes ?? 0) > 0) enqueued += 1;
      }
    }

    return { scanned: missing.length, enqueued };
  }

  async _persistVectors(archive, row, { emb256, emb768, embModel = null }) {
    if (!archive) {
      throw codedError("ARCHIVE_UNAVAILABLE", "No DeepArchive instance available to store computed embeddings");
    }
    if (typeof archive.updateItemEmbeddings === "function") {
      await archive.updateItemEmbeddings(row.item_id, { emb256, emb768, embModel });
      return;
    }
    if (typeof archive.indexArchiveItem === "function") {
      const existing = typeof archive.getArchiveItems === "function"
        ? (await archive.getArchiveItems([row.item_id]))[0] ?? null
        : null;
      if (existing) {
        await archive.indexArchiveItem({
          ...existing,
          emb256,
          emb768,
          embModel,
        });
      } else {
        const preview = String(row.text || row.title).trim().slice(0, 240) || row.title;
        await archive.indexArchiveItem({
          id: row.item_id,
          kind: row.kind,
          title: row.title,
          preview,
          body: row.text,
          mediaPath: row.media_path,
          mimeType: row.mime_type,
          emb256,
          emb768,
          embModel,
        });
      }
      return;
    }
    throw codedError("ARCHIVE_UNAVAILABLE", "DeepArchive does not implement updateItemEmbeddings or indexArchiveItem");
  }

  _nextDelayMs(attempts) {
    const idx = Math.min(Math.max(0, attempts - 1), this.retryDelaysMs.length - 1);
    return this.retryDelaysMs[idx];
  }

  async processBatch({ limit = this.batchSize, deepArchive = null, embeddings = null } = {}) {
    const client = embeddings || this.embeddings;
    const maxItems = Math.max(1, Math.min(500, Number(limit) || this.batchSize));
    const nowIso = this._nowIso();

    const rows = this.db.prepare(`
      SELECT * FROM embedding_queue
      WHERE status = 'pending'
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY created_at ASC, item_id ASC
      LIMIT ?
    `).all(nowIso, maxItems);

    if (rows.length === 0) {
      return { processed: 0, succeeded: 0, retried: 0, failed: 0, deferred: 0, backendAvailable: true };
    }

    const backendAvailable = client
      ? (typeof client.isAvailable === "function"
          ? await client.isAvailable().catch(() => false)
          : Boolean(client.isConfigured?.()))
      : false;

    if (!backendAvailable) {
      return {
        processed: 0,
        succeeded: 0,
        retried: 0,
        failed: 0,
        deferred: rows.length,
        backendAvailable: false,
      };
    }

    const archive = await this._resolveArchive(deepArchive);
    const markDoneStmt = this.db.prepare(`
      UPDATE embedding_queue
      SET status = 'done', last_error = NULL, next_retry_at = NULL, updated_at = ?
      WHERE item_id = ?
    `);
    const markRetryStmt = this.db.prepare(`
      UPDATE embedding_queue
      SET status = ?, attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ?
      WHERE item_id = ?
    `);

    let succeeded = 0;
    let retried = 0;
    let failed = 0;

    for (const row of rows) {
      try {
        const computed = MEDIA_KINDS.has(row.kind) && row.media_path
          ? await client.embedMedia({ mediaPath: row.media_path, mimeType: row.mime_type })
          : await client.embedDocument({ title: row.title, text: row.text || row.title });

        await this._persistVectors(archive, row, {
          emb256: computed.emb256,
          emb768: computed.emb768,
          embModel: computed.embModel ?? null,
        });

        markDoneStmt.run(this._nowIso(), row.item_id);
        succeeded += 1;
      } catch (error) {
        const attempts = Number(row.attempts ?? 0) + 1;
        const message = String(error?.message ?? error).slice(0, 500);
        const nowMs = this.clock();
        const updatedIso = new Date(nowMs).toISOString();

        if (attempts >= this.maxAttempts) {
          markRetryStmt.run("failed", attempts, message, null, updatedIso, row.item_id);
          failed += 1;
        } else {
          const delayMs = this._nextDelayMs(attempts);
          const nextRetryIso = new Date(nowMs + delayMs).toISOString();
          markRetryStmt.run("pending", attempts, message, nextRetryIso, updatedIso, row.item_id);
          retried += 1;
        }
        this.log?.(`EmbeddingQueue item ${row.item_id} failed (attempt ${attempts}/${this.maxAttempts}): ${message}`);
      }
    }

    return {
      processed: rows.length,
      succeeded,
      retried,
      failed,
      deferred: 0,
      backendAvailable: true,
    };
  }

  start({ intervalMs = this.intervalMs, syncOnStart = true } = {}) {
    this._stopped = false;
    if (this._timer) clearInterval(this._timer);
    const period = Math.max(25, Number(intervalMs) || this.intervalMs);
    this._timer = setInterval(() => {
      if (!this._stopped) this.kick();
    }, period);
    this._timer.unref?.();
    if (syncOnStart) {
      this.kick({ sync: true });
    }
    return this;
  }

  kick({ sync = false } = {}) {
    if (this._stopped) return Promise.resolve(null);
    if (sync) this._pendingSync = true;
    if (this._activePromise) {
      this._pendingKick = true;
      return this._activePromise;
    }

    this._activePromise = (async () => {
      let lastResult = null;
      try {
        do {
          this._pendingKick = false;
          const shouldSync = this._pendingSync;
          this._pendingSync = false;
          if (shouldSync) {
            await this.syncMissingFromArchive().catch((err) => {
              this.log?.(`EmbeddingQueue archive sync failed: ${err?.message ?? err}`);
            });
          }
          lastResult = await this.processBatch().catch((err) => {
            this.log?.(`EmbeddingQueue processBatch failed: ${err?.message ?? err}`);
            return null;
          });
        } while (!this._stopped && (this._pendingKick || this._pendingSync));
      } finally {
        this._activePromise = null;
      }
      return lastResult;
    })();

    return this._activePromise;
  }

  async whenIdle() {
    while (this._activePromise) {
      await this._activePromise;
    }
  }

  stop() {
    this._stopped = true;
    this._pendingKick = false;
    this._pendingSync = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  stats() {
    const nowIso = this._nowIso();
    const counts = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?) THEN 1 ELSE 0 END) AS due,
        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        MIN(CASE WHEN status = 'pending' THEN created_at ELSE NULL END) AS oldest_pending_at,
        MAX(updated_at) AS last_updated_at
      FROM embedding_queue
    `).get(nowIso);

    return {
      total: Number(counts?.total ?? 0),
      pending: Number(counts?.pending ?? 0),
      due: Number(counts?.due ?? 0),
      done: Number(counts?.done ?? 0),
      failed: Number(counts?.failed ?? 0),
      running: Boolean(this._activePromise),
      oldestPendingAt: counts?.oldest_pending_at ?? null,
      lastUpdatedAt: counts?.last_updated_at ?? null,
    };
  }
}
