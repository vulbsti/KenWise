import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { ensurePrivateDirectorySync, ensurePrivateFileSync } from "./file-permissions.mjs";
import { codedError } from "./store.mjs";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const MAX_PATTERN_LENGTH = 200;
const MAX_REGEX_SCAN_CHARS = 16_000;
const DEFAULT_MAX_ENTRY_CHARS = 2000;
const EXCERPT_MAX_CHARS = 260;

export function normalizeLogDate(date) {
  if (typeof date !== "string") {
    throw codedError("INVALID_LOG_DATE", "Log date must be a YYYY-MM-DD string");
  }
  const clean = date.trim();
  if (!DATE_RE.test(clean)) {
    throw codedError("INVALID_LOG_DATE", `Log date must match YYYY-MM-DD (got "${date}")`);
  }
  const parsed = new Date(`${clean}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== clean) {
    throw codedError("INVALID_LOG_DATE", `Invalid calendar date: "${date}"`);
  }
  return clean;
}

function toIsoTimestamp(ts, fallbackMs) {
  if (ts === null || ts === undefined || ts === "") {
    return new Date(fallbackMs).toISOString();
  }
  const parsed = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(parsed.getTime())) {
    throw codedError("INVALID_TIMESTAMP", `Invalid log timestamp: ${ts}`);
  }
  return parsed.toISOString();
}

function countNewlinesInFile(filePath) {
  const buf = readFileSync(filePath);
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) count++;
  }
  if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) count++;
  return { count, size: buf.length };
}

function splitJsonlLines(raw) {
  if (!raw) return [];
  const lines = raw.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function parseJsonlLine(rawLine, lineNumber) {
  if (!rawLine || !rawLine.trim()) return null;
  try {
    const parsed = JSON.parse(rawLine);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      line: lineNumber,
      id: typeof parsed.id === "string" ? parsed.id : "",
      ts: typeof parsed.ts === "string" ? parsed.ts : "",
      conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : "default",
      actor: typeof parsed.actor === "string" ? parsed.actor : "unknown",
      kind: typeof parsed.kind === "string" ? parsed.kind : "message",
      content: typeof parsed.content === "string" ? parsed.content : String(parsed.content ?? ""),
      metadata: parsed.metadata && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
        ? parsed.metadata
        : {},
    };
  } catch {
    return null;
  }
}

export function formatRawLogEntry(entry, { maxChars = DEFAULT_MAX_ENTRY_CHARS } = {}) {
  const hhmm = typeof entry.ts === "string" && entry.ts.length >= 16 ? entry.ts.slice(11, 16) : "00:00";
  const rawContent = String(entry.content ?? "").replace(/\r\n/g, "\n");
  const text = rawContent.length > maxChars
    ? `${rawContent.slice(0, maxChars)}… [truncated ${rawContent.length - maxChars} chars]`
    : rawContent;
  const kindTag = entry.kind && entry.kind !== "message" ? ` [${entry.kind}]` : "";
  return `[L${entry.line} ${hhmm}] (${entry.conversationId}) ${entry.actor}${kindTag}: ${text}`;
}

/** Rejects ReDoS-prone regexes (nested quantifiers, backreferences, excessive repetition). */
function assertSafeRegexSource(source) {
  if (source.length > MAX_PATTERN_LENGTH) {
    throw codedError("UNSAFE_GREP_PATTERN", `Pattern exceeds ${MAX_PATTERN_LENGTH} character limit`);
  }
  if (/\\[1-9]/.test(source)) {
    throw codedError("UNSAFE_GREP_PATTERN", "Backreferences are not permitted in grep patterns");
  }
  if (/\(\?[<=!]/.test(source)) {
    throw codedError("UNSAFE_GREP_PATTERN", "Lookarounds are not permitted in grep patterns");
  }
  // Reject groups containing quantifiers or alternations that are themselves quantified, e.g. (a+)+ or (a|ab)+.
  if (/\([^)]*(?:[+*]|\{\d+,\d*\})[^)]*\)\s*(?:[+*?]|\{\d+)/.test(source)) {
    throw codedError("UNSAFE_GREP_PATTERN", "Nested quantifiers are not permitted in grep patterns");
  }
  if (/\([^)]*\|[^)]*\)\s*(?:[+*]|\{\d+,)/.test(source)) {
    throw codedError("UNSAFE_GREP_PATTERN", "Repeated alternation groups are not permitted in grep patterns");
  }
  const braces = source.matchAll(/\{(\d+)(?:,(\d*))?\}/g);
  for (const m of braces) {
    const low = Number(m[1]);
    const high = m[2] ? Number(m[2]) : low;
    if (low > 50 || high > 50) {
      throw codedError("UNSAFE_GREP_PATTERN", "Quantifier repetition limit exceeds safe bound (50)");
    }
  }
  const quantifiers = source.match(/(?<!\\)(?:[+*]|\{\d+(?:,\d*)?\})/g) ?? [];
  if (quantifiers.length > 8) {
    throw codedError("UNSAFE_GREP_PATTERN", "Pattern contains too many quantifiers");
  }
}

function compileSafeMatcher(pattern) {
  if (typeof pattern !== "string") {
    throw codedError("INVALID_GREP_PATTERN", "grepLogs pattern must be a non-empty string");
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw codedError("INVALID_GREP_PATTERN", "grepLogs pattern must be a non-empty string");
  }
  if (trimmed.length > MAX_PATTERN_LENGTH) {
    throw codedError("INVALID_GREP_PATTERN", `grepLogs pattern exceeds ${MAX_PATTERN_LENGTH} character limit`);
  }

  const literalMatcher = (needle) => {
    const lowerNeedle = needle.toLowerCase();
    return (text) => {
      const idx = text.toLowerCase().indexOf(lowerNeedle);
      return idx === -1 ? null : { index: idx, length: lowerNeedle.length };
    };
  };

  // Explicit /regex/flags syntax.
  const slashMatch = /^\/(.+)\/([ims]*)$/.exec(trimmed);
  if (slashMatch) {
    const [, body, rawFlags] = slashMatch;
    assertSafeRegexSource(body);
    let re;
    try {
      re = new RegExp(body, rawFlags || "i");
    } catch (error) {
      throw codedError("INVALID_GREP_PATTERN", `Invalid regex pattern: ${error.message}`);
    }
    return (text) => {
      const bounded = text.length > MAX_REGEX_SCAN_CHARS ? text.slice(0, MAX_REGEX_SCAN_CHARS) : text;
      const hit = re.exec(bounded);
      return hit ? { index: hit.index, length: hit[0].length } : null;
    };
  }

  // Plain string without regex metacharacters -> fast literal substring match.
  if (!/[.*+?^${}()|[\]\\]/.test(trimmed)) {
    return literalMatcher(trimmed);
  }

  assertSafeRegexSource(trimmed);
  try {
    const re = new RegExp(trimmed, "i");
    return (text) => {
      const bounded = text.length > MAX_REGEX_SCAN_CHARS ? text.slice(0, MAX_REGEX_SCAN_CHARS) : text;
      const hit = re.exec(bounded);
      return hit ? { index: hit.index, length: hit[0].length } : null;
    };
  } catch {
    // Graceful literal fallback for accidental syntax like "C++" or "fn(".
    return literalMatcher(trimmed);
  }
}

function buildExcerpt(content, matchIndex, matchLength) {
  const flat = String(content ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= EXCERPT_MAX_CHARS) return flat;
  const center = Math.max(0, Math.min(flat.length, matchIndex + Math.floor(matchLength / 2)));
  const half = Math.floor(EXCERPT_MAX_CHARS / 2);
  let start = Math.max(0, center - half);
  let end = Math.min(flat.length, start + EXCERPT_MAX_CHARS);
  if (end - start < EXCERPT_MAX_CHARS) start = Math.max(0, end - EXCERPT_MAX_CHARS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

function writeFileAtomicPrivate(targetPath, content) {
  const dir = resolve(targetPath, "..");
  const tmpPath = join(dir, `.rawlog-${randomUUID()}.tmp`);
  const bytes = Buffer.from(content, "utf8");
  let fd = null;
  try {
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    if (bytes.length > 0) writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
    ensurePrivateFileSync(targetPath);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

/**
 * Crash-safe, append-only immutable daily raw logs stored under `<root>/YYYY-MM-DD.jsonl` (`0o600`).
 * Every append hits disk synchronously via `appendFileSync` with zero in-memory buffering delay.
 */
export class RawLogStore {
  constructor({ root, clock = () => Date.now() } = {}) {
    if (!root) throw codedError("INVALID_LOG_PATH", "RawLogStore requires a root directory");
    this.root = resolve(root);
    this.clock = clock;
    this._lineCounts = new Map();
    ensurePrivateDirectorySync(this.root);
  }

  _dayFilePath(date) {
    const cleanDate = normalizeLogDate(date);
    const full = join(this.root, `${cleanDate}.jsonl`);
    if (existsSync(full)) {
      const stat = lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw codedError("INVALID_LOG_PATH", `Refusing non-regular log file: ${full}`);
      }
    }
    return { cleanDate, full };
  }

  _currentLineState(cleanDate, filePath) {
    if (!existsSync(filePath)) {
      this._lineCounts.set(cleanDate, { count: 0, size: 0 });
      return { count: 0, size: 0, existed: false };
    }
    const stat = statSync(filePath);
    const cached = this._lineCounts.get(cleanDate);
    if (cached && cached.size === stat.size) {
      return { ...cached, existed: true };
    }
    const fresh = countNewlinesInFile(filePath);
    this._lineCounts.set(cleanDate, fresh);
    return { ...fresh, existed: true };
  }

  _listDayFiles() {
    ensurePrivateDirectorySync(this.root);
    const days = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const match = LOG_FILE_RE.exec(entry.name);
      if (!match) continue;
      days.push({ date: match[1], full: join(this.root, entry.name) });
    }
    return days.sort((a, b) => b.date.localeCompare(a.date));
  }

  append({
    id = null,
    ts = null,
    date = null,
    conversationId = "default",
    actor,
    kind = "message",
    content,
    metadata = {},
  } = {}) {
    const cleanActor = String(actor ?? "").trim();
    if (!cleanActor) {
      throw codedError("INVALID_LOG_ENTRY", "RawLogStore.append requires a non-empty actor");
    }
    if (typeof content !== "string") {
      throw codedError("INVALID_LOG_ENTRY", "RawLogStore.append requires string content");
    }
    const entryId = id ? String(id) : randomUUID();
    const cleanTs = toIsoTimestamp(ts, this.clock());
    const cleanDate = date ? normalizeLogDate(date) : cleanTs.slice(0, 10);
    const cleanConv = String(conversationId || "default").trim() || "default";
    const cleanKind = String(kind || "message").trim() || "message";
    const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};

    const { full } = this._dayFilePath(cleanDate);
    const prev = this._currentLineState(cleanDate, full);

    const record = Object.keys(meta).length
      ? { id: entryId, ts: cleanTs, conversationId: cleanConv, actor: cleanActor, kind: cleanKind, content, metadata: meta }
      : { id: entryId, ts: cleanTs, conversationId: cleanConv, actor: cleanActor, kind: cleanKind, content };

    const serialized = `${JSON.stringify(record)}\n`;
    appendFileSync(full, serialized, { encoding: "utf8", mode: 0o600 });
    if (!prev.existed) ensurePrivateFileSync(full);

    const line = prev.count + 1;
    const nextSize = prev.size + Buffer.byteLength(serialized, "utf8");
    this._lineCounts.set(cleanDate, { count: line, size: nextSize });

    return {
      id: entryId,
      date: cleanDate,
      line,
      ts: cleanTs,
      conversationId: cleanConv,
      actor: cleanActor,
      kind: cleanKind,
    };
  }

  listDays({ limit = 30 } = {}) {
    const maxDays = Math.max(1, Math.min(365, Number(limit) || 30));
    const files = this._listDayFiles();
    const out = [];
    for (const file of files) {
      if (out.length >= maxDays) break;
      const stat = statSync(file.full);
      const raw = readFileSync(file.full, "utf8");
      const rawLines = splitJsonlLines(raw);
      if (!rawLines.length) continue;

      let firstTs = null;
      let lastTs = null;
      const actorSet = new Set();
      let validCount = 0;
      for (let i = 0; i < rawLines.length; i++) {
        const entry = parseJsonlLine(rawLines[i], i + 1);
        if (!entry) continue;
        validCount++;
        if (entry.ts) {
          if (!firstTs || entry.ts < firstTs) firstTs = entry.ts;
          if (!lastTs || entry.ts > lastTs) lastTs = entry.ts;
        }
        if (entry.actor) actorSet.add(entry.actor);
      }
      if (!validCount) continue;

      out.push({
        date: file.date,
        lines: rawLines.length,
        bytes: stat.size,
        firstTs,
        lastTs,
        actors: [...actorSet].sort(),
      });
    }
    return out;
  }

  readLog({ date, fromLine = 1, limit = 80, conversationId = null, kind = null } = {}) {
    const { cleanDate, full } = this._dayFilePath(date);
    const startLine = Math.max(1, Math.floor(Number(fromLine) || 1));
    const maxEntries = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 80)));

    if (!existsSync(full)) {
      return {
        date: cleanDate,
        totalLines: 0,
        fromLine: startLine,
        toLine: 0,
        returned: 0,
        hasMore: false,
        entries: [],
        formatted: "",
      };
    }

    const raw = readFileSync(full, "utf8");
    const rawLines = splitJsonlLines(raw);
    const totalLines = rawLines.length;
    const convFilter = conversationId !== null && conversationId !== undefined && String(conversationId).trim()
      ? String(conversationId).trim()
      : null;
    const kindFilter = kind !== null && kind !== undefined && String(kind).trim()
      ? String(kind).trim()
      : null;

    const entries = [];
    let hasMore = false;
    for (let i = startLine - 1; i < totalLines; i++) {
      const entry = parseJsonlLine(rawLines[i], i + 1);
      if (!entry) continue;
      if (convFilter && entry.conversationId !== convFilter) continue;
      if (kindFilter && entry.kind !== kindFilter) continue;
      if (entries.length >= maxEntries) {
        hasMore = true;
        break;
      }
      entries.push(entry);
    }

    return {
      date: cleanDate,
      totalLines,
      fromLine: startLine,
      toLine: entries.length ? entries[entries.length - 1].line : 0,
      returned: entries.length,
      hasMore,
      entries,
      formatted: entries.map((e) => formatRawLogEntry(e)).join("\n"),
    };
  }

  grepLogs({ pattern, from = null, to = null, conversationId = null, kind = null, limit = 40 } = {}) {
    const matcher = compileSafeMatcher(pattern);
    const fromDate = from ? normalizeLogDate(from) : null;
    const toDate = to ? normalizeLogDate(to) : null;
    const maxHits = Math.max(1, Math.min(500, Math.floor(Number(limit) || 40)));
    const convFilter = conversationId !== null && conversationId !== undefined && String(conversationId).trim()
      ? String(conversationId).trim()
      : null;
    const kindFilter = kind !== null && kind !== undefined && String(kind).trim()
      ? String(kind).trim()
      : null;

    const files = this._listDayFiles().filter((file) => {
      if (fromDate && file.date < fromDate) return false;
      if (toDate && file.date > toDate) return false;
      return true;
    });

    const hits = [];
    let totalMatches = 0;
    for (const file of files) {
      const raw = readFileSync(file.full, "utf8");
      const rawLines = splitJsonlLines(raw);
      for (let i = 0; i < rawLines.length; i++) {
        const entry = parseJsonlLine(rawLines[i], i + 1);
        if (!entry) continue;
        if (convFilter && entry.conversationId !== convFilter) continue;
        if (kindFilter && entry.kind !== kindFilter) continue;
        const match = matcher(entry.content);
        if (!match) continue;
        totalMatches++;
        if (hits.length < maxHits) {
          hits.push({
            date: file.date,
            line: entry.line,
            ts: entry.ts,
            conversationId: entry.conversationId,
            actor: entry.actor,
            kind: entry.kind,
            excerpt: buildExcerpt(entry.content, match.index, match.length),
          });
        }
      }
    }

    return {
      query: String(pattern).trim(),
      totalMatches,
      hits,
    };
  }

  eraseMatching({ queries = [], conversationId = null } = {}) {
    const rawList = Array.isArray(queries) ? queries : (typeof queries === "string" ? [queries] : []);
    const needles = rawList
      .map((q) => String(q ?? "").trim().toLowerCase())
      .filter(Boolean);
    const convFilter = conversationId !== null && conversationId !== undefined && String(conversationId).trim()
      ? String(conversationId).trim()
      : null;

    if (!needles.length && !convFilter) {
      return { filesUpdated: 0, linesRemoved: 0 };
    }

    let filesUpdated = 0;
    let linesRemoved = 0;

    for (const file of this._listDayFiles()) {
      const raw = readFileSync(file.full, "utf8");
      const rawLines = splitJsonlLines(raw);
      if (!rawLines.length) continue;

      const kept = [];
      let removedHere = 0;
      for (let i = 0; i < rawLines.length; i++) {
        const rawLine = rawLines[i];
        const parsed = parseJsonlLine(rawLine, i + 1);

        const matchesConv = !convFilter || (parsed && parsed.conversationId === convFilter);
        if (!matchesConv) {
          kept.push(rawLine);
          continue;
        }

        if (!needles.length) {
          removedHere++;
          continue;
        }

        const rawLower = rawLine.toLowerCase();
        const contentLower = parsed ? parsed.content.toLowerCase() : "";
        const hit = needles.some((needle) => rawLower.includes(needle) || contentLower.includes(needle));
        if (hit) {
          removedHere++;
        } else {
          kept.push(rawLine);
        }
      }

      if (removedHere > 0) {
        const nextContent = kept.length ? `${kept.join("\n")}\n` : "";
        writeFileAtomicPrivate(file.full, nextContent);
        this._lineCounts.delete(file.date);
        filesUpdated++;
        linesRemoved += removedHere;
      }
    }

    return { filesUpdated, linesRemoved };
  }
}
