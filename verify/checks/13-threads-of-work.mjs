import { on } from "../lib/scripts.mjs";

export default {
  task: 13,
  name: "Explicit Projects & Proactive Schedules",
  goal: "Explicit Projects replace brittle background thread-filing LLMs: every project binds a folder, Active Memory file (projects/<slug>.md), and optional specialist. Proactive Schedules (morning brief, reminders, routines, consolidation) trigger cleanly, emit real-time ActionCards over SSE, and resolve with explicit user consent.",
  live: [],
  checks: [
    {
      id: "G-01",
      expect: "Creating a Project auto-seeds projects/<slug>.md in Active Memory and lists it in INDEX.md.",
      async run({ start, assert }) {
        const ev = await start();
        const created = await ev.api("/api/v1/projects", { title: "Launch Q3", description: "Release plan and checklist." });
        assert.ok(created.ok && created.value?.project, `POST /api/v1/projects failed: ${created.value?.error}`);
        const { project } = created.value;
        assert.equal(project.memoryPath, `projects/${project.slug}.md`);
        const memFile = await ev.api(`/api/v1/memory/file?path=${encodeURIComponent(project.memoryPath)}`);
        assert.ok(memFile.ok && memFile.value?.content?.includes("Launch Q3"), "Project Active Memory file was not seeded");
        const idx = (await ev.api("/api/v1/memory/index")).value?.content ?? "";
        assert.ok(idx.includes(project.memoryPath), "INDEX.md does not reference the seeded project memory file");
      }
    },
    {
      id: "G-02",
      expect: "Coordinator manage_project tool creates and lists Projects cleanly in-turn.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: on(
            [/create project/, async (turn) => {
              await turn.manageProject({ action: "create", title: "Home Solar", description: "Compare installer quotes." });
              const listed = await turn.manageProject({ action: "list" });
              return turn.reply(listed.text.includes("Home Solar") ? "Created Home Solar." : "Failed.");
            }]
          )
        } });
        const ans = await ev.say("create project Home Solar");
        assert.equal(ans.reply, "Created Home Solar.");
        const { value } = await ev.api("/api/v1/projects");
        assert.ok(value.projects.some((p) => p.title === "Home Solar"), "Project created by tool is not persisted");
      }
    },
    {
      id: "G-07",
      expect: "Updating and deleting a Project persists cleanly without losing unrelated Active Memory.",
      async run({ start, assert }) {
        const ev = await start();
        await ev.api("/api/v1/memory/file", { path: "user.md", content: "# User Profile\n\n- Keep this note safe.\n", rationale: "seed" }, "PUT");
        const { value: { project } } = await ev.api("/api/v1/projects", { title: "Draft Deck", description: "v1" });
        const updated = await ev.api(`/api/v1/projects/${encodeURIComponent(project.projectId)}`, { title: "Board Deck", description: "v2" }, "PATCH");
        assert.ok(updated.ok && updated.value.project.title === "Board Deck", "PATCH /api/v1/projects/:id failed");
        const removed = await ev.api(`/api/v1/projects/${encodeURIComponent(project.projectId)}`, undefined, "DELETE");
        assert.ok(removed.ok && removed.value.deleted, "DELETE /api/v1/projects/:id failed");
        const list = (await ev.api("/api/v1/projects")).value.projects;
        assert.ok(!list.some((p) => p.projectId === project.projectId), "Deleted project still appears");
        const userMd = (await ev.api("/api/v1/memory/file?path=user.md")).value.content;
        assert.match(userMd, /Keep this note safe/, "Deleting a project affected unrelated user.md");
      }
    },
    {
      id: "G-03",
      expect: "Creating a Schedule and triggering run-now emits an ActionCard over SSE and records the run.",
      async run({ start, assert }) {
        const ev = await start();
        const live = await ev.stream({ conversation: "main" });
        try {
          await live.until("opening snapshot", (f) => f.type === "snapshot");
          const created = await ev.api("/api/v1/schedules", {
            name: "Morning Brief",
            kind: "morning_brief",
            cron: "0 8 * * *",
            prompt: "Summarize today's top priorities.",
            conversationId: "main",
          });
          assert.ok(created.ok && created.value?.schedule, `POST /api/v1/schedules failed: ${created.value?.error}`);
          const { schedule } = created.value;
          const run = await ev.api(`/api/v1/schedules/${encodeURIComponent(schedule.scheduleId)}/run`, {});
          assert.ok(run.ok && run.value?.actionCard, `Schedule run did not emit an ActionCard: ${JSON.stringify(run.value)}`);
          const cardFrame = await live.until("action_card SSE event", (f) =>
            f.type === "action_card" || (f.data?.actionCards ?? []).some((c) => c.cardId === run.value.actionCard.cardId)
          , { timeout: 5_000 });
          assert.ok(cardFrame, "ActionCard was not pushed over SSE");
        } finally { live.close(); }
      }
    },
    {
      id: "G-04",
      expect: "Resolving an ActionCard executes its action on accept and marks dismissed cards without executing.",
      async run({ start, assert }) {
        const ev = await start({ script: { ev: (turn) => turn.reply("Brief delivered.") } });
        const s1 = (await ev.api("/api/v1/schedules", { name: "Daily Check", kind: "morning_brief", cron: "0 9 * * *", prompt: "Give daily check", conversationId: "main" })).value.schedule;
        const r1 = (await ev.api(`/api/v1/schedules/${encodeURIComponent(s1.scheduleId)}/run`, {})).value;
        const accepted = await ev.api(`/api/v1/action-cards/${encodeURIComponent(r1.actionCard.cardId)}/resolve`, { decision: "accept" });
        assert.ok(accepted.ok && accepted.value.card.status === "accepted" && accepted.value.executed, "Accepting ActionCard did not execute");
        await ev.until("ActionCard prompt to be answered", async () => (await ev.fromEV("main")).some((m) => m.content === "Brief delivered."));

        const r2 = (await ev.api(`/api/v1/schedules/${encodeURIComponent(s1.scheduleId)}/run`, {})).value;
        const dismissed = await ev.api(`/api/v1/action-cards/${encodeURIComponent(r2.actionCard.cardId)}/resolve`, { decision: "dismiss" });
        assert.ok(dismissed.ok && dismissed.value.card.status === "dismissed" && !dismissed.value.executed, "Dismissing ActionCard failed");
      }
    },
    {
      id: "G-05",
      expect: "Coordinator manage_schedule tool creates, lists, and deletes Schedules without delaying replies.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: async (turn) => {
            const c = await turn.manageSchedule({ action: "create", name: "Weekly Sync", kind: "reminder", cron: "0 10 * * 1", prompt: "Prep weekly sync notes" });
            const id = c.value?.schedule?.scheduleId;
            const l = await turn.manageSchedule({ action: "list" });
            if (id) await turn.manageSchedule({ action: "delete", schedule_id: id });
            return turn.reply(l.text.includes("Weekly Sync") ? "Schedule managed." : "Missing.");
          }
        } });
        const ans = await ev.say("remind me every Monday at 10 about weekly sync");
        assert.equal(ans.reply, "Schedule managed.");
        assert.equal((await ev.api("/api/v1/schedules")).value.schedules.length, 0);
      }
    },
    {
      id: "G-06",
      expect: "Deleting a Schedule removes it cleanly and rejects subsequent runs.",
      async run({ start, assert }) {
        const ev = await start();
        const s = (await ev.api("/api/v1/schedules", { name: "Temp Watch", kind: "reminder", cron: "0 7 * * *", prompt: "Check inbox" })).value.schedule;
        const del = await ev.api(`/api/v1/schedules/${encodeURIComponent(s.scheduleId)}`, undefined, "DELETE");
        assert.ok(del.ok && del.value.deleted, "DELETE /api/v1/schedules/:id failed");
        const after = await ev.api(`/api/v1/schedules/${encodeURIComponent(s.scheduleId)}/run`, {});
        assert.equal(after.status, 404, "Deleted schedule could still be triggered");
      }
    }
  ]
};
