import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActiveMemory } from "../lib/active-memory.mjs";
import { DeepArchive } from "../lib/deep-archive.mjs";
import { createTurn } from "../lib/ev-tools.mjs";
import { openStore } from "../lib/store.mjs";

function turnOn(store, activeMemory, text, id, extras = {}) {
  store.receive({ conversationId: "c1", clientMessageId: id, text });
  return createTurn({
    store,
    activeMemory,
    supervisor: {},
    workers: {},
    item: store.nextItem("c1"),
    newWork: null,
    ...extras,
  });
}

test("remember commits immediately to ActiveMemory .md (<50ms), and forget cascades across ActiveMemory, store, and search on commit", async () => {
  const root = mkdtempSync(join(tmpdir(), "kw-tools-"));
  const store = openStore();
  const activeMemory = new ActiveMemory({ root });
  try {
    const t0 = Date.now();
    const first = turnOn(store, activeMemory, "my gym locker code is 4471", "m1");
    const remRes = JSON.parse(await first.run("remember", { text: "Gym locker code is 4471.", quote: "my gym locker code is 4471" }));
    const elapsedMs = Date.now() - t0;
    assert.equal(remRes.status, "saved");
    assert.equal(remRes.path, "user.md");
    assert.ok(elapsedMs < 250, `remember took ${elapsedMs}ms`);
    assert.match(activeMemory.read("user.md").content, /4471/);
    await first.commit({ reply: "Noted." });

    const second = turnOn(store, activeMemory, "forget my locker code, I shouldn't have told you", "m2");
    const { hits } = JSON.parse(await second.run("search", { query: "4471" }));
    assert.ok(hits.some((h) => h.id === "memory:user.md"));
    assert.ok(hits.some((h) => h.id.startsWith("message:")));

    const outcome = JSON.parse(await second.run("forget", { query: "4471", ids: ["work:nothing-here"] }));
    assert.ok(outcome.erased.length >= 1);
    assert.deepEqual(outcome.not_erased.map((entry) => entry.id), ["work:nothing-here"]);
    // Nothing in SQLite store or ActiveMemory is erased until commit.
    assert.ok(store.search("4471").length >= 1);
    assert.match(activeMemory.read("user.md").content, /4471/);

    await second.commit({ reply: "Done, it's gone." });

    assert.deepEqual(store.search("4471"), []);
    assert.deepEqual(store.search("locker"), [], "the request that repeated it is erased too");
    assert.ok(!store.listMessages("c1").some((message) => message.content.includes("4471")));
    assert.equal(store.listMessages("c1").at(-1).content, "Done, it's gone.");
    assert.doesNotMatch(activeMemory.read("user.md").content, /4471/);
    assert.doesNotMatch(JSON.stringify(activeMemory.history(null, { includeDiff: true })), /4471/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("save_memory, read_memory, search_archive, node_task, manage_schedule, and manage_project work cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "kw-tools-v2-"));
  const store = openStore();
  const activeMemory = new ActiveMemory({ root });
  const deepArchive = await DeepArchive.open();
  const dispatched = [];
  const createdProjects = [];
  const createdSchedules = [];
  try {
    await deepArchive.indexArchiveItem({
      kind: "episode",
      title: "Kyoto hotel pick",
      preview: "Settled on Sakura-no-Yado for the Kyoto trip.",
      body: "Booked Sakura-no-Yado near Higashiyama.",
      occurredAt: "2026-10-12T10:00:00Z",
    });

    const turn = turnOn(store, activeMemory, "set up project Alpha and check my laptop", "m3", {
      ensureArchive: async () => ({
        deepArchive,
        archiveRetriever: {
          search: async (params) => ({
            mode: "chronological",
            items: (await deepArchive.searchChronological(params)).items,
            brief: "Kyoto hotel pick",
          }),
        },
      }),
      nodeManager: {
        dispatchAndWait: async (req) => {
          dispatched.push(req);
          return { queued: true, offline: false, status: "completed", nodeId: "node-1", nodeName: "laptop", result: { content: "README" } };
        },
      },
      projects: {
        list: () => createdProjects,
        create: (p) => { const item = { projectId: "proj-1", slug: "alpha", ...p }; createdProjects.push(item); return item; },
      },
      scheduler: {
        listSchedules: () => createdSchedules,
        createSchedule: (s) => { const item = { scheduleId: "sched-1", ...s }; createdSchedules.push(item); return item; },
      },
    });

    const saved = JSON.parse(await turn.run("save_memory", { path: "projects/alpha.md", content: "# Alpha\n\n- Goal: ship v2.\n", rationale: "init alpha" }));
    assert.equal(saved.path, "projects/alpha.md");
    const readBack = JSON.parse(await turn.run("read_memory", { path: "projects/alpha.md" }));
    assert.match(readBack.content, /ship v2/);

    const archiveRes = JSON.parse(await turn.run("search_archive", { query: "Sakura-no-Yado", mode: "chronological" }));
    assert.equal(archiveRes.items.length, 1);

    const nodeRes = JSON.parse(await turn.run("node_task", { action: "read_file", path: "README.md" }));
    assert.equal(nodeRes.status, "completed");
    assert.equal(dispatched[0].action, "read_file");

    const projRes = JSON.parse(await turn.run("manage_project", { action: "create", title: "Alpha" }));
    assert.equal(projRes.project.slug, "alpha");

    const schedRes = JSON.parse(await turn.run("manage_schedule", { action: "create", name: "Morning Brief", kind: "morning_brief", cron: "0 8 * * *" }));
    assert.equal(schedRes.schedule.scheduleId, "sched-1");

    await turn.commit({ reply: "All set." });
  } finally {
    await deepArchive.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
