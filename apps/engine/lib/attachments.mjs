import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { ensurePrivateDirectorySync, ensurePrivateFileSync } from "./file-permissions.mjs";
import { codedError } from "./store.mjs";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MB
const SAFE_CONV_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_EXT_RE = /^\.[A-Za-z0-9]{1,12}$/;

const TEXT_MIME_PREFIXES = ["text/"];
const TEXT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/csv",
]);

export function classifyMimeType(mimeType = "") {
  const clean = String(mimeType).split(";")[0].trim().toLowerCase();
  if (clean.startsWith("image/")) return "image";
  if (clean.startsWith("audio/")) return "audio";
  if (clean.startsWith("video/")) return "video";
  return "file";
}

function isTextMime(mimeType = "") {
  const clean = String(mimeType).split(";")[0].trim().toLowerCase();
  return TEXT_MIME_PREFIXES.some((prefix) => clean.startsWith(prefix)) || TEXT_MIMES.has(clean);
}

function sanitizeFilename(raw) {
  const base = String(raw ?? "upload.bin").replace(/[/\\]/g, "_").replace(/[\0\r\n]/g, "").trim();
  return (base || "upload.bin").slice(0, 180);
}

function mapAttachment(row) {
  if (!row) return null;
  return {
    attachmentId: row.attachment_id,
    conversationId: row.conversation_id,
    ...(row.message_id ? { messageId: row.message_id } : {}),
    filename: row.filename,
    mimeType: row.mime_type,
    bytes: row.bytes,
    sha256: row.sha256,
    mediaPath: row.media_path,
    kind: row.kind,
    ...(row.archive_item_id ? { archiveItemId: row.archive_item_id } : {}),
    createdAt: row.created_at,
  };
}

export class AttachmentStore {
  constructor({
    store,
    mediaRoot,
    ensureArchive = null,
    maxBytes = MAX_ATTACHMENT_BYTES,
    clock = () => Date.now(),
  }) {
    if (!mediaRoot) throw codedError("INVALID_MEDIA_ROOT", "AttachmentStore requires mediaRoot");
    this.store = store;
    this.db = store.db;
    this.mediaRoot = resolve(mediaRoot);
    ensurePrivateDirectorySync(this.mediaRoot);
    this.canonicalRoot = realpathSync(this.mediaRoot);
    this.ensureArchive = ensureArchive;
    this.maxBytes = maxBytes;
    this.clock = clock;
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  _safeMediaPath(candidate) {
    const resolved = resolve(candidate);
    const prefix = this.canonicalRoot.endsWith(sep) ? this.canonicalRoot : `${this.canonicalRoot}${sep}`;
    if (!resolved.startsWith(prefix)) {
      throw codedError("PATH_ESCAPE", "Attachment path escapes media root", { statusCode: 400 });
    }
    if (existsSync(resolved)) {
      const stat = lstatSync(resolved);
      if (stat.isSymbolicLink() || !realpathSync(resolved).startsWith(prefix)) {
        throw codedError("PATH_ESCAPE", "Symlink rejected in media root", { statusCode: 400 });
      }
    }
    return resolved;
  }

  async save({
    conversationId = "default",
    messageId = null,
    filename = "upload.bin",
    mimeType = "application/octet-stream",
    buffer = null,
    dataBase64 = null,
    text = null,
    awaitArchive = false,
  } = {}) {
    const cleanConv = String(conversationId || "default").trim();
    if (!SAFE_CONV_RE.test(cleanConv)) {
      throw codedError("INVALID_ATTACHMENT", "conversationId contains unsafe characters", { statusCode: 400 });
    }
    let bytesBuf = null;
    if (Buffer.isBuffer(buffer)) {
      bytesBuf = buffer;
    } else if (typeof dataBase64 === "string" && dataBase64.length > 0) {
      const stripped = dataBase64.includes(",") && dataBase64.startsWith("data:")
        ? dataBase64.slice(dataBase64.indexOf(",") + 1)
        : dataBase64;
      bytesBuf = Buffer.from(stripped, "base64");
    } else {
      throw codedError("INVALID_ATTACHMENT", "Attachment requires binary body or dataBase64", { statusCode: 400 });
    }

    if (bytesBuf.length === 0) {
      throw codedError("INVALID_ATTACHMENT", "Attachment payload is empty", { statusCode: 400 });
    }
    if (bytesBuf.length > this.maxBytes) {
      throw codedError("ATTACHMENT_TOO_LARGE", `Attachment exceeds limit of ${this.maxBytes} bytes`, { statusCode: 413 });
    }

    const cleanName = sanitizeFilename(filename);
    const cleanMime = String(mimeType || "application/octet-stream").split(";")[0].trim().toLowerCase().slice(0, 120) || "application/octet-stream";
    const kind = classifyMimeType(cleanMime);
    const attachmentId = randomUUID();
    const rawExt = extname(cleanName);
    const ext = SAFE_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : "";
    const mediaPath = this._safeMediaPath(join(this.canonicalRoot, `${attachmentId}${ext}`));
    const sha256 = createHash("sha256").update(bytesBuf).digest("hex");
    const createdAt = this.nowIso();

    writeFileSync(mediaPath, bytesBuf, { mode: 0o600 });
    ensurePrivateFileSync(mediaPath);

    const record = this.store.tx(() => {
      this.db.prepare(`
        INSERT INTO attachments (
          attachment_id, conversation_id, message_id, filename, mime_type, bytes, sha256, media_path, kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(attachmentId, cleanConv, messageId ?? null, cleanName, cleanMime, bytesBuf.length, sha256, mediaPath, kind, createdAt);
      this.store.event({
        type: "attachment",
        conversationId: cleanConv,
        messageId: messageId ?? null,
        data: { attachmentId, filename: cleanName, mimeType: cleanMime, kind, bytes: bytesBuf.length },
      });
      return mapAttachment(this.db.prepare("SELECT * FROM attachments WHERE attachment_id = ?").get(attachmentId));
    });

    const indexPromise = this._indexInArchive(record, bytesBuf, text).catch(() => null);
    if (awaitArchive) {
      const archiveItemId = await indexPromise;
      if (archiveItemId) record.archiveItemId = archiveItemId;
    }

    return record;
  }

  async _indexInArchive(record, bytesBuf, captionText = null) {
    if (typeof this.ensureArchive !== "function") return null;
    const { deepArchive } = await this.ensureArchive();
    if (!deepArchive) return null;

    const archiveKind = record.kind === "file" ? "doc" : record.kind;
    let body = captionText ? String(captionText).trim().slice(0, 64_000) : null;
    if (!body && isTextMime(record.mimeType)) {
      body = bytesBuf.subarray(0, 64_000).toString("utf8").trim() || null;
    }
    const preview = body
      ? `${record.filename} (${record.mimeType}): ${body.replace(/\s+/g, " ").slice(0, 180)}`
      : `Uploaded ${record.kind}: ${record.filename} (${record.mimeType}, ${record.bytes} bytes)`;

    const item = await deepArchive.indexArchiveItem({
      kind: archiveKind,
      title: record.filename,
      preview,
      body,
      mediaPath: record.mediaPath,
      mimeType: record.mimeType,
      tags: ["attachment", record.kind, `conversation:${record.conversationId}`],
      occurredAt: record.createdAt,
    });
    if (item?.id) {
      try {
        this.db.prepare("UPDATE attachments SET archive_item_id = ? WHERE attachment_id = ?").run(item.id, record.attachmentId);
      } catch {}
      return item.id;
    }
    return null;
  }

  get(attachmentId) {
    const id = String(attachmentId ?? "").trim();
    if (!id) return null;
    return mapAttachment(this.db.prepare("SELECT * FROM attachments WHERE attachment_id = ?").get(id));
  }

  list({ conversationId = null, messageId = null, limit = 100 } = {}) {
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    const where = [];
    const args = [];
    if (conversationId) {
      where.push("conversation_id = ?");
      args.push(String(conversationId));
    }
    if (messageId) {
      where.push("message_id = ?");
      args.push(String(messageId));
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM attachments ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...args, capped)
      .map(mapAttachment);
  }

  attachToMessage(attachmentIds, messageId) {
    const ids = (Array.isArray(attachmentIds) ? attachmentIds : []).map((id) => String(id).trim()).filter(Boolean);
    if (!ids.length || !messageId) return [];
    const attached = [];
    this.store.tx(() => {
      for (const id of ids) {
        const res = this.db.prepare("UPDATE attachments SET message_id = ? WHERE attachment_id = ?").run(messageId, id);
        if (res.changes > 0) attached.push(id);
      }
    });
    return attached;
  }

  readFile(attachmentId) {
    const attachment = this.get(attachmentId);
    if (!attachment) {
      throw codedError("ATTACHMENT_NOT_FOUND", `Attachment ${attachmentId} not found`, { statusCode: 404 });
    }
    const safePath = this._safeMediaPath(attachment.mediaPath);
    if (!existsSync(safePath)) {
      throw codedError("ATTACHMENT_NOT_FOUND", `Attachment file missing on disk for ${attachmentId}`, { statusCode: 404 });
    }
    return { attachment, buffer: readFileSync(safePath) };
  }

  async remove(attachmentId) {
    const attachment = this.get(attachmentId);
    if (!attachment) {
      throw codedError("ATTACHMENT_NOT_FOUND", `Attachment ${attachmentId} not found`, { statusCode: 404 });
    }
    const safePath = this._safeMediaPath(attachment.mediaPath);
    try {
      if (existsSync(safePath)) unlinkSync(safePath);
    } catch {}
    if (attachment.archiveItemId && typeof this.ensureArchive === "function") {
      try {
        const { deepArchive } = await this.ensureArchive();
        await deepArchive?.erase({ ids: [attachment.archiveItemId] });
      } catch {}
    }
    this.store.tx(() => {
      this.db.prepare("DELETE FROM attachments WHERE attachment_id = ?").run(attachment.attachmentId);
      this.store.event({
        type: "attachment",
        conversationId: attachment.conversationId,
        data: { attachmentId: attachment.attachmentId, deleted: true },
      });
    });
    return { deleted: true, attachmentId: attachment.attachmentId };
  }
}
