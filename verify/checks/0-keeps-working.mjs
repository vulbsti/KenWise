import { memoryShown } from "../lib/protocol.mjs";
import { on, passOn, remembersAndForgets, said, work } from "../lib/scripts.mjs";

export default {
  task: null,
  name: "Guarantees that hold whatever EV decides",
  goal: "These are not decisions, so they are allowed to be fixed: nothing the person said or EV made is lost, only finished work reaches them, what they asked to forget is gone, and nobody else can talk to EV. They hold today and may not break while the insides are rebuilt.",
  checks: [
    {
      id: "K-02",
      expect: "Work that EV starts runs to a result, and the result and its file reach the conversation.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: work("Tide poem"),
          worker: (job) => job.done("The poem is in poem.md.", { files: { "poem.md": "The tide comes in.\n" }, deliverables: [{ path: "poem.md", title: "Poem" }] })
        } });
        const turn = await ev.say("write me a short poem about tides");
        assert.ok(turn.taskId, "The request did not start a task");
        const [task] = await ev.settled();
        assert.equal(task.status, "completed", `The task ended as ${task.status}: ${task.error?.message ?? ""}`);
        assert.equal((await ev.work()).length, 1, "EV started one piece of work and more than one appeared");
        assert.equal(task.artifacts?.length, 1, "The file the agent delivered is not attached to the task");
        const file = await fetch(`${ev.baseUrl}/api/assistant/artifacts/${encodeURIComponent(task.artifacts[0].artifactId)}`, { headers: { Authorization: "Bearer verify-token" } });
        assert.equal(await file.text(), "The tide comes in.\n", "The delivered file does not download with the agent's contents");
        await ev.until("EV to say the work is done", async () => (await said(ev)).some((text) => /Tide poem/.test(text) && /done/i.test(text)));
      }
    },
    {
      id: "K-03",
      expect: "Work the reviewer sends back returns to the same agent with the feedback, and the person hears only about the accepted version.",
      async run({ start, assert }) {
        let round = 0;
        const ev = await start({ script: {
          ev: work("Pricing summary"),
          worker: (job) => job.done(job.kind === "revision" ? "Summary with the pricing table." : "Summary, no table yet."),
          reviewer: (turn) => ++round === 1 ? turn.revise({ missing: ["The pricing table is missing."], feedback: ["Add the pricing table."] }) : turn.accept({ handoff: "The summary with its pricing table is ready." })
        } });
        const { taskId } = await ev.say("summarise the pricing of our three plans");
        const [task] = await ev.settled();
        const jobs = ev.standIn.jobs(taskId);
        assert.equal(jobs.length, 2, `The agent ran ${jobs.length} time(s); expected a first attempt and one revision`);
        assert.equal(jobs[1].kind, "revision", "The second run was not a revision of the first");
        assert.match(jobs[1].prompt, /Add the pricing table/, "The reviewer's feedback did not reach the agent");
        assert.equal(task.result?.report?.answer, "Summary with the pricing table.", "The delivered result is not the accepted version");
        const done = (await ev.fromEV()).filter((message) => /Pricing summary/.test(message.content));
        assert.equal(done.length, 1, `The person got ${done.length} messages about this work; expected exactly one, after acceptance`);
        assert.match(done[0].content, /pricing table is ready/, "The message does not describe the accepted result");
      }
    },
    {
      id: "K-04",
      expect: "A question from an agent reaches the person, and when EV reads their next message as the answer, the same work continues with it.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: on([/^the blue one/i, passOn("Order the cover")], [/.*/, work("Order the cover")]),
          worker: (job) => job.kind === "continuation" ? job.done("Ordered the blue cover.") : job.needsInput("Which colour should the cover be?"),
          answer: () => null
        } });
        const { taskId } = await ev.say("sort out a cover for the report");
        await ev.until("the agent's question to reach the person", async () => (await said(ev)).some((text) => /Which colour should the cover be/.test(text)));
        assert.equal((await ev.task(taskId)).status, "waiting", "The task is not waiting for the person");
        await ev.say("the blue one");
        const tasks = await ev.until("the task to finish", async () => { const all = await ev.work(); return all.every((task) => task.status === "completed") ? all : null; });
        assert.equal(tasks.length, 1, "The answer started a second task");
        const jobs = ev.standIn.jobs(taskId);
        assert.match(jobs.at(-1).prompt, /the blue one/i, "The person's answer did not reach the agent");
      }
    },
    {
      id: "K-06",
      expect: "When the model cannot be reached, nothing starts, EV says so once, and the message is not lost.",
      async run({ start, assert }) {
        const ev = await start({ script: { ev: work("Anything") } });
        ev.standIn.outage("ev", 503);
        const first = await ev.say("book the venue for friday", { id: "venue-1" });
        assert.equal((await ev.tasks()).length, 0, "Work started although EV could not think about the message");
        assert.match(first.reply ?? "", /model|think/i, "EV did not tell the person what went wrong");
        const calls = ev.standIn.calls("ev").length;
        await ev.say("book the venue for friday", { id: "venue-1" });
        assert.equal(ev.standIn.calls("ev").length, calls, "Sending the same message again called the model again");
        assert.ok((await ev.conversation()).some((message) => message.role === "user" && /book the venue/.test(message.content)), "The person's message is not in the conversation");
      }
    },
    {
      id: "K-07",
      expect: "Something the person states about themselves is known to KenWise on their next message.",
      async run({ start, assert }) {
        let readOnSecondTurn = "";
        const ev = await start({ script: {
          ev: on(
            [/vegetarian/, async (turn) => { await turn.remember("Is vegetarian.", { quote: "I'm vegetarian" }); return turn.reply("Noted."); }],
            [/dinner/, async (turn) => { readOnSecondTurn = (await turn.readMemory("user.md")).text; return turn.reply("Here are vegetarian ideas."); }]
          )
        } });
        await ev.say("by the way, I'm vegetarian");
        await ev.say("any dinner ideas?");
        assert.match(readOnSecondTurn, /Is vegetarian/, "KenWise could not read what the person stated one message earlier from Active Memory");
      }
    },
    {
      id: "K-08",
      expect: "After \"forget that\", the memory is gone from what KenWise knows and from the memory page.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: on(
            [/MARLOWE-17/, async (turn) => { await turn.remember("Gym locker is MARLOWE-17.", { quote: "my gym locker is MARLOWE-17" }); return turn.reply("Saved."); }],
            [/forget/, async (turn) => { await turn.forget({ query: "MARLOWE-17" }); return turn.reply("Forgotten."); }],
            [/.*/, async (turn) => { const mem = await turn.readMemory("user.md"); return turn.reply(mem.text.includes("MARLOWE-17") ? "Still there." : "Nothing about that."); }]
          )
        } });
        await ev.say("my gym locker is MARLOWE-17");
        assert.ok(JSON.stringify(await ev.memory()).includes("MARLOWE-17"), "The stated fact never reached Active Memory, so there is nothing to forget");
        await ev.say("forget my gym locker");
        assert.ok(!JSON.stringify(await ev.memory()).includes("MARLOWE-17"), "The memory page still shows what the person asked KenWise to forget");
        const answer = await ev.say("what do you know about my gym?");
        assert.equal(answer.reply, "Nothing about that.", "Active Memory still contains the forgotten detail");
        assert.ok(!memoryShown(ev.standIn.calls("ev").at(-1).text).includes("MARLOWE-17"), "KenWise's prompt still contains the forgotten detail");
      }
    },
    {
      id: "K-09",
      expect: "A page on another website cannot talk to EV.",
      async run({ start, assert }) {
        const ev = await start();
        const response = await fetch(`${ev.baseUrl}/api/assistant/memory`, { headers: { Origin: "https://example.com", Authorization: "Bearer verify-token" } });
        assert.equal(response.status, 403, `A request from another origin got HTTP ${response.status}`);
      }
    }
  ]
};
