import { json, readJson } from "./http.mjs";

export function createMemoryRoutes({
  activeMemory,
  ensureArchive,
  consolidator = null,
  rawLogs = null,
  dailyCompiler = null,
  embeddingClient = null,
  embeddingQueue = null,
}) {
  return async function handleMemoryRoutes(request, response, url) {
    const { method } = request;
    const { pathname } = url;

    if (method === "GET" && pathname === "/api/v1/memory/index") {
      return json(response, 200, {
        path: "INDEX.md",
        content: activeMemory.index(),
        files: activeMemory.listFiles(),
      });
    }

    if (pathname === "/api/v1/memory/file") {
      if (method === "GET") {
        const relPath = url.searchParams.get("path");
        if (!relPath) {
          throw Object.assign(new Error("path query parameter is required"), { statusCode: 400, code: "INVALID_MEMORY_PATH" });
        }
        const file = activeMemory.read(relPath);
        const includeHistory = url.searchParams.get("history") === "1";
        return json(response, 200, {
          ...file,
          ...(includeHistory ? { history: activeMemory.history(relPath, { includeDiff: url.searchParams.get("diff") === "1" }) } : {}),
        });
      }
      if (method === "PUT" || method === "POST") {
        const body = await readJson(request);
        const result = activeMemory.write(body.path, body.content, {
          rationale: body.rationale ?? null,
          updateIndex: body.updateIndex !== false,
        });
        return json(response, 200, result);
      }
      if (method === "DELETE") {
        const relPath = url.searchParams.get("path");
        if (!relPath) {
          throw Object.assign(new Error("path query parameter is required"), { statusCode: 400, code: "INVALID_MEMORY_PATH" });
        }
        const result = activeMemory.remove(relPath, { rationale: url.searchParams.get("rationale") ?? null });
        return json(response, 200, result);
      }
    }

    if (method === "POST" && pathname === "/api/v1/memory/revert") {
      const body = await readJson(request);
      const commitSha = String(body.commitSha ?? "").trim();
      if (!commitSha) {
        throw Object.assign(new Error("commitSha is required"), { statusCode: 400, code: "INVALID_COMMIT_SHA" });
      }
      const result = activeMemory.revert(body.path ?? null, commitSha);
      return json(response, 200, result);
    }

    if (method === "POST" && pathname === "/api/v1/memory/consolidate") {
      if (dailyCompiler) {
        const compiled = await dailyCompiler.compilePendingDays({ includeToday: true });
        return json(response, 200, compiled);
      }
      return json(response, 200, { compiledDays: [], skippedDays: [], errors: [], results: [] });
    }

    if (method === "GET" && pathname === "/api/v1/memory/embeddings/status") {
      return json(response, 200, {
        embeddings: embeddingClient?.status?.() ?? { configured: false, activeBackend: null },
        queue: embeddingQueue?.stats?.() ?? { pending: 0, done: 0, failed: 0 },
      });
    }

    if (method === "GET" && pathname === "/api/v1/memory/logs/days") {
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 30;
      return json(response, 200, { days: rawLogs ? rawLogs.listDays({ limit }) : [] });
    }

    if (method === "GET" && pathname === "/api/v1/memory/logs/read") {
      if (!rawLogs) return json(response, 404, { error: "Raw logs unavailable" });
      const date = url.searchParams.get("date");
      if (!date) throw Object.assign(new Error("date query parameter is required (YYYY-MM-DD)"), { statusCode: 400 });
      const fromLine = url.searchParams.has("fromLine") ? Number(url.searchParams.get("fromLine")) : 1;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 80;
      const conversationId = url.searchParams.get("conversationId") || null;
      return json(response, 200, rawLogs.readLog({ date, fromLine, limit, conversationId }));
    }

    if (method === "GET" && pathname === "/api/v1/memory/logs/grep") {
      if (!rawLogs) return json(response, 404, { error: "Raw logs unavailable" });
      const pattern = url.searchParams.get("q") ?? url.searchParams.get("pattern") ?? "";
      const from = url.searchParams.get("from") || null;
      const to = url.searchParams.get("to") || null;
      const conversationId = url.searchParams.get("conversationId") || null;
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 40;
      return json(response, 200, rawLogs.grepLogs({ pattern, from, to, conversationId, limit }));
    }

    if (method === "POST" && pathname === "/api/v1/memory/compile") {
      if (!dailyCompiler) return json(response, 200, { compiled: false, reason: "dailyCompiler unavailable" });
      const body = await readJson(request).catch(() => ({}));
      if (body?.date) {
        return json(response, 200, await dailyCompiler.compileDay(body.date, { force: body.force !== false, trigger: "manual" }));
      }
      return json(response, 200, await dailyCompiler.compilePendingDays({ includeToday: body?.includeToday !== false, force: Boolean(body?.force) }));
    }

    if (method === "GET" && pathname === "/api/v1/memory/journals") {
      const date = url.searchParams.get("date");
      if (date) {
        return json(response, 200, dailyCompiler ? dailyCompiler.readJournal(date) : { date, exists: false, content: "" });
      }
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 30;
      return json(response, 200, { journals: dailyCompiler ? dailyCompiler.listJournals({ limit }) : [] });
    }

    if (pathname === "/api/v1/memory/archive/search") {
      if (method === "GET") {
        const { archiveRetriever } = await ensureArchive();
        const result = await archiveRetriever.search({
          mode: url.searchParams.get("mode") || undefined,
          query: url.searchParams.get("q") ?? "",
          conversationFrame: url.searchParams.get("frame") ?? "",
          from: url.searchParams.get("from") || null,
          to: url.searchParams.get("to") || null,
          scope: url.searchParams.get("scope") || null,
          kind: url.searchParams.get("kind") || null,
          limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
          includeEvents: url.searchParams.get("events") === "1",
        });
        return json(response, 200, result);
      }
      if (method === "POST") {
        const body = await readJson(request);
        const { archiveRetriever } = await ensureArchive();
        const result = await archiveRetriever.search({
          mode: body.mode || undefined,
          query: body.query ?? "",
          conversationFrame: body.conversationFrame ?? "",
          from: body.from ?? null,
          to: body.to ?? null,
          scope: body.scope ?? null,
          kind: body.kind ?? null,
          conversationId: body.conversationId ?? null,
          includeEvents: Boolean(body.includeEvents),
          limit: body.limit,
          maxHops: body.maxHops,
        });
        return json(response, 200, result);
      }
    }

    // Thin Active Memory facade at /api/assistant/memory for clients & compat checks.
    if (pathname === "/api/assistant/memory" && method === "GET") {
      const files = activeMemory.listFiles();
      const index = activeMemory.index();
      const claims = files
        .filter((file) => file.path !== "INDEX.md")
        .map((file) => ({
          claimId: file.path,
          path: file.path,
          scope: file.category,
          summary: file.summary,
          content: activeMemory.read(file.path).content,
        }));
      return json(response, 200, { path: "INDEX.md", index, files, claims });
    }

    if (pathname === "/api/assistant/memory" && method === "POST") {
      const body = await readJson(request);
      const action = String(body.action ?? "");
      if (action === "remember") {
        const value = String(body.value ?? body.entry ?? "").trim();
        if (!value || value.length > 4000) {
          throw Object.assign(new Error("value must be 1-4000 characters"), { statusCode: 400 });
        }
        const saved = activeMemory.remember({
          path: body.path || "user.md",
          entry: value,
          key: body.key ?? null,
          rationale: body.rationale ?? null,
        });
        return json(response, 201, { saved, memory: saved });
      }
      if (action === "erase" || action === "forget") {
        const query = String(body.query ?? body.value ?? "").trim() || null;
        const paths = body.path ? [body.path] : (Array.isArray(body.paths) ? body.paths : []);
        let deepArchive = null;
        try { deepArchive = (await ensureArchive()).deepArchive; } catch {}
        const result = await activeMemory.forget({
          query,
          paths,
          hardErase: Boolean(body.hardErase),
          deepArchive,
          rationale: body.rationale ?? null,
        });
        if (query) {
          try { rawLogs?.eraseMatching?.({ queries: [query] }); } catch {}
          try { dailyCompiler?.eraseMatching?.({ queries: [query] }); } catch {}
          try { embeddingQueue?.eraseMatching?.({ queries: [query] }); } catch {}
          try { ensureArchive?.purgePending?.([query]); } catch {}
          try { ensureArchive?.addTombstones?.([query]); } catch {}
        }
        return json(response, 200, result);
      }
      if (action === "write" || action === "save") {
        const result = activeMemory.write(body.path || "user.md", String(body.content ?? ""), {
          rationale: body.rationale ?? null,
          updateIndex: body.updateIndex !== false,
        });
        return json(response, 200, result);
      }
      throw Object.assign(new Error("action must be remember, save, or erase"), { statusCode: 400 });
    }

    return false;
  };
}
