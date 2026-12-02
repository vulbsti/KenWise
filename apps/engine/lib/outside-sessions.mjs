import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { codedError } from "./store.mjs";

const MAX_TEXT = 32_000;

function readClaudeCode(lines) {
  let project = null;
  let sourceSessionId = null;
  const said = [];
  let used = [];
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== "object") continue;
    if (!project && typeof row.cwd === "string") project = row.cwd;
    if (!sourceSessionId && typeof row.sessionId === "string") sourceSessionId = row.sessionId;
    if ((row.type !== "user" && row.type !== "assistant") || typeof row.uuid !== "string") continue;
    if (row.isMeta || row.isSidechain || row.isCompactSummary) continue;
    const content = row.message?.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    const text = blocks.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text.trim()).filter(Boolean).join("\n\n");
    if (text) {
      const names = [...new Set(used)];
      const note = row.type === "assistant" && names.length ? `[after using ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more tools` : ""}] ` : "";
      said.push({ id: row.uuid, role: row.type, text: note + text, at: row.timestamp });
      used = [];
    }
    if (row.type === "assistant") used.push(...blocks.filter((block) => block?.type === "tool_use" && typeof block.name === "string").map((block) => block.name));
  }
  return { project, sourceSessionId, said };
}

const READERS = {
  "claude-code": { name: "Claude Code", read: readClaudeCode }
};

export const toolName = (tool) => READERS[tool]?.name ?? tool;

function sessionFiles(dir, depth = 0) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = entries.filter((entry) => entry.isFile() && extname(entry.name) === ".jsonl").map((entry) => entry.name);
  const folders = depth < 6 ? entries.filter((entry) => entry.isDirectory() && !files.includes(`${entry.name}.jsonl`)) : [];
  return [...files.map((name) => join(dir, name)), ...folders.flatMap((entry) => sessionFiles(join(dir, entry.name), depth + 1))];
}

function newLines(file, from, size) {
  const buffer = Buffer.alloc(size - from);
  const fd = openSync(file, "r");
  try { readSync(fd, buffer, 0, buffer.length, from); } finally { closeSync(fd); }
  const end = buffer.lastIndexOf(10) + 1;
  return { lines: buffer.subarray(0, end).toString("utf8").split("\n"), readTo: from + end };
}

function importFile(store, tool, reader, file) {
  const { db } = store;
  const known = db.prepare("SELECT * FROM outside_sessions WHERE tool = ? AND path = ?").get(tool, file);
  const size = statSync(file).size;
  const from = known && known.read_to <= size ? known.read_to : 0;
  const { lines, readTo } = newLines(file, from, size);
  const { project, sourceSessionId, said } = reader.read(lines);
  return store.tx(() => {
    const sessionId = known?.session_id ?? randomUUID();
    const at = store.now();
    if (!known) {
      db.prepare("INSERT INTO outside_sessions (session_id, tool, path, project, source_session_id, imported_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionId, tool, file, project ?? basename(dirname(file)), sourceSessionId, at);
    }
    const seen = db.prepare("SELECT 1 FROM outside_messages m JOIN outside_sessions s ON s.session_id = m.session_id WHERE m.source_id = ? AND s.tool = ?");
    const insert = db.prepare("INSERT INTO outside_messages (message_id, session_id, source_id, seq, role, content, at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    let seq = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM outside_messages WHERE session_id = ?").get(sessionId).seq;
    let added = 0;
    for (const { id, role, text, at: time } of said) {
      if (seen.get(id, tool)) continue;
      const when = typeof time === "string" && !Number.isNaN(Date.parse(time)) ? new Date(time).toISOString() : at;
      insert.run(randomUUID(), sessionId, id, ++seq, role, text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}… [cut]` : text, when);
      added++;
    }
    db.prepare("UPDATE outside_sessions SET read_to = ?, imported_at = ? WHERE session_id = ?").run(readTo, at, sessionId);
    if (added) store.event({ type: "imported", data: { session: sessionId, tool, added } });
    const row = db.prepare("SELECT project FROM outside_sessions WHERE session_id = ?").get(sessionId);
    return { session: sessionId, path: file, project: row.project, added };
  });
}

export function importSessions(store, { source, path }) {
  const reader = READERS[source];
  if (!reader) throw Object.assign(codedError("UNKNOWN_SOURCE", `EV cannot import from "${source}"; it knows ${Object.keys(READERS).join(", ")}`), { statusCode: 400 });
  if (typeof path !== "string" || !isAbsolute(path)) throw Object.assign(codedError("INVALID_PATH", "path must be an absolute path on this machine"), { statusCode: 400 });
  let stat;
  try { stat = statSync(path); } catch { throw Object.assign(codedError("INVALID_PATH", `Nothing is at ${path}`), { statusCode: 400 }); }
  const files = stat.isDirectory() ? sessionFiles(path) : [path];
  const sessions = files.map((file) => importFile(store, source, reader, file));
  return { source, sessions, added: sessions.reduce((sum, session) => sum + session.added, 0) };
}
