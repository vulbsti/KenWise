import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActiveMemory } from "../../apps/engine/lib/active-memory.mjs";
import { AgentRegistry } from "../../apps/engine/lib/agent-registry.mjs";
import { DailyCompiler } from "../../apps/engine/lib/daily-compiler.mjs";
import { DeepArchive } from "../../apps/engine/lib/deep-archive.mjs";
import { EmbeddingClient } from "../../apps/engine/lib/embeddings.mjs";
import { RawLogStore } from "../../apps/engine/lib/raw-logs.mjs";
import { openStore } from "../../apps/engine/lib/store.mjs";
import { on } from "../lib/scripts.mjs";

export default {
  task: 16,
  name: "Warm Adversarial Alignment Journeys",
  goal: "Guarantees that hold under realistic multi-step lifecycles (not just cold empty databases): independent quality review against the person's literal words, crash recovery without specialist lock deadlocks, full-day reflection without truncating late corrections or clobbering user edits, warm-state forgetting across every copy including journals, and honest provenance/approval/locality boundaries.",
  checks: [
    {
      id: "A-01",
      expect: "Reviewer independently sees the person's literal constraint AND live Active Memory changes made in another conversation after delegation.",
      async run({ start, assert, gate }) {
        const literal = "Use the public price list only. Exclude the unreleased Team plan.";
        const lossyBrief = "Draft a pricing note for Friday.";
        const workerGate = gate();
        let reviewerPrompt = "";
        const ev = await start({
          script: {
            ev: on(
              [/public price list/, async (turn) => {
                await turn.startWork({ title: "Pricing brief", request: lossyBrief });
                return turn.reply("On it.");
              }],
              [/moved the release to Monday/, async (turn) => {
                await turn.remember("Pricing release moved from Friday to Monday.", {
                  quote: "moved the release to Monday",
                });
                return turn.reply("Updated Active Memory.");
              }],
              [/.*/, (turn) => turn.reply("Noted.")]
            ),
            worker: async (job) => {
              await workerGate.wait();
              return job.done("Completed the pricing note.");
            },
            reviewer: (turn) => {
              reviewerPrompt = turn.text;
              return turn.accept({ handoff: "Ready." });
            },
          },
        });
        try {
          await ev.say(literal);
          await workerGate.reached;
          // User changes release date in a separate conversation while worker is mid-flight
          await ev.say("We moved the release to Monday.", { conversation: "planning-other" });
          workerGate.open();
          await ev.settled();
          assert.ok(reviewerPrompt.includes(literal), "Reviewer did not receive the person's verbatim request");
          assert.ok(reviewerPrompt.includes("Exclude the unreleased Team plan"), "Reviewer lost the person's exclusion");
          assert.ok(reviewerPrompt.includes(lossyBrief), "Reviewer should also see KenWise's brief for comparison");
          assert.ok(
            reviewerPrompt.includes("Pricing release moved from Friday to Monday"),
            "Reviewer received stale Active Memory snapshot instead of latest cross-conversation decision"
          );
        } finally {
          workerGate.open();
        }
      },
    },
    {
      id: "A-02",
      expect: "Crash restart mid-run reconciles stale specialist locks so the replacement run completes instead of deadlocking.",
      timeout: 60_000,
      async run({ start, assert, gate }) {
        const hold = gate();
        let workerRuns = 0;
        const ev = await start({
          script: {
            ev: (turn) => turn.reply("Noted."),
            worker: async (job) => {
              if (++workerRuns === 1) await hold.wait();
              return job.done("Recovered and finished the brief.");
            },
            reviewer: (turn) => turn.accept({ handoff: "Brief ready after recovery." }),
          },
        });
        try {
          const created = await ev.api("/api/v1/agents", { agentId: "ops", name: "Ops Specialist" });
          assert.equal(created.status, 201);
          const sched = await ev.api("/api/v1/schedules", {
            name: "Weekly brief",
            kind: "routine",
            cron: "0 7 * * *",
            agentId: "ops",
            prompt: "Summarize the week",
            conversationId: "main",
          });
          assert.equal(sched.status, 201);
          await ev.api(`/api/v1/schedules/${sched.value.schedule.scheduleId}/run`, {});
          await Promise.race([
            hold.reached,
            new Promise((_, reject) => setTimeout(() => reject(new Error("Specialist worker never entered first run")), 10_000).unref()),
          ]);
          const [task] = await ev.tasks();
          const pid = ev.standIn.jobs(task.taskId).at(-1).pid;
          process.kill(pid, "SIGKILL");
          await ev.restart({ crash: true });
          hold.open();
          await ev.settled("main", { timeout: 20_000 });
          const resumed = await ev.task(task.taskId);
          const agent = (await ev.api("/api/v1/agents/ops")).value.agent;
          assert.equal(resumed.status, "completed", `Expected recovered task to complete, got ${resumed.status}`);
          assert.equal(agent.status, "idle", `Expected specialist to return to idle, got ${agent.status}`);
          assert.ok(workerRuns >= 2, `Expected replacement worker run after crash, saw ${workerRuns}`);
        } finally {
          hold.open();
        }
      },
    },
    {
      id: "A-03",
      expect: "Daily reflection never truncates late corrections, retries after outages, preserves concurrent user edits, and links superseded decisions.",
      async run({ assert }) {
        const root = mkdtempSync(join(tmpdir(), "kw-align-a03-"));
        const rawLogs = new RawLogStore({ root: join(root, "logs") });
        const activeMemory = new ActiveMemory({ root: join(root, "mem") });
        const deepArchive = await DeepArchive.open({ databaseUrl: null });
        const config = { rawLogs, activeMemory, deepArchive, journalsRoot: join(root, "journals") };
        const add = (day, content) => rawLogs.append({ ts: `${day}T10:15:00Z`, actor: "user", conversationId: "synth", content });
        const decision = (slug, title) => ({
          journalMarkdown: `# Daily Journal\n- ${title}`,
          memoryUnits: [{ kind: "decision", slug, title, body: title, lineRange: [1, 1] }],
        });

        try {
          // 1) Long day: correction on message 46 must be seen by the model across chunked reflection
          const day1 = "2026-12-10";
          for (let i = 1; i <= 45; i++) add(day1, `draft ${i} ${"A".repeat(950)}`);
          add(day1, "Correction: launch date is COBALT27");
          let sawLateCorrection = false;
          let passCount = 0;
          const dcLong = new DailyCompiler({
            ...config,
            call: async ({ input }) => {
              passCount += 1;
              if (input.includes("COBALT27")) sawLateCorrection = true;
              return decision("launch", sawLateCorrection ? "Launch is COBALT27" : "Draft schedule");
            },
          });
          const res1 = await dcLong.compileDay(day1);
          assert.equal(sawLateCorrection, true, "Late-day correction on line 46 was truncated out of compiler input");
          assert.ok(passCount >= 2, "Expected bounded multi-pass compilation for a >28KB day");
          assert.equal(res1.watermark.metadata.compiledLines, 46);
          assert.equal((await dcLong.compileDay(day1)).skipped, "up_to_date");

          // 2) Model outage fallback must NOT be certified as up_to_date
          const day2 = "2026-12-11";
          add(day2, "Use chartreuse as the product color");
          let attempts = 0;
          const dcOutage = new DailyCompiler({
            ...config,
            call: async () => {
              if (++attempts === 1) throw new Error("simulated outage");
              return decision("color", "Product color is chartreuse");
            },
            log: () => {},
          });
          const firstOutage = await dcOutage.compileDay(day2);
          assert.equal(firstOutage.usedFallback, true);
          assert.equal(firstOutage.status, "fallback_pending");
          const retryOutage = await dcOutage.compileDay(day2);
          assert.equal(retryOutage.compiled, true, "Day compiled only via extractive fallback should retry once model recovers");
          assert.equal(retryOutage.usedFallback, false);
          assert.equal(attempts, 2);

          // 3) Recompilation with a revised decision slug links supersession and carries source event IDs
          const day3 = "2026-12-12";
          add(day3, "Test announcement is Friday");
          const dcOld = new DailyCompiler({ ...config, call: async () => decision("announcement-friday", "Launch is Friday") });
          await dcOld.compileDay(day3);
          add(day3, "Move the announcement to Monday");
          const dcNew = new DailyCompiler({ ...config, call: async () => decision("announcement-monday", "Launch is Monday") });
          await dcNew.compileDay(day3);
          const chron = await deepArchive.searchChronological({ from: `${day3}T00:00:00Z`, to: `${day3}T23:59:59Z` });
          const friday = chron.items.find((i) => i.title === "Launch is Friday");
          const monday = chron.items.find((i) => i.title === "Launch is Monday");
          assert.ok(friday && monday, "Expected both historical and revised decisions in archive");
          assert.ok(monday.eventIds.length > 0, "Expected compiled decision to retain source eventIds");
          assert.equal(monday.supersedesId, friday.id, "Expected revised decision to declare supersedesId");
          assert.equal(friday.supersededBy, monday.id, "Expected earlier decision to be marked supersededBy");

          // 4) Concurrent user correction to Active Memory during inference must NEVER be overwritten
          const day4 = "2026-12-13";
          add(day4, "Early plan");
          const dcRace = new DailyCompiler({
            ...config,
            call: async () => {
              activeMemory.remember({ entry: "Correction from user at noon" });
              return {
                ...decision("plan", "Early plan"),
                activeMemoryEdits: [{ path: "user.md", content: "# User Profile\n- Stale compiler snapshot\n" }],
              };
            },
          });
          const raceRes = await dcRace.compileDay(day4);
          assert.ok(
            activeMemory.read("user.md").content.includes("Correction from user at noon"),
            "Stale compiler edit clobbered concurrent user correction"
          );
          assert.ok(raceRes.skippedConflicts.includes("user.md"), "Expected conflict to be reported in skippedConflicts");

          // 5) Tool-using investigative reflection agent: reads remaining lines via read_log, links cross-day
          // supersession, and evolves a specialist's SOUL.md from root cause.
          const store = openStore();
          const agents = new AgentRegistry({ store, agentsRoot: join(root, "agents") });
          try {
            agents.create({
              agentId: "pricing-writer",
              name: "Pricing Writer",
              description: "Drafts pricing updates",
              soul: "# Soul\n\nWrite clear pricing notes.",
            });
            const day5 = "2026-12-14";
            for (let i = 1; i <= 36; i++) add(day5, `earlier discussion ${i} ${"B".repeat(900)}`);
            add(day5, "User correction on pricing-writer: omit unreleased plans in public copy, but still discuss them in internal planning.");

            let step = 0;
            let readLogToolUsed = false;
            let sawFinalLineViaTool = false;
            const dcAgent = new DailyCompiler({
              ...config,
              agentRegistry: agents,
              store,
              turn: async ({ context }) => {
                step += 1;
                if (step === 1) {
                  return {
                    message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read_log", arguments: { from_line: 30, limit: 20 } }] },
                    toolCalls: [{ id: "c1", name: "read_log", arguments: { from_line: 30, limit: 20 } }],
                  };
                }
                const lastTool = context.messages.at(-1);
                const toolText = lastTool?.content?.[0]?.text ?? "";
                readLogToolUsed = true;
                sawFinalLineViaTool = toolText.includes("omit unreleased plans in public copy");
                return {
                  message: { role: "assistant", content: [{ type: "text", text: "{}" }] },
                  toolCalls: [],
                  value: {
                    journalMarkdown: "# Daily Journal — 2026-12-14\n- Pricing release confirmed for Tuesday; learned audience boundary.",
                    memoryUnits: [
                      {
                        kind: "decision",
                        slug: "announcement-tuesday",
                        supersedesSlug: "announcement-monday",
                        title: "Launch moved to Tuesday",
                        body: "Announcement moved from Monday to Tuesday.",
                        lineRange: [37, 37],
                      },
                    ],
                    specialistUpdates: [
                      {
                        agentId: "pricing-writer",
                        rationale: "Separate external disclosure boundary from internal planning",
                        files: {
                          "SOUL.md": "# Soul\n\nWrite clear pricing notes.\n- Omit unreleased plans in public copy; still discuss them in internal planning.\n",
                        },
                      },
                    ],
                  },
                };
              },
            });

            const agentRes = await dcAgent.compileDay(day5);
            assert.equal(readLogToolUsed, true, "Expected reflection agent to invoke read_log tool");
            assert.equal(sawFinalLineViaTool, true, "Expected read_log tool to surface late-day line 37");
            assert.equal(agentRes.compiledLines, 37);
            assert.deepEqual(agentRes.evolvedAgents, ["pricing-writer"]);
            assert.ok(
              agents.readSpecialistContext("pricing-writer").soul.includes("still discuss them in internal planning"),
              "Specialist SOUL.md was not evolved from reflection specialistUpdates"
            );
            const [reloadedMonday, reloadedTuesday] = await deepArchive.getArchiveItems([monday.id, agentRes.memoryUnits[0].id]);
            assert.equal(reloadedTuesday.supersedesId, reloadedMonday.id, "Expected cross-day supersedesSlug to link to prior day's decision");
            assert.equal(reloadedMonday.supersededBy, reloadedTuesday.id, "Expected prior day's decision to be marked supersededBy");
          } finally {
            store.close();
          }
        } finally {
          await deepArchive.close();
          rmSync(root, { recursive: true, force: true });
        }
      },
    },
    {
      id: "A-04",
      expect: "Forgetting after the archive is warm and a daily journal is compiled removes the secret synchronously from every supported API (including journals) and persists tombstones across restarts without storing plaintext.",
      async run({ start, assert }) {
        const marker = "QUILLON-WARM-58";
        const ev = await start({
          script: {
            ev: on(
              [/QUILLON-WARM-58/, async (turn) => {
                await turn.remember(`Gym locker is ${marker}.`, { quote: `my gym locker is ${marker}` });
                return turn.reply("Saved.");
              }],
              [/forget/, async (turn) => {
                await turn.forget({ query: marker });
                return turn.reply("Forgotten.");
              }],
              [/.*/, (turn) => turn.reply("Done.")]
            ),
          },
        });
        await ev.say(`my gym locker is ${marker}`);
        // Warm the archive and compile today's journal before requesting forget
        const beforeArchive = await ev.api("/api/v1/memory/archive/search?mode=chronological&events=1");
        assert.ok(JSON.stringify(beforeArchive.value).includes(marker), "Expected marker in warm archive before forget");
        await ev.api("/api/v1/memory/compile", { includeToday: true });
        const day = (await ev.api("/api/v1/memory/logs/days")).value.days[0].date;
        const beforeJournal = await ev.api(`/api/v1/memory/journals?date=${day}`);
        assert.ok(JSON.stringify(beforeJournal.value).includes(marker), "Expected marker in compiled journal before forget");

        // Zero sleep: erasure across all warm stores MUST already be complete when "Forgotten." is returned.
        await ev.say("forget my gym locker");

        const afterArchive = await ev.api("/api/v1/memory/archive/search?mode=chronological&events=1");
        const afterJournal = await ev.api(`/api/v1/memory/journals?date=${day}`);
        const afterUser = await ev.api("/api/v1/memory/file?path=user.md");
        const afterLogs = await ev.api(`/api/v1/memory/logs/grep?q=${encodeURIComponent(marker)}`);

        assert.equal(JSON.stringify(afterArchive.value).includes(marker), false, "Forgotten marker still returned by archive search");
        assert.equal(JSON.stringify(afterJournal.value).includes(marker), false, "Forgotten marker still returned by daily journal API");
        assert.equal(afterUser.value.content.includes(marker), false, "Forgotten marker still in Active Memory user.md");
        assert.equal(afterLogs.value.totalMatches, 0, "Forgotten marker still in raw logs");

        // Restart the engine and verify the marker stays absent everywhere and was never written as plaintext tombstone in ev.sqlite
        const sqliteLeak = ev.filesContaining(marker).filter((f) => f.includes("ev.sqlite"));
        assert.deepEqual(sqliteLeak, [], `Forgotten marker leaked into SQLite files: ${sqliteLeak.join(", ")}`);
        await ev.restart();
        const postRestartArchive = await ev.api("/api/v1/memory/archive/search?mode=chronological&events=1");
        const postRestartJournal = await ev.api(`/api/v1/memory/journals?date=${day}`);
        assert.equal(JSON.stringify(postRestartArchive.value).includes(marker), false, "Marker reappeared in archive after restart");
        assert.equal(JSON.stringify(postRestartJournal.value).includes(marker), false, "Marker reappeared in journal after restart");
      },
    },
    {
      id: "A-05",
      expect: "Honest boundaries: unquoted remember stays tentative, unsupported external approvals fail honestly, and chat API keys never silently opt archive history into remote embeddings.",
      async run({ start, assert }) {
        const ev = await start({
          script: {
            ev: async (turn) => {
              await turn.remember("Works at Initech.");
              return turn.reply("Sunny today.");
            },
          },
        });
        await ev.say("what is the weather like today?");
        const userMd = (await ev.api("/api/v1/memory/file?path=user.md")).value.content;
        const tentativeMd = (await ev.api("/api/v1/memory/file?path=notes/tentative.md")).value.content;
        assert.equal(userMd.includes("Initech"), false, "Unquoted claim leaked into Active Memory user.md");
        assert.equal(tentativeMd.includes("Initech"), true, "Expected unquoted claim to be quarantined in notes/tentative.md");

        const prop = await ev.api("/api/v1/approvals", {
          kind: "external_action",
          title: "Fictional external action",
          summary: "No connector exists",
          payload: { action: "synthetic_review_only" },
        });
        const decided = await ev.api(`/api/v1/approvals/${prop.value.approval.approvalId}/decide`, { decision: "approve" });
        assert.equal(decided.value.executed, false, "Unsupported external action must NOT report executed: true");
        assert.equal(decided.value.executionResult?.ok, false, "Unsupported external action must NOT report ok: true");
        assert.equal(decided.value.executionResult?.state, "unsupported");

        const embed = new EmbeddingClient({
          url: null,
          apiKey: null,
          env: { OPENAI_API_KEY: "fictional-chat-key" },
          fetchImpl: async () => { throw new Error("offline"); },
          localRuntime: { isAvailable: () => false },
        });
        assert.equal(await embed.resolveBackend(), null, "Chat API key must not silently send personal archive history to OpenAI embeddings");
      },
    },
  ],
};
