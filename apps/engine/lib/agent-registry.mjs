import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ensurePrivateDirectorySync } from "./file-permissions.mjs";
import { codedError } from "./store.mjs";

const ARCHETYPES = new Set(["openclaw_disposable", "openclaw_specialist", "external_a2a", "external_webhook"]);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ALLOWED_FILES = new Set(["SOUL.md", "AGENTS.md", "USER.md", "MEMORY.md"]);
const SKILL_PATH_RE = /^skills\/[a-z0-9][a-z0-9-]{0,47}\/SKILL\.md$/;

export function normalizeAgentId(raw) {
  const slug = String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!SLUG_RE.test(slug)) throw codedError("INVALID_AGENT_ID", `Agent id must be a slug (a-z, 0-9, -), got "${raw}"`);
  return slug;
}

export function safeEvolutionPath(relPath) {
  const clean = String(relPath ?? "").trim().replace(/^\/+/, "");
  if (clean.includes("..") || clean.includes("\\") || clean.includes("\0")) {
    throw codedError("INVALID_EVOLUTION_PATH", `Unsafe evolution path: ${relPath}`);
  }
  if (!ALLOWED_FILES.has(clean) && !SKILL_PATH_RE.test(clean)) {
    throw codedError("INVALID_EVOLUTION_PATH", `Evolution path must be SOUL.md, AGENTS.md, USER.md, MEMORY.md, or skills/<slug>/SKILL.md (got "${relPath}")`);
  }
  return clean;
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

function defaultAgentsBoot(name) {
  return `# ${name} — Operating Boot Routine

At the start of each run:
1. Read \`SOUL.md\` for your role, standards, and operating principles.
2. Read \`USER.md\` for current context about the person you are serving.
3. Read \`MEMORY.md\` and recent \`memory/\` notes for what worked and failed in prior runs.
4. Read any relevant playbooks in \`skills/*/SKILL.md\`.

At the end of meaningful work, record durable domain lessons (what worked, what failed, and why) in \`MEMORY.md\` or \`memory/YYYY-MM-DD.md\`.
`;
}

function defaultSoul(name, description) {
  return `# ${name}

${description || "Persistent specialist managed by KenWise."}

## Principles
- Focus on root causes, clarity, and real outcomes rather than surface formatting rules.
- Verify every concrete claim against files, data, or executed results before reporting done.
- Compound domain knowledge across runs in \`MEMORY.md\`.
`;
}

export class AgentRegistry {
  constructor({ store, agentsRoot }) {
    this.store = store;
    this.db = store.db;
    this.agentsRoot = resolve(agentsRoot);
    ensurePrivateDirectorySync(this.agentsRoot);
  }

  dirFor(agentId) {
    return join(this.agentsRoot, normalizeAgentId(agentId));
  }

  workspaceFor(agentId) {
    return join(this.dirFor(agentId), "workspace");
  }

  _mapAgent(row) {
    if (!row) return null;
    const queued = this.db.prepare("SELECT COUNT(*) AS count FROM agent_evolutions WHERE agent_id = ? AND status = 'queued'").get(row.agent_id).count;
    return {
      agentId: row.agent_id,
      name: row.name,
      archetype: row.archetype,
      status: row.status,
      description: row.description,
      nodeId: row.node_id ?? null,
      version: row.version,
      activeRunId: row.active_run_id ?? null,
      activeRunVersion: row.active_run_version,
      pendingEvolution: queued > 0,
      queuedEvolutions: queued,
      config: JSON.parse(row.config_json || "{}"),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.archetype === "openclaw_specialist" ? { dir: this.dirFor(row.agent_id), workspace: this.workspaceFor(row.agent_id) } : {}),
    };
  }

  _mapEvolution(row) {
    if (!row) return null;
    return {
      evolutionId: row.evolution_id,
      agentId: row.agent_id,
      status: row.status,
      rationale: row.rationale,
      files: JSON.parse(row.files_json),
      commitSha: row.commit_sha ?? null,
      versionAfter: row.version_after ?? null,
      createdAt: row.created_at,
      appliedAt: row.applied_at ?? null,
    };
  }

  list({ archetype = null } = {}) {
    const rows = archetype
      ? this.db.prepare("SELECT * FROM agents WHERE archetype = ? ORDER BY created_at ASC").all(archetype)
      : this.db.prepare("SELECT * FROM agents ORDER BY created_at ASC").all();
    return rows.map((row) => this._mapAgent(row));
  }

  get(agentId) {
    const id = normalizeAgentId(agentId);
    const row = this.db.prepare("SELECT * FROM agents WHERE agent_id = ?").get(id);
    return this._mapAgent(row);
  }

  create({ agentId, name, archetype = "openclaw_specialist", description = "", soul = null, userBrief = "", skills = {}, config = {}, nodeId = null }) {
    const id = normalizeAgentId(agentId ?? name);
    if (!ARCHETYPES.has(archetype)) throw codedError("INVALID_ARCHETYPE", `Unsupported archetype: ${archetype}`);
    const displayName = String(name ?? id).trim().slice(0, 120) || id;
    const desc = String(description ?? "").trim().slice(0, 1_000);
    if (this.get(id)) throw codedError("AGENT_EXISTS", `Agent "${id}" already exists`);

    const now = new Date().toISOString();
    if (archetype === "openclaw_specialist") {
      this._initSpecialistRepo(id, {
        name: displayName,
        description: desc,
        soul: soul?.trim() ? `${soul.trim()}\n` : defaultSoul(displayName, desc),
        userBrief: userBrief?.trim() ? `${userBrief.trim()}\n` : "# User Context\n\nUpdated by KenWise as understanding evolves.\n",
        skills,
      });
    }

    this.db.prepare(`
      INSERT INTO agents (agent_id, name, archetype, status, description, node_id, version, active_run_id, active_run_version, config_json, created_at, updated_at)
      VALUES (?, ?, ?, 'idle', ?, ?, 1, NULL, 0, ?, ?, ?)
    `).run(id, displayName, archetype, desc, nodeId, JSON.stringify(config ?? {}), now, now);

    return this.get(id);
  }

  _initSpecialistRepo(agentId, { name, description, soul, userBrief, skills }) {
    const dir = this.dirFor(agentId);
    ensurePrivateDirectorySync(dir);
    ensurePrivateDirectorySync(join(dir, "workspace"));
    ensurePrivateDirectorySync(join(dir, "memory"));
    ensurePrivateDirectorySync(join(dir, "skills"));

    writeFileSync(join(dir, "SOUL.md"), soul, { mode: 0o600 });
    writeFileSync(join(dir, "AGENTS.md"), defaultAgentsBoot(name), { mode: 0o600 });
    writeFileSync(join(dir, "USER.md"), userBrief, { mode: 0o600 });
    writeFileSync(join(dir, "MEMORY.md"), `# ${name} — Domain Memory\n\nDurable lessons and observations from real runs.\n`, { mode: 0o600 });
    writeFileSync(join(dir, ".gitignore"), "workspace/\nbrowser-profile/\n", { mode: 0o600 });

    for (const [rawPath, content] of Object.entries(skills ?? {})) {
      const safe = safeEvolutionPath(rawPath.startsWith("skills/") ? rawPath : `skills/${rawPath}/SKILL.md`);
      const full = join(dir, safe);
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
      writeFileSync(full, `${String(content).trim()}\n`, { mode: 0o600 });
    }

    if (!existsSync(join(dir, ".git"))) {
      git(dir, ["init", "-q"]);
    }
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", `init(${agentId}): create persistent specialist (${description || name})`]);
  }

  /**
   * Read a specialist's curated markdown context (SOUL.md, USER.md, MEMORY.md, skills).
   */
  readSpecialistContext(agentId) {
    const agent = this.get(agentId);
    if (!agent) throw codedError("AGENT_NOT_FOUND", `No agent "${agentId}"`);
    if (agent.archetype !== "openclaw_specialist") return null;
    const dir = this.dirFor(agent.agentId);
    const readIf = (rel) => {
      const full = join(dir, rel);
      return existsSync(full) ? readFileSync(full, "utf8").trim() : "";
    };
    return {
      agentId: agent.agentId,
      name: agent.name,
      version: agent.version,
      dir,
      workspace: this.workspaceFor(agent.agentId),
      soul: readIf("SOUL.md"),
      user: readIf("USER.md"),
      memory: readIf("MEMORY.md"),
    };
  }

  /**
   * Enforces SingleActiveRunPerSpecialist and flushes queued evolutions before starting.
   */
  beginRun(agentId, runId) {
    const id = normalizeAgentId(agentId);
    this.flushQueuedEvolutions(id);
    const now = new Date().toISOString();
    let locked = null;
    this.store.tx(() => {
      const row = this.db.prepare("SELECT * FROM agents WHERE agent_id = ?").get(id);
      if (!row) throw codedError("AGENT_NOT_FOUND", `No agent "${id}"`);
      if (row.status !== "idle") {
        throw codedError("SPECIALIST_BUSY", `Specialist "${id}" is currently ${row.status} (run ${row.active_run_id ?? "unknown"})`);
      }
      this.db.prepare(`
        UPDATE agents
        SET status = 'running', active_run_id = ?, active_run_version = version, updated_at = ?
        WHERE agent_id = ?
      `).run(runId, now, id);
      locked = this.db.prepare("SELECT * FROM agents WHERE agent_id = ?").get(id);
    });
    return this._mapAgent(locked);
  }

  /**
   * Releases specialist back to idle and atomically applies any evolutions queued mid-run.
   */
  endRun(agentId, runId = null) {
    const id = normalizeAgentId(agentId);
    const now = new Date().toISOString();
    this.store.tx(() => {
      const row = this.db.prepare("SELECT * FROM agents WHERE agent_id = ?").get(id);
      if (!row) return;
      if (runId && row.active_run_id && row.active_run_id !== runId) return;
      this.db.prepare(`
        UPDATE agents
        SET status = 'idle', active_run_id = NULL, active_run_version = 0, updated_at = ?
        WHERE agent_id = ?
      `).run(now, id);
    });
    const applied = this.flushQueuedEvolutions(id);
    return { agent: this.get(id), appliedEvolutions: applied };
  }

  /**
   * Releases specialist locks whose owning run is no longer live (e.g. after a crash/restart)
   * and atomically flushes any queued evolutions for those specialists.
   */
  reconcileStaleRuns(liveRunIds = []) {
    const live = new Set((liveRunIds ?? []).filter(Boolean).map(String));
    const now = new Date().toISOString();
    const released = [];
    this.store.tx(() => {
      const running = this.db.prepare("SELECT agent_id, active_run_id FROM agents WHERE status = 'running'").all();
      for (const row of running) {
        if (row.active_run_id && live.has(String(row.active_run_id))) continue;
        this.db.prepare(`
          UPDATE agents
          SET status = 'idle', active_run_id = NULL, active_run_version = 0, updated_at = ?
          WHERE agent_id = ?
        `).run(now, row.agent_id);
        released.push({ agentId: row.agent_id, staleRunId: row.active_run_id ?? null });
      }
    });
    for (const item of released) {
      try { this.flushQueuedEvolutions(item.agentId); } catch {}
    }
    return released;
  }

  /**
   * Enforces NoMidRunEvolution: applies immediately if idle, else queues until idle.
   */
  queueEvolution(agentId, { rationale, files }) {
    const id = normalizeAgentId(agentId);
    const agent = this.get(id);
    if (!agent) throw codedError("AGENT_NOT_FOUND", `No agent "${id}"`);
    if (agent.archetype !== "openclaw_specialist") {
      throw codedError("EVOLUTION_NOT_SUPPORTED", `Direct file evolution applies to openclaw_specialist agents (got ${agent.archetype})`);
    }
    const reason = String(rationale ?? "").trim().slice(0, 600);
    if (!reason) throw codedError("INVALID_EVOLUTION", "rationale is required");
    if (!files || typeof files !== "object" || !Object.keys(files).length) {
      throw codedError("INVALID_EVOLUTION", "files map with at least one allowed markdown path is required");
    }
    const normalized = {};
    for (const [rawPath, content] of Object.entries(files)) {
      const safe = safeEvolutionPath(rawPath);
      if (typeof content !== "string") throw codedError("INVALID_EVOLUTION", `Content for ${safe} must be a string`);
      normalized[safe] = content.endsWith("\n") ? content : `${content}\n`;
    }

    const evolutionId = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO agent_evolutions (evolution_id, agent_id, status, rationale, files_json, created_at)
      VALUES (?, ?, 'queued', ?, ?, ?)
    `).run(evolutionId, id, reason, JSON.stringify(normalized), now);

    if (agent.status === "idle") {
      const applied = this.flushQueuedEvolutions(id);
      return applied.find((item) => item.evolutionId === evolutionId) ?? this.getEvolution(evolutionId);
    }
    return this.getEvolution(evolutionId);
  }

  flushQueuedEvolutions(agentId) {
    const id = normalizeAgentId(agentId);
    const row = this.db.prepare("SELECT * FROM agents WHERE agent_id = ?").get(id);
    if (!row || row.status !== "idle" || row.archetype !== "openclaw_specialist") return [];
    const queued = this.db.prepare("SELECT * FROM agent_evolutions WHERE agent_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC").all(id);
    if (!queued.length) return [];

    const dir = this.dirFor(id);
    const applied = [];
    for (const item of queued) {
      const files = JSON.parse(item.files_json);
      for (const [relPath, content] of Object.entries(files)) {
        const safe = safeEvolutionPath(relPath);
        const full = join(dir, safe);
        mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
        writeFileSync(full, content, { mode: 0o600 });
      }
      git(dir, ["add", "-A"]);
      const statusOut = git(dir, ["status", "--porcelain"]);
      let sha = git(dir, ["rev-parse", "HEAD"]);
      if (statusOut) {
        git(dir, ["commit", "-q", "-m", `evolve(${id}): ${item.rationale}`]);
        sha = git(dir, ["rev-parse", "HEAD"]);
      }
      const now = new Date().toISOString();
      this.store.tx(() => {
        const current = this.db.prepare("SELECT version FROM agents WHERE agent_id = ?").get(id);
        const nextVersion = current.version + 1;
        this.db.prepare("UPDATE agents SET version = ?, updated_at = ? WHERE agent_id = ?").run(nextVersion, now, id);
        this.db.prepare("UPDATE agent_evolutions SET status = 'applied', commit_sha = ?, version_after = ?, applied_at = ? WHERE evolution_id = ?")
          .run(sha, nextVersion, now, item.evolution_id);
      });
      applied.push(this.getEvolution(item.evolution_id));
    }
    return applied;
  }

  getEvolution(evolutionId) {
    return this._mapEvolution(this.db.prepare("SELECT * FROM agent_evolutions WHERE evolution_id = ?").get(evolutionId));
  }

  evolutionHistory(agentId, { includeDiff = false, limit = 25 } = {}) {
    const id = normalizeAgentId(agentId);
    const agent = this.get(id);
    if (!agent) throw codedError("AGENT_NOT_FOUND", `No agent "${id}"`);
    const rows = this.db.prepare("SELECT * FROM agent_evolutions WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(id, limit);
    const dir = agent.archetype === "openclaw_specialist" ? this.dirFor(id) : null;
    return rows.map((row) => {
      const evo = this._mapEvolution(row);
      if (includeDiff && dir && evo.commitSha) {
        try { evo.diff = git(dir, ["show", "--format=", "--patch", evo.commitSha]); }
        catch { evo.diff = null; }
      }
      return evo;
    });
  }

  history(agentId, { includeDiff = true, limit = 25 } = {}) {
    const id = normalizeAgentId(agentId);
    const agent = this.get(id);
    if (!agent) throw codedError("AGENT_NOT_FOUND", `No agent "${id}"`, { statusCode: 404 });
    if (agent.archetype !== "openclaw_specialist") return [];
    const dir = this.dirFor(id);
    if (!existsSync(join(dir, ".git"))) return [];

    const capped = Math.max(1, Math.min(200, Number(limit) || 25));
    const logOut = git(dir, ["log", "-n", String(capped), "--format=%H%x1f%aI%x1f%s"]);
    if (!logOut) return [];

    const evoBySha = new Map();
    for (const row of this.db.prepare("SELECT evolution_id, status, commit_sha, version_after FROM agent_evolutions WHERE agent_id = ? AND commit_sha IS NOT NULL").all(id)) {
      evoBySha.set(row.commit_sha, row);
    }

    return logOut.split("\n").filter(Boolean).map((line) => {
      const [sha, date, message] = line.split("\x1f");
      let files = [];
      try {
        const names = git(dir, ["show", "--name-only", "--format=", sha]);
        files = names ? names.split("\n").map((s) => s.trim()).filter(Boolean) : [];
      } catch {}
      const evo = evoBySha.get(sha);
      const entry = {
        sha,
        date,
        message,
        files,
        ...(evo ? { evolutionId: evo.evolution_id, status: evo.status, versionAfter: evo.version_after } : {}),
      };
      if (includeDiff) {
        try { entry.diff = git(dir, ["show", "--format=", "--patch", sha]); }
        catch { entry.diff = null; }
      }
      return entry;
    });
  }

  revert(agentId, commitSha) {
    const id = normalizeAgentId(agentId);
    const agent = this.get(id);
    if (!agent) throw codedError("AGENT_NOT_FOUND", `No agent "${id}"`, { statusCode: 404 });
    if (agent.archetype !== "openclaw_specialist") {
      throw codedError("EVOLUTION_NOT_SUPPORTED", `Git revert applies to openclaw_specialist agents (got ${agent.archetype})`, { statusCode: 400 });
    }
    if (agent.status !== "idle") {
      throw codedError("SPECIALIST_BUSY", `Cannot revert while specialist "${id}" is ${agent.status}`, { statusCode: 409 });
    }
    const rawSha = String(commitSha ?? "").trim();
    if (!/^[0-9a-f]{7,64}$/i.test(rawSha)) {
      throw codedError("INVALID_COMMIT_SHA", `Invalid commitSha: "${commitSha}"`, { statusCode: 400 });
    }
    const dir = this.dirFor(id);
    let fullSha;
    try {
      fullSha = git(dir, ["rev-parse", "--verify", `${rawSha}^{commit}`]);
    } catch {
      throw codedError("EVOLUTION_NOT_REVERTIBLE", `Commit ${rawSha} not found in specialist "${id}" history`, { statusCode: 404 });
    }
    try {
      git(dir, ["revert", "--no-edit", fullSha]);
    } catch (error) {
      try { git(dir, ["revert", "--abort"]); } catch {}
      throw codedError("EVOLUTION_NOT_REVERTIBLE", `Could not cleanly revert commit ${fullSha.slice(0, 10)}: ${error.message}`, { statusCode: 409 });
    }
    const revertCommitSha = git(dir, ["rev-parse", "HEAD"]);
    const now = new Date().toISOString();
    let revertedEvolutionId = null;
    this.store.tx(() => {
      const current = this.db.prepare("SELECT version FROM agents WHERE agent_id = ?").get(id);
      this.db.prepare("UPDATE agents SET version = ?, updated_at = ? WHERE agent_id = ?").run(current.version + 1, now, id);
      const evo = this.db.prepare("SELECT evolution_id FROM agent_evolutions WHERE agent_id = ? AND commit_sha = ?").get(id, fullSha);
      if (evo) {
        revertedEvolutionId = evo.evolution_id;
        this.db.prepare("UPDATE agent_evolutions SET status = 'reverted' WHERE evolution_id = ?").run(evo.evolution_id);
      }
    });
    return {
      agent: this.get(id),
      revertCommitSha,
      revertedCommitSha: fullSha,
      ...(revertedEvolutionId ? { revertedEvolutionId } : {}),
    };
  }

  revertEvolution(agentId, evolutionId) {
    const id = normalizeAgentId(agentId);
    const agent = this.get(id);
    if (!agent) throw codedError("AGENT_NOT_FOUND", `No agent "${id}"`);
    if (agent.status !== "idle") throw codedError("SPECIALIST_BUSY", `Cannot revert while specialist "${id}" is ${agent.status}`);
    const evo = this.getEvolution(evolutionId);
    if (!evo || evo.agentId !== id || evo.status !== "applied" || !evo.commitSha) {
      throw codedError("EVOLUTION_NOT_REVERTIBLE", `Evolution ${evolutionId} cannot be reverted`);
    }
    const dir = this.dirFor(id);
    git(dir, ["revert", "--no-edit", evo.commitSha]);
    const sha = git(dir, ["rev-parse", "HEAD"]);
    const now = new Date().toISOString();
    this.store.tx(() => {
      const current = this.db.prepare("SELECT version FROM agents WHERE agent_id = ?").get(id);
      this.db.prepare("UPDATE agents SET version = ?, updated_at = ? WHERE agent_id = ?").run(current.version + 1, now, id);
      this.db.prepare("UPDATE agent_evolutions SET status = 'reverted' WHERE evolution_id = ?").run(evolutionId);
    });
    return { agent: this.get(id), revertCommitSha: sha, revertedEvolutionId: evolutionId };
  }
}
