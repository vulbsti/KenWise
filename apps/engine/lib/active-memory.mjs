import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ensurePrivateDirectorySync } from "./file-permissions.mjs";
import { codedError } from "./store.mjs";

const TOP_LEVEL_FILES = new Set(["INDEX.md", "user.md", "schedules.md"]);
const ALLOWED_DIRS = new Set(["projects", "agents", "notes"]);
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const DEFAULT_MAX_INDEX_BYTES = 2048;

export function safeMemoryPath(relPath) {
  if (typeof relPath !== "string") throw codedError("INVALID_MEMORY_PATH", "Memory path must be a string");
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0") || trimmed.includes("..")) {
    throw codedError("INVALID_MEMORY_PATH", `Unsafe memory path: ${relPath}`);
  }
  const parts = trimmed.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) {
    throw codedError("INVALID_MEMORY_PATH", `Unsafe memory path: ${relPath}`);
  }
  if (parts.length === 1) {
    if (!TOP_LEVEL_FILES.has(parts[0])) {
      throw codedError("INVALID_MEMORY_PATH", `Top-level memory file must be INDEX.md, user.md, or schedules.md (got "${relPath}")`);
    }
    return parts[0];
  }
  if (parts.length > 3 || !ALLOWED_DIRS.has(parts[0])) {
    throw codedError("INVALID_MEMORY_PATH", `Memory path must live under projects/, agents/, or notes/ (got "${relPath}")`);
  }
  for (let i = 1; i < parts.length; i++) {
    if (!SEGMENT_RE.test(parts[i])) {
      throw codedError("INVALID_MEMORY_PATH", `Invalid memory path segment "${parts[i]}"`);
    }
  }
  if (!parts[parts.length - 1].endsWith(".md")) {
    throw codedError("INVALID_MEMORY_PATH", `Memory file must end with .md (got "${relPath}")`);
  }
  return parts.join("/");
}

function git(dir, args) {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "KenWise",
      GIT_AUTHOR_EMAIL: "kenwise@local",
      GIT_COMMITTER_NAME: "KenWise",
      GIT_COMMITTER_EMAIL: "kenwise@local",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function ensureEndsNewline(text) {
  const s = String(text ?? "");
  return s.endsWith("\n") ? s : `${s}\n`;
}

function hashContent(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function firstSummaryLine(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  let heading = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (!heading) heading = line.replace(/^#+\s*/, "").trim();
      continue;
    }
    const clean = line.replace(/^[-*]\s+/, "").trim();
    if (clean) return (heading ? `${heading} — ${clean}` : clean).slice(0, 120);
  }
  return heading.slice(0, 120) || "(empty)";
}

export class ActiveMemory {
  constructor({ root, watermarkStore = null, maxIndexBytes = DEFAULT_MAX_INDEX_BYTES } = {}) {
    if (!root) throw codedError("INVALID_MEMORY_PATH", "ActiveMemory requires a root directory");
    this.root = resolve(root);
    this.watermarkStore = watermarkStore;
    this.maxIndexBytes = maxIndexBytes;
    this._localWatermark = null;
    this._init();
  }

  _init() {
    ensurePrivateDirectorySync(this.root);
    for (const dir of ALLOWED_DIRS) ensurePrivateDirectorySync(join(this.root, dir));

    let seeded = false;
    const seed = (rel, body) => {
      const full = join(this.root, rel);
      if (!existsSync(full)) {
        writeFileSync(full, ensureEndsNewline(body), { mode: 0o600 });
        seeded = true;
      }
    };

    seed("user.md", "# User Profile\n\nCurated facts, preferences, and working style.\n");
    seed("schedules.md", "# Schedules & Reminders\n\nActive commitments and recurring routines.\n");
    if (!existsSync(join(this.root, "INDEX.md"))) {
      this._writeIndexFile();
      seeded = true;
    }

    if (!existsSync(join(this.root, ".git"))) {
      git(this.root, ["init", "-q"]);
      git(this.root, ["add", "-A"]);
      git(this.root, ["commit", "-q", "-m", "init(memory): initialize active memory"]);
    } else if (seeded && this._hasChanges()) {
      git(this.root, ["add", "-A"]);
      git(this.root, ["commit", "-q", "-m", "init(memory): seed missing active memory files"]);
    }
  }

  _resolveSafe(relPath) {
    const clean = safeMemoryPath(relPath);
    const full = resolve(this.root, clean);
    const rootPrefix = this.root.endsWith(sep) ? this.root : `${this.root}${sep}`;
    if (!full.startsWith(rootPrefix)) {
      throw codedError("INVALID_MEMORY_PATH", `Path escapes memory root: ${relPath}`);
    }
    if (existsSync(full)) {
      const stat = lstatSync(full);
      if (stat.isSymbolicLink() || !realpathSync(full).startsWith(realpathSync(this.root))) {
        throw codedError("INVALID_MEMORY_PATH", `Symlink escape rejected: ${relPath}`);
      }
    }
    return { clean, full };
  }

  _hasChanges() {
    return git(this.root, ["status", "--porcelain"]).length > 0;
  }

  _headSha() {
    try { return git(this.root, ["rev-parse", "HEAD"]); }
    catch { return null; }
  }

  _commit(rationale) {
    if (!this._hasChanges()) return { commitSha: this._headSha(), changed: false };
    const message = String(rationale ?? "memory: update active memory").trim().slice(0, 300) || "memory: update active memory";
    git(this.root, ["add", "-A"]);
    git(this.root, ["commit", "-q", "-m", message]);
    return { commitSha: this._headSha(), changed: true };
  }

  _writeIndexFile() {
    const files = this.listFiles().filter((f) => f.path !== "INDEX.md");
    const lines = [
      "# Active Memory Index",
      "",
      "Progressive-disclosure map of current truth. Read linked `.md` files on demand.",
      "",
    ];

    const schedulesPath = join(this.root, "schedules.md");
    if (existsSync(schedulesPath)) {
      const schedBullets = readFileSync(schedulesPath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("- "))
        .slice(0, 4);
      if (schedBullets.length) {
        lines.push("## Active Schedules", ...schedBullets, "");
      }
    }

    lines.push("## Files");
    for (const file of files) {
      // Never inline raw text from unconfirmed tentative notes into prompt-cached INDEX.md.
      const summary = file.path === "notes/tentative.md"
        ? "Unconfirmed tentative notes (not user-stated truth; read on demand)"
        : file.summary;
      const candidate = `- \`${file.path}\` — ${summary}`;
      const projected = `${[...lines, candidate].join("\n")}\n`;
      if (Buffer.byteLength(projected, "utf8") > this.maxIndexBytes - 48) {
        lines.push(`- … (${files.length - (lines.length - lines.indexOf("## Files") - 1)} more files; use listFiles)`);
        break;
      }
      lines.push(candidate);
    }

    let text = ensureEndsNewline(lines.join("\n"));
    if (Buffer.byteLength(text, "utf8") > this.maxIndexBytes) {
      text = `${Buffer.from(text, "utf8").subarray(0, this.maxIndexBytes - 2).toString("utf8").trimEnd()}\n`;
    }
    writeFileSync(join(this.root, "INDEX.md"), text, { mode: 0o600 });
    return text;
  }

  index() {
    const full = join(this.root, "INDEX.md");
    if (!existsSync(full)) return this._writeIndexFile();
    return readFileSync(full, "utf8");
  }

  read(relPath) {
    const { clean, full } = this._resolveSafe(relPath);
    if (!existsSync(full)) {
      throw codedError("MEMORY_FILE_NOT_FOUND", `Active memory file not found: ${clean}`);
    }
    const content = readFileSync(full, "utf8");
    return { path: clean, content, bytes: Buffer.byteLength(content, "utf8"), contentHash: hashContent(content) };
  }

  snapshotHashes() {
    const hashes = new Map();
    for (const file of this.listFiles()) {
      if (file.path === "INDEX.md") continue;
      try {
        hashes.set(file.path, this.read(file.path).contentHash);
      } catch {}
    }
    return hashes;
  }

  write(relPath, content, { rationale = null, updateIndex = true, expectedHash = undefined } = {}) {
    if (typeof content !== "string") {
      throw codedError("INVALID_MEMORY_CONTENT", "Memory content must be a string");
    }
    const { clean, full } = this._resolveSafe(relPath);
    if (expectedHash !== undefined) {
      const currentHash = existsSync(full) ? hashContent(readFileSync(full, "utf8")) : null;
      if (currentHash !== expectedHash) {
        return {
          path: clean,
          commitSha: this._headSha(),
          bytes: existsSync(full) ? Buffer.byteLength(readFileSync(full, "utf8"), "utf8") : 0,
          changed: false,
          conflict: true,
          currentHash,
        };
      }
    }
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
    const normalized = ensureEndsNewline(content);
    writeFileSync(full, normalized, { mode: 0o600 });
    if (updateIndex && clean !== "INDEX.md") this._writeIndexFile();
    const { commitSha, changed } = this._commit(rationale || `memory(${clean}): update`);
    return { path: clean, commitSha, bytes: Buffer.byteLength(normalized, "utf8"), changed, contentHash: hashContent(normalized) };
  }

  remove(relPath, { rationale = null, updateIndex = true, expectedHash = undefined } = {}) {
    const { clean, full } = this._resolveSafe(relPath);
    if (clean === "INDEX.md") {
      throw codedError("INVALID_MEMORY_PATH", "INDEX.md cannot be removed");
    }
    if (!existsSync(full)) {
      return { path: clean, removed: false, commitSha: this._headSha() };
    }
    if (expectedHash !== undefined) {
      const currentHash = hashContent(readFileSync(full, "utf8"));
      if (currentHash !== expectedHash) {
        return { path: clean, removed: false, conflict: true, currentHash, commitSha: this._headSha() };
      }
    }
    unlinkSync(full);
    if (updateIndex) this._writeIndexFile();
    const { commitSha } = this._commit(rationale || `memory(${clean}): remove`);
    return { path: clean, removed: true, commitSha };
  }

  listFiles() {
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const rel = relative(this.root, full).split(sep).join("/");
        const content = readFileSync(full, "utf8");
        const category = rel.includes("/") ? rel.split("/")[0] : "root";
        found.push({
          path: rel,
          category,
          bytes: Buffer.byteLength(content, "utf8"),
          summary: firstSummaryLine(content),
        });
      }
    };
    walk(this.root);
    return found.sort((a, b) => (a.path === "INDEX.md" ? -1 : b.path === "INDEX.md" ? 1 : a.path.localeCompare(b.path)));
  }

  history(relPath = null, { limit = 20, includeDiff = false } = {}) {
    const target = relPath ? this._resolveSafe(relPath).clean : null;
    const args = ["log", `-n`, String(Math.max(1, Math.min(200, limit))), "--format=%H%x1f%aI%x1f%s"];
    if (target) args.push("--", target);
    const out = git(this.root, args);
    if (!out) return [];
    return out.split("\n").filter(Boolean).map((line) => {
      const [sha, date, message] = line.split("\x1f");
      const item = { sha, date, message };
      if (includeDiff) {
        const diffArgs = ["show", "--format=", sha];
        if (target) diffArgs.push("--", target);
        item.diff = git(this.root, diffArgs);
      }
      return item;
    });
  }

  revert(relPath, commitSha) {
    const sha = String(commitSha ?? "").trim();
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
      throw codedError("INVALID_COMMIT_SHA", `Invalid commit SHA: ${commitSha}`);
    }
    let fullSha;
    try {
      fullSha = git(this.root, ["rev-parse", "--verify", `${sha}^{commit}`]);
    } catch {
      throw codedError("COMMIT_NOT_FOUND", `Commit not found in active memory history: ${sha}`);
    }
    if (relPath) {
      const { clean, full } = this._resolveSafe(relPath);
      let content;
      try {
        content = git(this.root, ["show", `${fullSha}:${clean}`]);
      } catch {
        throw codedError("MEMORY_FILE_NOT_FOUND", `${clean} did not exist at commit ${fullSha.slice(0, 8)}`);
      }
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
      const normalized = ensureEndsNewline(content);
      writeFileSync(full, normalized, { mode: 0o600 });
      if (clean !== "INDEX.md") this._writeIndexFile();
      const { commitSha: revertCommitSha } = this._commit(`revert(memory): restore ${clean} to ${fullSha.slice(0, 8)}`);
      return { path: clean, commitSha: fullSha, revertCommitSha, content: normalized };
    }
    const tracked = git(this.root, ["ls-tree", "-r", "--name-only", fullSha]).split("\n").filter((p) => p.endsWith(".md"));
    const trackedSet = new Set(tracked);
    for (const file of this.listFiles()) {
      if (file.path !== "INDEX.md" && !trackedSet.has(file.path)) {
        const { full } = this._resolveSafe(file.path);
        if (existsSync(full)) unlinkSync(full);
      }
    }
    for (const filePath of tracked) {
      const { clean, full } = this._resolveSafe(filePath);
      const content = git(this.root, ["show", `${fullSha}:${clean}`]);
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
      writeFileSync(full, ensureEndsNewline(content), { mode: 0o600 });
    }
    this._writeIndexFile();
    const { commitSha: revertCommitSha } = this._commit(`revert(memory): restore active memory to ${fullSha.slice(0, 8)}`);
    return { path: null, commitSha: fullSha, revertCommitSha, content: this.index() };
  }

  search(query, { limit = 10 } = {}) {
    const raw = String(query ?? "").trim().toLowerCase();
    if (!raw) return [];
    const tokens = raw.split(/\s+/).filter((t) => t.length >= 2);
    const matches = [];
    for (const file of this.listFiles()) {
      if (file.path === "INDEX.md") continue;
      const { full } = this._resolveSafe(file.path);
      const content = readFileSync(full, "utf8");
      const lower = content.toLowerCase();
      let score = 0;
      if (lower.includes(raw)) score += 10;
      if (file.path.toLowerCase().includes(raw)) score += 6;
      for (const token of tokens) {
        if (lower.includes(token)) score += 2;
        if (file.path.toLowerCase().includes(token)) score += 1;
      }
      if (!score) continue;
      const hitLine = content.split(/\r?\n/).find((line) => {
        const l = line.toLowerCase();
        return l.includes(raw) || tokens.some((t) => l.includes(t));
      }) || file.summary;
      matches.push({
        path: file.path,
        category: file.category,
        summary: file.summary,
        excerpt: hitLine.trim().slice(0, 260),
        score,
      });
    }
    return matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit).map(({ score: _s, ...rest }) => rest);
  }

  forgetSync({ query = null, paths = [], hardErase = false, rationale = null } = {}) {
    const needle = query ? String(query).trim().toLowerCase() : "";
    const removedFiles = [];
    const editedFiles = [];

    for (const rel of paths ?? []) {
      const { clean, full } = this._resolveSafe(rel);
      if (clean === "INDEX.md") continue;
      if (existsSync(full)) {
        unlinkSync(full);
        removedFiles.push(clean);
      }
    }

    if (needle) {
      for (const file of this.listFiles()) {
        if (file.path === "INDEX.md") continue;
        const { full } = this._resolveSafe(file.path);
        const raw = readFileSync(full, "utf8");
        const lines = raw.split(/\r?\n/);
        const kept = lines.filter((line) => !line.toLowerCase().includes(needle));
        if (kept.length !== lines.length) {
          writeFileSync(full, ensureEndsNewline(kept.join("\n").trimEnd()), { mode: 0o600 });
          editedFiles.push(file.path);
        }
      }
    }

    this._writeIndexFile();
    let commitSha = this._headSha();

    if (hardErase && (removedFiles.length || editedFiles.length || needle)) {
      // Rewrite repo to a single clean orphan snapshot and expire reflogs so forgotten text cannot be recovered from git history.
      const branch = git(this.root, ["rev-parse", "--abbrev-ref", "HEAD"]) || "master";
      git(this.root, ["checkout", "--orphan", "__kenwise_erased__"]);
      git(this.root, ["add", "-A"]);
      git(this.root, ["commit", "-q", "-m", rationale || "forget: hard erase active memory history"]);
      git(this.root, ["branch", "-D", branch]);
      git(this.root, ["branch", "-m", branch]);
      try { git(this.root, ["reflog", "expire", "--expire=now", "--all"]); } catch {}
      try { rmSync(join(this.root, ".git", "logs"), { recursive: true, force: true }); } catch {}
      git(this.root, ["gc", "--prune=now", "-q"]);
      commitSha = this._headSha();
    } else if (this._hasChanges()) {
      commitSha = this._commit(rationale || `forget: erase "${query || paths.join(", ")}"`).commitSha;
    }

    return { removedFiles, editedFiles, hardErased: Boolean(hardErase), commitSha };
  }

  remember({ path = "user.md", entry, key = null, rationale = null } = {}) {
    const text = String(entry ?? "").trim();
    if (!text) throw codedError("INVALID_MEMORY_CONTENT", "remember requires a non-empty entry");
    const { clean, full } = this._resolveSafe(path);
    const existing = existsSync(full) ? readFileSync(full, "utf8") : `# ${clean.replace(/\.md$/, "")}\n\n`;
    const lines = existing.trimEnd().split(/\r?\n/);
    const bullet = key ? `- **${key}:** ${text}` : `- ${text}`;
    let replaced = false;
    if (key) {
      const prefix = `- **${key}:**`;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trimStart().startsWith(prefix)) {
          lines[i] = bullet;
          replaced = true;
          break;
        }
      }
    }
    if (!replaced) lines.push(bullet);
    return this.write(clean, `${lines.join("\n")}\n`, { rationale: rationale || `remember(${clean}): ${key || text.slice(0, 60)}` });
  }

  remind({ text, when = null, rationale = null } = {}) {
    const body = String(text ?? "").trim();
    if (!body) throw codedError("INVALID_MEMORY_CONTENT", "remind requires non-empty text");
    const line = when ? `[${String(when).trim()}] ${body}` : body;
    return this.remember({ path: "schedules.md", entry: line, rationale: rationale || `remind: ${body.slice(0, 60)}` });
  }

  async forget({ query = null, paths = [], hardErase = false, deepArchive = null, mediaRoot = null, rationale = null } = {}) {
    const base = this.forgetSync({ query, paths, hardErase, rationale });
    const needle = query ? String(query).trim() : "";

    let archiveResult = null;
    if (deepArchive && needle) {
      archiveResult = await deepArchive.erase({ query: needle });
      if (mediaRoot) {
        const safeMediaRoot = realpathSync(resolve(mediaRoot));
        const mediaPrefix = safeMediaRoot.endsWith(sep) ? safeMediaRoot : `${safeMediaRoot}${sep}`;
        for (const mediaPath of archiveResult.mediaPaths ?? []) {
          if (!mediaPath || !existsSync(mediaPath)) continue;
          const resolvedMedia = resolve(mediaPath);
          if (!resolvedMedia.startsWith(mediaPrefix)) continue;
          try {
            const stat = lstatSync(resolvedMedia);
            if (!stat.isSymbolicLink() && realpathSync(resolvedMedia).startsWith(mediaPrefix)) {
              rmSync(resolvedMedia, { force: true });
            }
          } catch {}
        }
      }
    }

    return { ...base, archive: archiveResult };
  }

  async getConsolidationWatermark(jobName = "active_memory_consolidate") {
    if (this.watermarkStore) return this.watermarkStore.getWatermark(jobName);
    return this._localWatermark;
  }

  async setConsolidationWatermark(watermark, jobName = "active_memory_consolidate") {
    if (this.watermarkStore) return this.watermarkStore.setWatermark(jobName, watermark);
    this._localWatermark = { jobName, ...watermark, updatedAt: new Date().toISOString() };
    return this._localWatermark;
  }

  async consolidate({ deepArchive = this.watermarkStore, applyEdits, jobName = "active_memory_consolidate", events: providedEvents = null, baseHashes = null } = {}) {
    if (!deepArchive) throw codedError("ARCHIVE_REQUIRED", "consolidate requires a deepArchive instance");
    if (typeof applyEdits !== "function") throw codedError("INVALID_CONSOLIDATOR", "consolidate requires an applyEdits function");
    const watermark = await deepArchive.getWatermark(jobName);
    const events = Array.isArray(providedEvents)
      ? providedEvents
      : await deepArchive.listEventsSince({ since: watermark?.lastEventTime ?? null });
    if (!events.length) return { processedEvents: 0, updatedFiles: [], skippedConflicts: [], watermark };

    const preHashes = baseHashes ?? this.snapshotHashes();
    const edits = (await applyEdits({ events, index: this.index(), activeMemory: this })) ?? [];
    const updatedFiles = [];
    const skippedConflicts = [];
    for (const edit of edits) {
      const { clean, full } = this._resolveSafe(edit.path);
      if (clean === "INDEX.md") continue;
      const expectedHash = preHashes.has(clean) ? preHashes.get(clean) : null;
      const currentHash = existsSync(full) ? hashContent(readFileSync(full, "utf8")) : null;
      if (currentHash !== expectedHash) {
        skippedConflicts.push(clean);
        continue;
      }
      if (edit.remove) {
        if (existsSync(full)) {
          unlinkSync(full);
          updatedFiles.push(clean);
        }
      } else {
        mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
        writeFileSync(full, ensureEndsNewline(edit.content), { mode: 0o600 });
        updatedFiles.push(clean);
      }
    }

    this._writeIndexFile();
    const { commitSha, changed } = this._commit(`consolidate: processed ${events.length} event(s)`);
    const last = events[events.length - 1];
    const nextWatermark = await deepArchive.setWatermark(jobName, { lastEventTime: last.createdAt, lastEventId: last.id });
    return { processedEvents: events.length, updatedFiles, skippedConflicts, commitSha, changed, watermark: nextWatermark };
  }
}
