import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { codedError } from "./store.mjs";

const CODE_TTL_MS = 5 * 60_000;
const RATE_WINDOW_MS = 60_000;
const MAX_EXCHANGE_ATTEMPTS = 20;
const LAST_SEEN_THROTTLE_MS = 60_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function hashSecret(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function hashesEqual(expectedHex, givenHex) {
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(givenHex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function generateCode() {
  const bytes = randomBytes(12);
  let raw = "";
  for (let i = 0; i < bytes.length; i++) raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `KW-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeCode(value) {
  const clean = String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.length < 8) return "";
  const body = clean.startsWith("KW") && clean.length === 14 ? clean.slice(2) : clean;
  if (body.length !== 12) return "";
  return `KW-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

export function parseClientIdFromToken(token) {
  const match = /^kwc_([A-Za-z0-9._:-]{1,64})\.[A-Za-z0-9_-]+$/.exec(String(token ?? "").trim());
  return match ? match[1] : null;
}

export function buildConnectUri({ serverUrl, code }) {
  if (!serverUrl || !code) return null;
  const clean = String(serverUrl).trim().replace(/\/+$/, "");
  const params = new URLSearchParams({ url: clean, code });
  return `kenwise://connect?${params.toString()}`;
}

function mapClient(row) {
  if (!row) return null;
  return {
    clientId: row.client_id,
    name: row.name,
    platform: row.platform ?? undefined,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at ?? undefined,
  };
}

export class ClientTokenManager {
  constructor({ store, codeTtlMs = CODE_TTL_MS, clock = () => Date.now() }) {
    this.store = store;
    this.codeTtlMs = codeTtlMs;
    this.clock = clock;
    this.exchangeAttempts = new Map();
    this.lastSeenWritten = new Map();
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  _checkRateLimit(key = "global") {
    const now = this.clock();
    const bucket = (this.exchangeAttempts.get(key) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (bucket.length >= MAX_EXCHANGE_ATTEMPTS) {
      throw codedError("PAIRING_RATE_LIMITED", "Too many pairing attempts. Wait a minute and try again.", { statusCode: 429 });
    }
    bucket.push(now);
    this.exchangeAttempts.set(key, bucket);
  }

  createPairCode({ label = null, serverUrl = null, ttlMs = this.codeTtlMs } = {}) {
    const cleanUrl = serverUrl ? String(serverUrl).trim().replace(/\/+$/, "") : null;
    if (cleanUrl) {
      let parsed;
      try { parsed = new URL(cleanUrl); } catch { throw codedError("INVALID_SERVER_URL", "serverUrl must be a valid http(s) URL", { statusCode: 400 }); }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw codedError("INVALID_SERVER_URL", "serverUrl must use http:// or https://", { statusCode: 400 });
      }
    }
    const cleanLabel = label ? String(label).trim().slice(0, 80) : null;
    const ttl = Math.max(10_000, Math.min(60 * 60_000, Number(ttlMs) || this.codeTtlMs));
    const codeId = `pair-${randomUUID().slice(0, 12)}`;
    const code = generateCode();
    const nowMs = this.clock();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttl).toISOString();

    this.store.tx(() => {
      this.store.db.prepare("DELETE FROM client_pair_codes WHERE expires_at <= ? OR used_at IS NOT NULL").run(createdAt);
      this.store.db.prepare(`
        INSERT INTO client_pair_codes (code_id, code_hash, label, server_url, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(codeId, hashSecret(code), cleanLabel, cleanUrl, createdAt, expiresAt);
      this.store.event({ type: "client", data: { action: "pair_code_created", codeId, expiresAt } });
    });

    return {
      codeId,
      code,
      expiresAt,
      ...(cleanUrl ? { serverUrl: cleanUrl, connectUri: buildConnectUri({ serverUrl: cleanUrl, code }) } : {}),
    };
  }

  exchangePairCode({ code, name, platform = null, rateKey = "global" }) {
    this._checkRateLimit(rateKey);
    const normalized = normalizeCode(code);
    if (!normalized) {
      throw codedError("INVALID_PAIR_CODE", "Pairing code is invalid or expired.", { statusCode: 401 });
    }
    const cleanName = String(name ?? "").trim().slice(0, 120) || "KenWise Desktop";
    const cleanPlatform = platform ? String(platform).trim().slice(0, 40) : null;
    const now = this.nowIso();
    const codeHash = hashSecret(normalized);
    const clientId = `client-${randomUUID().slice(0, 12)}`;
    const token = `kwc_${clientId}.${randomBytes(32).toString("base64url")}`;
    const tokenHash = hashSecret(token);

    const client = this.store.tx(() => {
      const consumed = this.store.db.prepare(`
        UPDATE client_pair_codes
        SET used_at = ?, client_id = ?
        WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
      `).run(now, clientId, codeHash, now);
      if (consumed.changes !== 1) {
        throw codedError("INVALID_PAIR_CODE", "Pairing code is invalid, already used, or expired.", { statusCode: 401 });
      }
      this.store.db.prepare(`
        INSERT INTO paired_clients (client_id, name, platform, token_hash, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(clientId, cleanName, cleanPlatform, tokenHash, now, now);
      this.store.event({ type: "client", data: { action: "paired", clientId, name: cleanName, platform: cleanPlatform } });
      return mapClient(this.store.db.prepare("SELECT * FROM paired_clients WHERE client_id = ?").get(clientId));
    });

    return { client, token };
  }

  verifyClientToken(rawToken) {
    const clientId = parseClientIdFromToken(rawToken);
    if (!clientId) return null;
    const row = this.store.db.prepare("SELECT * FROM paired_clients WHERE client_id = ? AND revoked_at IS NULL").get(clientId);
    if (!row) return null;
    if (!hashesEqual(row.token_hash, hashSecret(rawToken))) return null;
    const nowMs = this.clock();
    const prev = this.lastSeenWritten.get(clientId) ?? 0;
    if (nowMs - prev >= LAST_SEEN_THROTTLE_MS) {
      this.lastSeenWritten.set(clientId, nowMs);
      try {
        this.store.db.prepare("UPDATE paired_clients SET last_seen_at = ? WHERE client_id = ?").run(new Date(nowMs).toISOString(), clientId);
      } catch {}
    }
    return mapClient(row);
  }

  listClients() {
    return this.store.db.prepare("SELECT * FROM paired_clients WHERE revoked_at IS NULL ORDER BY created_at DESC").all().map(mapClient);
  }

  revokeClient(clientId) {
    const cleanId = String(clientId ?? "").trim();
    const now = this.nowIso();
    return this.store.tx(() => {
      const updated = this.store.db.prepare("UPDATE paired_clients SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").run(now, cleanId);
      if (updated.changes !== 1) throw codedError("CLIENT_NOT_FOUND", `Client "${cleanId}" not found`, { statusCode: 404 });
      this.lastSeenWritten.delete(cleanId);
      this.store.event({ type: "client", data: { action: "revoked", clientId: cleanId } });
      return { clientId: cleanId, revoked: true };
    });
  }
}
