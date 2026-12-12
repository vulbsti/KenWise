import { randomUUID } from "node:crypto";
import { codedError } from "./store.mjs";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SAFE_CONV_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function normalizeProjectSlug(raw) {
  const slug = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!SLUG_RE.test(slug)) {
    throw codedError("INVALID_PROJECT", `Project slug must contain letters/digits/hyphens (got "${raw}")`, { statusCode: 400 });
  }
  return slug;
}

function mapProject(row) {
  if (!row) return null;
  return {
    projectId: row.project_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    ...(row.folder_path ? { folderPath: row.folder_path } : {}),
    memoryPath: row.memory_path,
    ...(row.specialist_id ? { specialistId: row.specialist_id } : {}),
    conversationId: row.conversation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function seedProjectMarkdown({ title, description, slug, folderPath, specialistId }) {
  const lines = [
    `# ${title}`,
    "",
    description || "Project context, decisions, and current goals.",
    "",
    `- **Slug:** \`${slug}\``,
  ];
  if (folderPath) lines.push(`- **Folder:** \`${folderPath}\``);
  if (specialistId) lines.push(`- **Specialist:** \`${specialistId}\``);
  lines.push("", "## Current Focus", "- Initialized project workspace.", "");
  return lines.join("\n");
}

export class ProjectStore {
  constructor({ store, activeMemory = null, clock = () => Date.now() }) {
    this.store = store;
    this.db = store.db;
    this.activeMemory = activeMemory;
    this.clock = clock;
  }

  nowIso() {
    return new Date(this.clock()).toISOString();
  }

  list() {
    return this.db
      .prepare("SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC")
      .all()
      .map(mapProject);
  }

  get(idOrSlug) {
    const key = String(idOrSlug ?? "").trim();
    if (!key) return null;
    const row = this.db
      .prepare("SELECT * FROM projects WHERE project_id = ? OR slug = ?")
      .get(key, key.toLowerCase());
    return mapProject(row);
  }

  create({
    projectId = randomUUID(),
    slug = null,
    title,
    description = "",
    folderPath = null,
    specialistId = null,
    conversationId = null,
  } = {}) {
    const cleanTitle = String(title ?? "").trim().slice(0, 140);
    if (!cleanTitle) {
      throw codedError("INVALID_PROJECT", "title is required", { statusCode: 400 });
    }
    const cleanSlug = normalizeProjectSlug(slug || cleanTitle);
    const cleanDesc = String(description ?? "").trim().slice(0, 2000);
    const cleanFolder = folderPath !== null && folderPath !== undefined && String(folderPath).trim()
      ? String(folderPath).trim().slice(0, 1000)
      : null;
    if (cleanFolder && cleanFolder.includes("\0")) {
      throw codedError("INVALID_PROJECT", "folderPath must not contain null bytes", { statusCode: 400 });
    }
    const cleanSpecialist = specialistId !== null && specialistId !== undefined && String(specialistId).trim()
      ? String(specialistId).trim().toLowerCase().slice(0, 64)
      : null;
    const cleanConv = conversationId ? String(conversationId).trim() : `project:${cleanSlug}`;
    if (!SAFE_CONV_RE.test(cleanConv)) {
      throw codedError("INVALID_PROJECT", "conversationId contains unsafe characters", { statusCode: 400 });
    }
    const memoryPath = `projects/${cleanSlug}.md`;
    const now = this.nowIso();

    const created = this.store.tx(() => {
      const existing = this.db.prepare("SELECT project_id FROM projects WHERE slug = ? OR project_id = ?").get(cleanSlug, projectId);
      if (existing) {
        throw codedError("PROJECT_EXISTS", `Project "${cleanSlug}" already exists`, { statusCode: 409 });
      }
      this.db.prepare(`
        INSERT INTO projects (
          project_id, slug, title, description, folder_path, memory_path, specialist_id, conversation_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(projectId, cleanSlug, cleanTitle, cleanDesc, cleanFolder, memoryPath, cleanSpecialist, cleanConv, now, now);
      this.store.event({ type: "project", conversationId: cleanConv, data: { projectId, slug: cleanSlug, action: "created" } });
      return mapProject(this.db.prepare("SELECT * FROM projects WHERE project_id = ?").get(projectId));
    });

    if (this.activeMemory) {
      let exists = false;
      try {
        this.activeMemory.read(memoryPath);
        exists = true;
      } catch {
        exists = false;
      }
      if (!exists) {
        this.activeMemory.write(
          memoryPath,
          seedProjectMarkdown({
            title: cleanTitle,
            description: cleanDesc,
            slug: cleanSlug,
            folderPath: cleanFolder,
            specialistId: cleanSpecialist,
          }),
          { rationale: `project(${cleanSlug}): seed project memory` }
        );
      }
    }

    return created;
  }

  update(idOrSlug, patch = {}) {
    const existing = this.get(idOrSlug);
    if (!existing) {
      throw codedError("PROJECT_NOT_FOUND", `Project "${idOrSlug}" not found`, { statusCode: 404 });
    }
    const title = patch.title !== undefined ? String(patch.title ?? "").trim().slice(0, 140) : existing.title;
    if (!title) {
      throw codedError("INVALID_PROJECT", "title cannot be empty", { statusCode: 400 });
    }
    const description = patch.description !== undefined
      ? String(patch.description ?? "").trim().slice(0, 2000)
      : existing.description;
    const folderPath = patch.folderPath !== undefined
      ? (patch.folderPath && String(patch.folderPath).trim() ? String(patch.folderPath).trim().slice(0, 1000) : null)
      : (existing.folderPath ?? null);
    if (folderPath && folderPath.includes("\0")) {
      throw codedError("INVALID_PROJECT", "folderPath must not contain null bytes", { statusCode: 400 });
    }
    const specialistId = patch.specialistId !== undefined
      ? (patch.specialistId && String(patch.specialistId).trim() ? String(patch.specialistId).trim().toLowerCase().slice(0, 64) : null)
      : (existing.specialistId ?? null);
    const conversationId = patch.conversationId !== undefined
      ? String(patch.conversationId ?? "").trim()
      : existing.conversationId;
    if (!SAFE_CONV_RE.test(conversationId)) {
      throw codedError("INVALID_PROJECT", "conversationId contains unsafe characters", { statusCode: 400 });
    }
    const now = this.nowIso();

    return this.store.tx(() => {
      this.db.prepare(`
        UPDATE projects
        SET title = ?, description = ?, folder_path = ?, specialist_id = ?, conversation_id = ?, updated_at = ?
        WHERE project_id = ?
      `).run(title, description, folderPath, specialistId, conversationId, now, existing.projectId);
      this.store.event({ type: "project", conversationId, data: { projectId: existing.projectId, slug: existing.slug, action: "updated" } });
      return mapProject(this.db.prepare("SELECT * FROM projects WHERE project_id = ?").get(existing.projectId));
    });
  }

  remove(idOrSlug) {
    const existing = this.get(idOrSlug);
    if (!existing) {
      throw codedError("PROJECT_NOT_FOUND", `Project "${idOrSlug}" not found`, { statusCode: 404 });
    }
    return this.store.tx(() => {
      this.db.prepare("DELETE FROM projects WHERE project_id = ?").run(existing.projectId);
      this.store.event({ type: "project", conversationId: existing.conversationId, data: { projectId: existing.projectId, slug: existing.slug, action: "deleted" } });
      return { deleted: true, projectId: existing.projectId, slug: existing.slug };
    });
  }
}
