import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { ensurePrivateDirectorySync, secureDatabaseFilesSync } from "./file-permissions.mjs";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA secure_delete = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);

-- The person's own settings that follow them across devices (the page's look).
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, at TEXT NOT NULL);

-- One line per thing that happened, in order. Never edited, except that erase blanks data_json.
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  conversation_id TEXT,
  work_id TEXT,
  message_id TEXT,
  responsibility_id TEXT,
  data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_work ON events (work_id, seq);
CREATE INDEX IF NOT EXISTS events_message ON events (message_id);
CREATE INDEX IF NOT EXISTS events_type ON events (type, seq);
CREATE INDEX IF NOT EXISTS events_responsibility ON events (responsibility_id, seq);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  client_message_id TEXT UNIQUE,
  reply_to TEXT REFERENCES messages(message_id),
  intent_json TEXT,
  at TEXT NOT NULL,
  UNIQUE (conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS messages_reply ON messages (reply_to);

-- The pieces of work a message is about: one message can start two, tell a
-- third something and stop a fourth. how: started, told, stopped, reports.
CREATE TABLE IF NOT EXISTS message_work (
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  work_id TEXT NOT NULL,
  how TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (message_id, work_id)
);
CREATE INDEX IF NOT EXISTS message_work_work ON message_work (work_id);

-- One inbox per conversation: whatever needs EV's attention, saved on arrival
-- and handled in order. handled_at is set in the transaction that records
-- what EV did about it, so an item is handled exactly once across a crash.
CREATE TABLE IF NOT EXISTS inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  message_id TEXT REFERENCES messages(message_id),
  at TEXT NOT NULL,
  handled_at TEXT
);
CREATE INDEX IF NOT EXISTS inbox_waiting ON inbox (conversation_id, seq) WHERE handled_at IS NULL;

CREATE TABLE IF NOT EXISTS work (
  work_id TEXT PRIMARY KEY,
  conversation_id TEXT,
  parent_id TEXT,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_id TEXT,
  fencing_token TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  worker_id TEXT,
  run_id TEXT,
  started_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS work_parent ON work (parent_id);

-- Each result a piece of work delivered, and the files that came with it (bytes under files/).
CREATE TABLE IF NOT EXISTS results (
  result_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work(work_id),
  run_id TEXT,
  result_json TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS results_work ON results (work_id, at);
CREATE TABLE IF NOT EXISTS files (
  file_id TEXT PRIMARY KEY,
  result_id TEXT NOT NULL REFERENCES results(result_id),
  work_id TEXT NOT NULL REFERENCES work(work_id),
  title TEXT,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_result ON files (result_id);

-- One row per execution of an agent: when it started, its last sign of
-- progress, and how it ended. A row without ended_at after a crash names the
-- process (and container) EV must stop before the work goes on.
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES work(work_id),
  started_at TEXT NOT NULL,
  progress_at TEXT NOT NULL,
  pid INTEGER,
  container TEXT,
  ended_at TEXT,
  ended TEXT
);
CREATE INDEX IF NOT EXISTS runs_live ON runs (work_id) WHERE ended_at IS NULL;

-- Memory: a statement and its versions, resting on sources (an event's id, or a manual entry).
CREATE TABLE IF NOT EXISTS memory_sources (
  source_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_claims (
  claim_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  current_revision_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_revisions (
  revision_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL REFERENCES memory_claims(claim_id),
  revision_number INTEGER NOT NULL,
  value_json TEXT NOT NULL,
  confidence REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'candidate', 'disputed', 'retired')),
  author_type TEXT NOT NULL,
  supersedes_revision_id TEXT REFERENCES memory_revisions(revision_id),
  memory_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  valid_from TEXT,
  valid_until TEXT,
  expires_at TEXT,
  review_after TEXT,
  UNIQUE (claim_id, revision_number)
);
CREATE TABLE IF NOT EXISTS memory_revision_sources (
  revision_id TEXT NOT NULL REFERENCES memory_revisions(revision_id),
  source_id TEXT NOT NULL REFERENCES memory_sources(source_id),
  PRIMARY KEY (revision_id, source_id)
);
CREATE TABLE IF NOT EXISTS memory_tombstones (
  tombstone_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('claim', 'source')),
  target_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('stop_use', 'erase')),
  scope TEXT,
  expires_at TEXT,
  erase_epoch INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_links (
  from_claim_id TEXT NOT NULL REFERENCES memory_claims(claim_id),
  to_claim_id TEXT NOT NULL REFERENCES memory_claims(claim_id),
  link_type TEXT NOT NULL CHECK (link_type IN ('contradicts')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (from_claim_id, to_claim_id, link_type)
);
-- What was going on when a memory was seen, once per piece of evidence: a
-- preference is never stored alone, so nothing downstream can read it as a
-- rule. Erasing the evidence (an event) or the memory deletes it.
CREATE TABLE IF NOT EXISTS memory_situations (
  claim_id TEXT NOT NULL REFERENCES memory_claims(claim_id),
  source_id TEXT NOT NULL REFERENCES memory_sources(source_id),
  situation TEXT NOT NULL,
  PRIMARY KEY (claim_id, source_id)
);
CREATE INDEX IF NOT EXISTS memory_situations_source ON memory_situations (source_id);
-- The portrait: a few sentences in EV's words about who the person is, each
-- resting on evidence (ref: memory:<claim id>, or event:<event id> for a
-- reaction). A version is the whole portrait as written at one time; every
-- earlier one is kept. A line keeps its id across versions, so a sentence can
-- be followed through its rewrites. revision is the memory's revision when
-- the line was written. Erasing evidence blanks every line that rests on it.
CREATE TABLE IF NOT EXISTS portrait_versions (
  version_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  why TEXT NOT NULL,
  question TEXT,
  options_json TEXT,
  memory_revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS portrait_lines (
  version_id TEXT NOT NULL REFERENCES portrait_versions(version_id),
  line_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  text TEXT,
  why TEXT,
  written_at TEXT NOT NULL,
  PRIMARY KEY (version_id, line_id)
);
CREATE TABLE IF NOT EXISTS portrait_evidence (
  version_id TEXT NOT NULL REFERENCES portrait_versions(version_id),
  line_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  PRIMARY KEY (version_id, line_id, ref)
);
CREATE INDEX IF NOT EXISTS portrait_evidence_ref ON portrait_evidence (ref);
CREATE TABLE IF NOT EXISTS memory_context_manifests (
  manifest_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  task_id TEXT,
  conversation_id TEXT,
  scope TEXT NOT NULL,
  memory_revision INTEGER NOT NULL,
  erase_epoch INTEGER NOT NULL,
  source_ids_json TEXT NOT NULL,
  claim_revision_ids_json TEXT NOT NULL,
  excluded_scopes_json TEXT NOT NULL,
  token_budget INTEGER NOT NULL,
  built_at TEXT NOT NULL
);
-- The dated history: one line per period, in the learner's words (summary),
-- resting on the events it summarises. A line starts as one conversation's
-- day and folds into a day, a week, then a month as it ages. Erase follows
-- history_events from an event to every line that rests on it.
CREATE TABLE IF NOT EXISTS history_lines (
  line_id TEXT PRIMARY KEY,
  period TEXT NOT NULL CHECK (period IN ('day', 'week', 'month')),
  starts_at TEXT NOT NULL,
  conversation_id TEXT,
  label TEXT NOT NULL,
  summary TEXT,
  rewrite INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history_events (
  line_id TEXT NOT NULL REFERENCES history_lines(line_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES events(event_id),
  PRIMARY KEY (line_id, event_id)
);
CREATE INDEX IF NOT EXISTS history_events_event ON history_events (event_id);

-- Which events the learner has read.
CREATE TABLE IF NOT EXISTS learning (
  event_id TEXT PRIMARY KEY REFERENCES events(event_id),
  analysed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS outside_sessions (
  session_id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  path TEXT NOT NULL,
  project TEXT,
  source_session_id TEXT,
  read_to INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL,
  UNIQUE (tool, path)
);
CREATE TABLE IF NOT EXISTS outside_messages (
  message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES outside_sessions(session_id),
  source_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (session_id, source_id),
  UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS outside_messages_source ON outside_messages (source_id);

-- Threads of work: groups over the one conversation, so what belongs to the
-- same work can be read together across days. A thread is a view: nothing is
-- moved out of the conversation. A thread merged into another keeps its id
-- (merged_into), so a link to it still opens what it became.
CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  card TEXT,
  quiet INTEGER NOT NULL DEFAULT 0,
  merged_into TEXT REFERENCES threads(thread_id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Which thread an item is in. An item is the person's message
-- (message:<id>), a piece of work (work:<id>) or an imported session
-- (import:<id>); it may sit in two threads, or in none ("not grouped yet").
-- by: inherited (code followed a link), filer, grouper, person.
CREATE TABLE IF NOT EXISTS thread_links (
  item TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(thread_id),
  by TEXT NOT NULL CHECK (by IN ('inherited', 'filer', 'grouper', 'person')),
  sure REAL,
  at TEXT NOT NULL,
  PRIMARY KEY (item, thread_id)
);
CREATE INDEX IF NOT EXISTS thread_links_thread ON thread_links (thread_id);
-- What filing has done with each item: the filer's one-line gist, when it was
-- filed, failed attempts, and whether the person placed it (pinned: nothing
-- but the person moves it again).
CREATE TABLE IF NOT EXISTS filing (
  item TEXT PRIMARY KEY,
  gist TEXT,
  filed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  pinned INTEGER NOT NULL DEFAULT 0
);
-- Each organise run, and what the threads and links were before it, so the
-- latest one can be undone as a whole. summary is written by code.
CREATE TABLE IF NOT EXISTS regroups (
  regroup_id TEXT PRIMARY KEY,
  why TEXT NOT NULL,
  at TEXT NOT NULL,
  summary TEXT NOT NULL,
  undone_at TEXT
);
CREATE TABLE IF NOT EXISTS regroup_threads (
  regroup_id TEXT NOT NULL REFERENCES regroups(regroup_id),
  thread_id TEXT NOT NULL,
  existed INTEGER NOT NULL,
  name TEXT,
  card TEXT,
  quiet INTEGER,
  merged_into TEXT,
  PRIMARY KEY (regroup_id, thread_id)
);
-- The person took an item out of a thread ("not this thread"). No model or code puts it back there; it may go anywhere else.
CREATE TABLE IF NOT EXISTS thread_out (
  item TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (item, thread_id)
);
CREATE TABLE IF NOT EXISTS regroup_links (
  regroup_id TEXT NOT NULL REFERENCES regroups(regroup_id),
  item TEXT NOT NULL,
  links_json TEXT NOT NULL,
  PRIMARY KEY (regroup_id, item)
);

CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  archetype TEXT NOT NULL CHECK (archetype IN ('openclaw_disposable', 'openclaw_specialist', 'external_a2a', 'external_webhook')),
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'paused', 'retiring')),
  description TEXT NOT NULL DEFAULT '',
  node_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  active_run_id TEXT,
  active_run_version INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_evolutions (
  evolution_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'applied', 'reverted')),
  rationale TEXT NOT NULL,
  files_json TEXT NOT NULL,
  commit_sha TEXT,
  version_after INTEGER,
  created_at TEXT NOT NULL,
  applied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_evolutions_agent ON agent_evolutions (agent_id, status, created_at);

-- One full-text index over what EV holds: every message, every piece of work
-- (its title and brief), every result, every version of every memory, every
-- imported message, every line of the dated history.
-- Triggers keep it in step with the records, so whatever changes or erases a
-- record changes or erases its entry too; secure-delete makes FTS5 drop the
-- old terms instead of leaving them in its segments.
CREATE TABLE IF NOT EXISTS search_refs (
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  conversation_id TEXT,
  at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5 (body, tokenize = 'porter unicode61');
INSERT INTO search_index (search_index, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER IF NOT EXISTS index_message AFTER INSERT ON messages BEGIN
  INSERT INTO search_refs (ref, conversation_id, at) VALUES ('message:' || new.message_id, new.conversation_id, new.at);
  INSERT INTO search_index (rowid, body) VALUES (last_insert_rowid(), new.content);
END;
CREATE TRIGGER IF NOT EXISTS reindex_message AFTER UPDATE OF content ON messages BEGIN
  DELETE FROM search_index WHERE rowid = (SELECT id FROM search_refs WHERE ref = 'message:' || new.message_id);
  INSERT INTO search_index (rowid, body) SELECT id, new.content FROM search_refs WHERE ref = 'message:' || new.message_id AND new.content <> '[forgotten]';
END;
CREATE TRIGGER IF NOT EXISTS index_outside_message AFTER INSERT ON outside_messages BEGIN
  INSERT INTO search_refs (ref, conversation_id, at) VALUES ('session:' || new.message_id, NULL, new.at);
  INSERT INTO search_index (rowid, body) VALUES (last_insert_rowid(), new.content);
END;
CREATE TRIGGER IF NOT EXISTS reindex_outside_message AFTER UPDATE OF content ON outside_messages BEGIN
  DELETE FROM search_index WHERE rowid = (SELECT id FROM search_refs WHERE ref = 'session:' || new.message_id);
  INSERT INTO search_index (rowid, body) SELECT id, new.content FROM search_refs WHERE ref = 'session:' || new.message_id AND new.content <> '[forgotten]';
END;
CREATE TRIGGER IF NOT EXISTS index_work AFTER INSERT ON work BEGIN
  INSERT INTO search_refs (ref, conversation_id, at) VALUES ('work:' || new.work_id, new.conversation_id, new.created_at);
  INSERT INTO search_index (rowid, body) VALUES (last_insert_rowid(), concat_ws(char(10), json_extract(new.input_json, '$.metadata.title'), json_extract(new.input_json, '$.metadata.sourceRequest')));
END;
-- A piece of work renamed or rebriefed is found by its new words.
CREATE TRIGGER IF NOT EXISTS reindex_work AFTER UPDATE OF input_json ON work
WHEN json_extract(new.input_json, '$.metadata.title') IS NOT json_extract(old.input_json, '$.metadata.title')
  OR json_extract(new.input_json, '$.metadata.sourceRequest') IS NOT json_extract(old.input_json, '$.metadata.sourceRequest') BEGIN
  DELETE FROM search_index WHERE rowid = (SELECT id FROM search_refs WHERE ref = 'work:' || new.work_id);
  INSERT INTO search_index (rowid, body) SELECT id, concat_ws(char(10), json_extract(new.input_json, '$.metadata.title'), json_extract(new.input_json, '$.metadata.sourceRequest')) FROM search_refs WHERE ref = 'work:' || new.work_id;
END;
CREATE TRIGGER IF NOT EXISTS index_result AFTER INSERT ON results BEGIN
  INSERT INTO search_refs (ref, conversation_id, at) VALUES ('result:' || new.result_id, (SELECT conversation_id FROM work WHERE work_id = new.work_id), new.at);
  INSERT INTO search_index (rowid, body) VALUES (last_insert_rowid(), concat_ws(char(10), (SELECT json_extract(input_json, '$.metadata.title') FROM work WHERE work_id = new.work_id), json_extract(new.result_json, '$.text')));
END;
CREATE TRIGGER IF NOT EXISTS index_memory AFTER INSERT ON memory_revisions BEGIN
  INSERT INTO search_refs (ref, conversation_id, at) VALUES ('memory:' || new.revision_id, NULL, new.created_at);
  INSERT INTO search_index (rowid, body) VALUES (last_insert_rowid(), CASE json_type(new.value_json) WHEN 'text' THEN json_extract(new.value_json, '$') WHEN 'object' THEN json_extract(new.value_json, '$.text') END);
END;
CREATE TRIGGER IF NOT EXISTS reindex_memory AFTER UPDATE OF value_json ON memory_revisions BEGIN
  DELETE FROM search_index WHERE rowid = (SELECT id FROM search_refs WHERE ref = 'memory:' || new.revision_id);
  INSERT INTO search_index (rowid, body) SELECT id, CASE json_type(new.value_json) WHEN 'text' THEN json_extract(new.value_json, '$') WHEN 'object' THEN json_extract(new.value_json, '$.text') END FROM search_refs WHERE ref = 'memory:' || new.revision_id;
END;
-- A history line is found by its words and by its dates ("October 2026").
CREATE TRIGGER IF NOT EXISTS index_history AFTER INSERT ON history_lines BEGIN
  INSERT INTO search_refs (ref, conversation_id, at) VALUES ('history:' || new.line_id, new.conversation_id, new.starts_at);
  INSERT INTO search_index (rowid, body) VALUES (last_insert_rowid(), concat_ws(char(10), new.label, new.summary));
END;
CREATE TRIGGER IF NOT EXISTS reindex_history AFTER UPDATE OF label, summary ON history_lines BEGIN
  DELETE FROM search_index WHERE rowid = (SELECT id FROM search_refs WHERE ref = 'history:' || new.line_id);
  INSERT INTO search_index (rowid, body) SELECT id, concat_ws(char(10), new.label, new.summary) FROM search_refs WHERE ref = 'history:' || new.line_id;
END;
CREATE TRIGGER IF NOT EXISTS unindex_history AFTER DELETE ON history_lines BEGIN
  DELETE FROM search_index WHERE rowid = (SELECT id FROM search_refs WHERE ref = 'history:' || old.line_id);
  DELETE FROM search_refs WHERE ref = 'history:' || old.line_id;
END;

-- Tier 1 approval cards (TLA+ ApprovalSafety enforced via CHECK constraints).
CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  run_id TEXT,
  agent_id TEXT,
  tier TEXT NOT NULL CHECK (tier IN ('tier1_confirm', 'tier2_standing')),
  kind TEXT NOT NULL DEFAULT 'external_action',
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'dismissed', 'expired')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  target_path TEXT,
  preview_diff TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  executed_count INTEGER NOT NULL DEFAULT 0 CHECK (executed_count >= 0 AND executed_count <= 1),
  execution_result_json TEXT,
  decision_note TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  CHECK (executed_count = 0 OR status = 'approved')
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status, created_at);

-- Tier 2 Scoped Standing Mandates (recurring scoped permissions with rate/spend caps & audit trail).
CREATE TABLE IF NOT EXISTS standing_mandates (
  mandate_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('file_patch', 'node_file_patch', 'external_action', '*')),
  agent_id TEXT,
  scope_prefix TEXT,
  max_runs_per_window INTEGER NOT NULL DEFAULT 10 CHECK (max_runs_per_window >= 1),
  window_ms INTEGER NOT NULL DEFAULT 3600000 CHECK (window_ms >= 1000),
  max_spend_usd REAL CHECK (max_spend_usd IS NULL OR max_spend_usd >= 0),
  spent_usd REAL NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS standing_mandates_status ON standing_mandates (status, kind);

CREATE TABLE IF NOT EXISTS mandate_audit_log (
  audit_id TEXT PRIMARY KEY,
  mandate_id TEXT NOT NULL REFERENCES standing_mandates(mandate_id),
  approval_id TEXT,
  agent_id TEXT,
  kind TEXT NOT NULL,
  target_path TEXT,
  spend_usd REAL NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mandate_audit_mandate_at ON mandate_audit_log (mandate_id, at DESC);

-- Paired execution nodes and routed node tasks (TLA+ NoRunningOnOfflineNode & TaskAtMostOnce).
CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('dedicated', 'personal_sandbox')),
  token_hash TEXT NOT NULL,
  online INTEGER NOT NULL DEFAULT 0 CHECK (online IN (0, 1)),
  protocol_version TEXT NOT NULL DEFAULT '1.0.0',
  hostname TEXT,
  platform TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  granted_folders_json TEXT NOT NULL DEFAULT '[]',
  heartbeat_ttl_ms INTEGER NOT NULL DEFAULT 30000,
  last_seen_at TEXT NOT NULL,
  paired_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_tasks (
  task_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(node_id),
  agent_id TEXT NOT NULL,
  run_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'paused_offline', 'completed', 'failed')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  exec_count INTEGER NOT NULL DEFAULT 0 CHECK (exec_count >= 0 AND exec_count <= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS node_tasks_node_status ON node_tasks (node_id, status);

-- One-time client pairing codes and revocable per-device client tokens.
CREATE TABLE IF NOT EXISTS client_pair_codes (
  code_id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  server_url TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  client_id TEXT
);

CREATE TABLE IF NOT EXISTS paired_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS paired_clients_active ON paired_clients (revoked_at);

-- Proactive schedules & execution history.
CREATE TABLE IF NOT EXISTS schedules (
  schedule_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('morning_brief', 'reminder', 'routine', 'consolidation')),
  cron TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  agent_id TEXT,
  project_id TEXT,
  conversation_id TEXT NOT NULL DEFAULT 'default',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  one_shot INTEGER NOT NULL DEFAULT 0 CHECK (one_shot IN (0, 1)),
  run_at TEXT,
  last_run_at TEXT,
  next_run_at TEXT,
  last_outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_next_run ON schedules (enabled, next_run_at);

CREATE TABLE IF NOT EXISTS schedule_runs (
  run_id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(schedule_id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'ignored')),
  triage TEXT CHECK (triage IN ('ignore', 'note', 'prep', 'nudge') OR triage IS NULL),
  summary TEXT,
  error TEXT,
  action_card_id TEXT,
  work_id TEXT
);
CREATE INDEX IF NOT EXISTS schedule_runs_schedule ON schedule_runs (schedule_id, started_at DESC);

-- Explicit user projects binding folder, Active Memory file, specialist, and conversation.
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  folder_path TEXT,
  memory_path TEXT NOT NULL,
  specialist_id TEXT,
  conversation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_updated ON projects (updated_at DESC);

-- Durable archive delivery outbox: survives engine restarts and retries cleanly instead of dropping ops.
CREATE TABLE IF NOT EXISTS archive_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_type TEXT NOT NULL CHECK (op_type IN ('event', 'item')),
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);

-- Durable forget tombstones: stores ONLY source IDs and SHA-256 digests (never forgotten plaintext).
CREATE TABLE IF NOT EXISTS forget_tombstones (
  kind TEXT NOT NULL CHECK (kind IN ('source_id', 'token_hash')),
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, value)
);

-- Multimodal attachments stored privately on disk and indexed into DeepArchive.
CREATE TABLE IF NOT EXISTS attachments (
  attachment_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL DEFAULT 'default',
  message_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  media_path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'audio', 'video', 'file')),
  archive_item_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_conv ON attachments (conversation_id, created_at DESC);

-- Proactive action cards pushed to desktop/mobile for 1-click accept/dismiss.
CREATE TABLE IF NOT EXISTS action_cards (
  card_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL DEFAULT 'default',
  schedule_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'nudge',
  action_label TEXT NOT NULL DEFAULT 'Accept',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed')),
  decision_note TEXT,
  execution_result_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS action_cards_status ON action_cards (status, created_at DESC);
`;

export const ERASED_TEXT = "[forgotten]";
export const FORGOTTEN_NAME = "Untitled (being renamed)";
export const MARK = ["\u0002", "\u0003"];
const ERASED_DATA = JSON.stringify({ erased: true });

export function codedError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

export function parse(text, fallback = null) {
  return text === null || text === undefined ? fallback : JSON.parse(text);
}

function mapEvent(row) {
  return { eventId: row.event_id, seq: row.seq, type: row.type, at: row.at, conversationId: row.conversation_id, workId: row.work_id, messageId: row.message_id, responsibilityId: row.responsibility_id, data: parse(row.data_json, {}) };
}

function mapMessage(row, work = []) {
  if (!row) return null;
  return {
    messageId: row.message_id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    clientMessageId: row.client_message_id,
    replyTo: row.reply_to,
    taskId: work[0]?.taskId ?? null,
    work,
    intent: parse(row.intent_json),
    sequence: row.seq,
    createdAt: row.at
  };
}

export function openStore({ path = ":memory:" } = {}) {
  const onDisk = path !== ":memory:";
  if (onDisk) ensurePrivateDirectorySync(dirname(path));
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const nodeCols = new Set(db.prepare("PRAGMA table_info(nodes)").all().map((col) => col.name));
  if (!nodeCols.has("capabilities_json")) db.exec("ALTER TABLE nodes ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]'");
  if (!nodeCols.has("granted_folders_json")) db.exec("ALTER TABLE nodes ADD COLUMN granted_folders_json TEXT NOT NULL DEFAULT '[]'");
  if (onDisk) secureDatabaseFilesSync(path);
  let depth = 0;
  let scrubAfterCommit = false;
  let wrote = false;
  const listeners = new Set();
  function changed() {
    wrote = false;
    for (const listener of listeners) { try { listener(); } catch {  } }
  }

  function tx(fn) {
    if (depth) {
      const name = `s${depth++}`;
      db.exec(`SAVEPOINT ${name}`);
      try { const result = fn(); db.exec(`RELEASE ${name}`); return result; }
      catch (error) { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); throw error; }
      finally { depth--; }
    }
    db.exec("BEGIN IMMEDIATE");
    depth = 1;
    let result;
    try { result = fn(); db.exec("COMMIT"); }
    catch (error) {
      scrubAfterCommit = false;
      wrote = false;
      try { db.exec("ROLLBACK"); } catch {  }
      throw error;
    } finally { depth = 0; }
    if (scrubAfterCommit) {
      scrubAfterCommit = false;
      if (onDisk) {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        try { db.exec("VACUUM"); } catch {}
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
    }
    if (wrote) changed();
    return result;
  }

  const now = () => new Date().toISOString();

  function counter(key) {
    return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? 0;
  }

  function bump(key) {
    db.prepare("INSERT INTO meta (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1").run(key);
    return counter(key);
  }

  function event({ type, conversationId = null, workId = null, messageId = null, responsibilityId = null, data = {} }) {
    const eventId = randomUUID();
    const at = now();
    const { lastInsertRowid } = db.prepare("INSERT INTO events (event_id, type, at, conversation_id, work_id, message_id, responsibility_id, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(eventId, type, at, conversationId, workId, messageId, responsibilityId, JSON.stringify(data ?? {}));
    if (depth) wrote = true; else changed();
    return { eventId, seq: Number(lastInsertRowid), at };
  }

  function setting(key) {
    return parse(db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key)?.value_json);
  }

  function saveSetting(key, value) {
    return tx(() => {
      db.prepare("INSERT INTO settings (key, value_json, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, at = excluded.at").run(key, JSON.stringify(value), now());
      event({ type: "setting", data: { key } });
    });
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function lastSeq() {
    return db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get().seq;
  }

  function eventsAfter(after, limit = 500) {
    return db.prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?").all(after, limit).map(mapEvent);
  }

  function events({ workId, responsibilityId, except = [] }) {
    const [column, value] = workId ? ["work_id", workId] : ["responsibility_id", responsibilityId];
    const skip = except.length ? ` AND type NOT IN (${except.map(() => "?").join(", ")})` : "";
    return db.prepare(`SELECT * FROM events WHERE ${column} = ?${skip} ORDER BY seq`).all(value, ...except).map(mapEvent);
  }

  function getEvent(eventId) {
    const row = db.prepare("SELECT * FROM events WHERE event_id = ?").get(eventId);
    return row ? mapEvent(row) : null;
  }

  function workOf(messageId) {
    return db.prepare("SELECT work_id, how FROM message_work WHERE message_id = ? ORDER BY at, rowid").all(messageId).map((row) => ({ taskId: row.work_id, how: row.how }));
  }
  const message = (row) => row ? mapMessage(row, workOf(row.message_id)) : null;
  const messageById = (messageId) => message(db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId));

  function link(messageId, work) {
    for (const { workId, how } of work) if (workId) db.prepare("INSERT OR IGNORE INTO message_work (message_id, work_id, how, at) VALUES (?, ?, ?, ?)").run(messageId, workId, how, Date.now());
  }

  function nextSeq(conversationId) {
    return db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE conversation_id = ?").get(conversationId).seq;
  }

  function insertMessage({ conversationId, role, content, clientMessageId = null, replyTo = null, work = [], intent = null }) {
    const messageId = randomUUID();
    db.prepare("INSERT INTO messages (message_id, conversation_id, seq, role, content, client_message_id, reply_to, intent_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(messageId, conversationId, nextSeq(conversationId), role, content, clientMessageId, replyTo, intent === null ? null : JSON.stringify(intent), now());
    link(messageId, work);
    return messageId;
  }

  function getTurn(messageId) {
    const user = db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId);
    if (!user) return null;
    const reply = db.prepare("SELECT * FROM messages WHERE reply_to = ?").get(messageId);
    const userMessage = message(user);
    return { userMessage, assistantMessage: message(reply), intent: userMessage.intent, work: userMessage.work };
  }

  function mapItem(row) {
    if (!row) return null;
    return { itemId: row.item_id, conversationId: row.conversation_id, kind: row.kind, at: row.at, message: messageById(row.message_id) };
  }

  function receive({ conversationId, clientMessageId, text }) {
    return tx(() => {
      const existing = db.prepare("SELECT * FROM messages WHERE client_message_id = ? AND role = 'user'").get(clientMessageId);
      if (existing) return { message: message(existing), replayed: true };
      const messageId = insertMessage({ conversationId, role: "user", content: text, clientMessageId });
      db.prepare("INSERT INTO inbox (item_id, conversation_id, kind, message_id, at) VALUES (?, ?, 'message', ?, ?)").run(randomUUID(), conversationId, messageId, now());
      event({ type: "received", conversationId, messageId });
      return { message: messageById(messageId), replayed: false };
    });
  }

  function toAgent({ conversationId, clientMessageId, text, workId }) {
    return tx(() => {
      const id = `pane:${clientMessageId}`;
      const existing = db.prepare("SELECT * FROM messages WHERE client_message_id = ?").get(id);
      if (existing) return { message: message(existing), replayed: true };
      const messageId = insertMessage({ conversationId, role: "user", content: text, clientMessageId: id, work: [{ workId, how: "told" }] });
      event({ type: "to_agent", conversationId, workId, messageId });
      return { message: messageById(messageId), replayed: false };
    });
  }

  function nextItem(conversationId) {
    return mapItem(db.prepare("SELECT * FROM inbox WHERE conversation_id = ? AND handled_at IS NULL ORDER BY seq LIMIT 1").get(conversationId));
  }

  function waitingConversations() {
    return db.prepare("SELECT DISTINCT conversation_id FROM inbox WHERE handled_at IS NULL").all().map((row) => row.conversation_id);
  }

  function handled(itemId, { reply = null, work = [], intent = null, data = {} } = {}) {
    return tx(() => {
      const row = db.prepare("SELECT * FROM inbox WHERE item_id = ?").get(itemId);
      if (!row) throw codedError("ITEM_NOT_FOUND", `Unknown inbox item: ${itemId}`);
      if (row.handled_at) throw codedError("ITEM_HANDLED", `Inbox item ${itemId} was already handled`);
      db.prepare("UPDATE inbox SET handled_at = ? WHERE item_id = ?").run(now(), itemId);
      if (row.message_id) {
        db.prepare("UPDATE messages SET intent_json = ? WHERE message_id = ?").run(intent === null ? null : JSON.stringify(intent), row.message_id);
        link(row.message_id, work);
      }
      if (reply) insertMessage({ conversationId: row.conversation_id, role: "assistant", content: reply, replyTo: row.message_id, work });
      const { eventId } = event({ type: "turn", conversationId: row.conversation_id, workId: work[0]?.workId ?? null, messageId: row.message_id, data });
      return { eventId };
    });
  }

  function recordUpdate({ conversationId, key, content, workId = null }) {
    const clientMessageId = `update:${key}`;
    return tx(() => {
      const existing = db.prepare("SELECT * FROM messages WHERE client_message_id = ?").get(clientMessageId);
      if (existing) return { ...message(existing), replayed: true };
      const messageId = insertMessage({ conversationId, role: "assistant", content, clientMessageId, work: [{ workId, how: "reports" }] });
      event({ type: "update", conversationId, workId, messageId });
      return { ...messageById(messageId), replayed: false };
    });
  }

  function listMessages(conversationId) {
    return db.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq").all(conversationId).map(message);
  }

  function messagesBefore(conversationId, before = Number.MAX_SAFE_INTEGER, limit = 100) {
    return db.prepare("SELECT * FROM messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(conversationId, before, limit).reverse().map(message);
  }

  function messagesByIds(ids) {
    return ids.map(messageById).filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sequence - b.sequence);
  }

  function messageWithReplies(messageId) {
    return db.prepare("SELECT * FROM messages WHERE message_id = ? OR reply_to = ? ORDER BY seq").all(messageId, messageId).map(message);
  }

  function listTurns(conversationId, { before = Number.MAX_SAFE_INTEGER } = {}) {
    return db.prepare("SELECT message_id FROM messages WHERE conversation_id = ? AND role = 'user' AND seq < ? ORDER BY seq").all(conversationId, before).map((row) => getTurn(row.message_id));
  }

  function dropFromHistory(eventId) {
    const lines = db.prepare("SELECT line_id FROM history_events WHERE event_id = ?").all(eventId).map((row) => row.line_id);
    db.prepare("DELETE FROM history_events WHERE event_id = ?").run(eventId);
    for (const lineId of lines) {
      if (db.prepare("SELECT 1 FROM history_events WHERE line_id = ?").get(lineId)) db.prepare("UPDATE history_lines SET summary = NULL, rewrite = 1, revision = revision + 1, updated_at = ? WHERE line_id = ?").run(now(), lineId);
      else db.prepare("DELETE FROM history_lines WHERE line_id = ?").run(lineId);
    }
  }

  function dropFromThreads(item) {
    db.prepare("UPDATE filing SET gist = NULL WHERE item = ?").run(item);
    const touched = db.prepare("SELECT thread_id FROM thread_links WHERE item = ?").all(item).map((row) => row.thread_id);
    db.prepare("DELETE FROM thread_links WHERE item = ?").run(item);
    db.prepare("DELETE FROM regroup_links WHERE item = ?").run(item);
    db.prepare("DELETE FROM thread_out WHERE item = ?").run(item);
    for (const threadId of touched) {
      db.prepare("UPDATE threads SET name = ?, card = NULL, updated_at = ? WHERE thread_id = ?").run(FORGOTTEN_NAME, now(), threadId);
      db.prepare("UPDATE regroup_threads SET name = ?, card = NULL WHERE thread_id = ?").run(FORGOTTEN_NAME, threadId);
      if (db.prepare("SELECT 1 FROM thread_links WHERE thread_id = ?").get(threadId)) continue;
      const gone = [threadId];
      for (let index = 0; index < gone.length; index++) gone.push(...db.prepare("SELECT thread_id FROM threads WHERE merged_into = ?").all(gone[index]).map((row) => row.thread_id));
      for (const id of gone.reverse()) {
        db.prepare("DELETE FROM thread_links WHERE thread_id = ?").run(id);
        db.prepare("DELETE FROM thread_out WHERE thread_id = ?").run(id);
        db.prepare("UPDATE regroup_threads SET name = ?, card = NULL WHERE thread_id = ?").run(FORGOTTEN_NAME, id);
        db.prepare("DELETE FROM threads WHERE thread_id = ?").run(id);
      }
    }
  }

  function eraseMessage(messageId) {
    tx(() => {
      const ids = [messageId, ...db.prepare("SELECT message_id FROM messages WHERE reply_to = ?").all(messageId).map((row) => row.message_id)];
      for (const id of ids) {
        db.prepare("UPDATE messages SET content = ?, intent_json = NULL WHERE message_id = ?").run(ERASED_TEXT, id);
        db.prepare("UPDATE events SET data_json = ? WHERE message_id = ?").run(ERASED_DATA, id);
        for (const row of db.prepare("SELECT event_id FROM events WHERE message_id = ?").all(id)) { dropFromHistory(row.event_id); dropSituations(row.event_id); dropFromPortrait(`event:${row.event_id}`); }
        dropFromThreads(`message:${id}`);
      }
      for (const id of ids) {
        const row = db.prepare("SELECT conversation_id FROM messages WHERE message_id = ?").get(id);
        if (row) event({ type: "erased", conversationId: row.conversation_id, messageId: id });
      }
      scrubAfterCommit = true;
    });
  }

  function dropSituations(eventId) {
    db.prepare("DELETE FROM memory_situations WHERE source_id = ?").run(eventId);
  }

  function dropFromPortrait(ref) {
    const hit = db.prepare("SELECT DISTINCT version_id, line_id FROM portrait_evidence WHERE ref = ?").all(ref);
    if (!hit.length) return;
    for (const { version_id: version, line_id: line } of hit) {
      db.prepare("UPDATE portrait_lines SET text = NULL, why = NULL WHERE version_id = ? AND line_id = ?").run(version, line);
      db.prepare("UPDATE portrait_versions SET question = NULL, options_json = NULL WHERE version_id = ?").run(version);
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('portrait_forgot', 1) ON CONFLICT(key) DO UPDATE SET value = 1").run();
    scrubAfterCommit = true;
  }

  function eraseEvent(eventId) {
    tx(() => {
      const row = db.prepare("SELECT message_id FROM events WHERE event_id = ?").get(eventId);
      if (!row) return;
      db.prepare("UPDATE events SET data_json = ? WHERE event_id = ?").run(ERASED_DATA, eventId);
      dropFromHistory(eventId);
      dropSituations(eventId);
      dropFromPortrait(`event:${eventId}`);
      if (row.message_id) eraseMessage(row.message_id);
      scrubAfterCommit = true;
    });
  }

  function eraseOutsideMessage(messageId) {
    tx(() => {
      db.prepare("UPDATE outside_messages SET content = ? WHERE message_id = ?").run(ERASED_TEXT, messageId);
      const session = db.prepare("SELECT session_id FROM outside_messages WHERE message_id = ?").get(messageId);
      if (session) dropFromThreads(`import:${session.session_id}`);
      scrubAfterCommit = true;
    });
  }

  function erased() { scrubAfterCommit = true; }

  function search(query, { limit = 8, exclude = [], mark = false } = {}) {
    const words = [...new Set(String(query ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 24);
    if (!words.length) return [];
    return db.prepare(`
      SELECT r.ref, r.conversation_id, r.at, snippet(search_index, 0, ?, ?, '…', 40) AS excerpt
      FROM search_index JOIN search_refs r ON r.id = search_index.rowid
      WHERE search_index MATCH ? ORDER BY rank LIMIT ?
    `).all(mark ? MARK[0] : "", mark ? MARK[1] : "", words.map((word) => `"${word}"`).join(" OR "), limit + exclude.length)
      .filter((row) => !exclude.includes(row.ref)).slice(0, limit)
      .map((row) => ({ ref: row.ref, conversationId: row.conversation_id, at: row.at, excerpt: row.excerpt }));
  }

  function listConversations(limit = 50) {
    return db.prepare(`
      SELECT conversation_id, MAX(at) AS last_at, COUNT(*) AS message_count,
             (SELECT content FROM messages m2 WHERE m2.conversation_id = m.conversation_id ORDER BY seq DESC LIMIT 1) AS last_message
      FROM messages m
      GROUP BY conversation_id
      ORDER BY last_at DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(200, Number(limit) || 50))).map((row) => ({
      conversationId: row.conversation_id,
      lastAt: row.last_at,
      messageCount: row.message_count,
      lastMessage: String(row.last_message ?? "").slice(0, 140),
    }));
  }

  function hashTombstoneToken(value) {
    return createHash("sha256").update(`kw-forget:${String(value ?? "").trim().toLowerCase()}`, "utf8").digest("hex");
  }

  function extractTombstoneTokens(text) {
    const clean = String(text ?? "").trim().toLowerCase();
    if (!clean) return [];
    const tokens = new Set();
    if (clean.length >= 4 && clean.length <= 200) tokens.add(clean);
    for (const m of clean.match(/[a-z0-9][a-z0-9_-]{3,}/g) ?? []) {
      tokens.add(m);
    }
    return [...tokens];
  }

  function enqueueArchiveOutbox({ opType, payload }) {
    const at = now();
    const { lastInsertRowid } = db.prepare(
      "INSERT INTO archive_outbox (op_type, payload_json, created_at) VALUES (?, ?, ?)"
    ).run(opType, JSON.stringify(payload ?? {}), at);
    return Number(lastInsertRowid);
  }

  function listArchiveOutbox({ limit = 100 } = {}) {
    return db.prepare(
      "SELECT seq, op_type, payload_json, attempts, last_error, created_at FROM archive_outbox ORDER BY seq ASC LIMIT ?"
    ).all(Math.max(1, Math.min(500, Number(limit) || 100))).map((row) => ({
      seq: row.seq,
      type: row.op_type,
      data: parse(row.payload_json, {}),
      attempts: row.attempts,
      lastError: row.last_error ?? null,
      createdAt: row.created_at,
    }));
  }

  function ackArchiveOutbox(seq) {
    db.prepare("DELETE FROM archive_outbox WHERE seq = ?").run(seq);
  }

  function failArchiveOutbox(seq, errorMessage) {
    db.prepare("UPDATE archive_outbox SET attempts = attempts + 1, last_error = ? WHERE seq = ?")
      .run(String(errorMessage ?? "unknown error").slice(0, 500), seq);
  }

  function purgeArchiveOutbox({ queries = [], sourceIds = [] } = {}) {
    const needles = (queries ?? []).map((q) => String(q ?? "").trim().toLowerCase()).filter(Boolean);
    const idSet = new Set((sourceIds ?? []).filter(Boolean).map(String));
    if (!needles.length && !idSet.size) return 0;
    let removed = 0;
    tx(() => {
      const rows = db.prepare("SELECT seq, payload_json FROM archive_outbox").all();
      const del = db.prepare("DELETE FROM archive_outbox WHERE seq = ?");
      for (const row of rows) {
        const lower = String(row.payload_json ?? "").toLowerCase();
        const data = parse(row.payload_json, {});
        const hitId = (data?.id && idSet.has(String(data.id)))
          || (data?.metadata?.messageId && idSet.has(String(data.metadata.messageId)))
          || (Array.isArray(data?.sourceIds) && data.sourceIds.some((s) => idSet.has(String(s))));
        const hitText = needles.some((needle) => lower.includes(needle));
        if (hitId || hitText) {
          del.run(row.seq);
          removed += 1;
        }
      }
      if (removed > 0) scrubAfterCommit = true;
    });
    return removed;
  }

  function recordForgetTombstones({ queries = [], sourceIds = [] } = {}) {
    const at = now();
    tx(() => {
      const stmt = db.prepare("INSERT OR IGNORE INTO forget_tombstones (kind, value, created_at) VALUES (?, ?, ?)");
      for (const sid of sourceIds ?? []) {
        const clean = String(sid ?? "").trim();
        if (clean) stmt.run("source_id", clean, at);
      }
      for (const q of queries ?? []) {
        const clean = String(q ?? "").trim().toLowerCase();
        if (!clean) continue;
        // Hash exact lowered phrase; also hash distinctive tokens (>=6 chars) to catch re-emission without storing plaintext.
        if (clean.length >= 4) stmt.run("token_hash", hashTombstoneToken(clean), at);
        for (const tok of clean.match(/[a-z0-9][a-z0-9_-]{5,}/g) ?? []) {
          stmt.run("token_hash", hashTombstoneToken(tok), at);
        }
      }
    });
  }

  function matchesForgetTombstone({ text = "", sourceIds = [] } = {}) {
    const rows = db.prepare("SELECT kind, value FROM forget_tombstones").all();
    if (!rows.length) return false;
    const sourceSet = new Set();
    const hashSet = new Set();
    for (const r of rows) {
      if (r.kind === "source_id") sourceSet.add(r.value);
      else if (r.kind === "token_hash") hashSet.add(r.value);
    }
    for (const sid of sourceIds ?? []) {
      if (sid && sourceSet.has(String(sid))) return true;
    }
    if (hashSet.size && text) {
      for (const tok of extractTombstoneTokens(text)) {
        if (hashSet.has(hashTombstoneToken(tok))) return true;
      }
    }
    return false;
  }

  return {
    db, path, tx, now, counter, bump, event, events, getEvent, onChange, setting, saveSetting, lastSeq, eventsAfter,
    receive, toAgent, nextItem, waitingConversations, handled, recordUpdate, getTurn, listMessages, listConversations, messagesBefore, messagesByIds, messageWithReplies, listTurns,
    eraseMessage, eraseEvent, eraseOutsideMessage, erased, dropFromPortrait, search,
    enqueueArchiveOutbox, listArchiveOutbox, ackArchiveOutbox, failArchiveOutbox, purgeArchiveOutbox,
    recordForgetTombstones, matchesForgetTombstone,
    close: () => db.close()
  };
}
