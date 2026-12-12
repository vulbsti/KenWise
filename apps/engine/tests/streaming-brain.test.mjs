import test from "node:test";
import assert from "node:assert/strict";
import { Connections } from "../lib/connections.mjs";
import { modelTurn, useConnections, userMessage } from "../lib/ev-model.mjs";
import { SYSTEM_PROMPT, TOOLS, buildTurnContext, takeTurn } from "../lib/ev-main-agent.mjs";

const EXECUTION_TOOL = /exec|shell|bash|command|run_|write|edit|patch|browser|click|fetch|http/i;

function streamingResponse(chunks, delayMs = 12) {
  const full = chunks.join("");
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: full, annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
    ...chunks.map((delta) => ({ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta })),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 20, output_tokens: chunks.length, total_tokens: 20 + chunks.length } } }
  ];
  return new Response(new ReadableStream({
    async start(controller) {
      for (const event of events) {
        controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs));
      }
      controller.close();
    }
  }), { headers: { "Content-Type": "text/event-stream" } });
}

test("buildTurnContext keeps stable prefix byte-identical, passes real multi-turn messages, and puts volatile state last", () => {
  const shared = {
    activeMemory: "# Active Memory\n- user.md\n- projects/kenwise.md",
    agents: "- finance-manager (Finance Manager)",
    files: "~/proj",
    recentMessages: [
      { role: "user", content: "What is our Q2 target?", createdAt: "2026-12-12T09:00:00Z" },
      { role: "assistant", content: "$2M ARR.", createdAt: "2026-12-12T09:00:05Z" }
    ]
  };
  const first = buildTurnContext({ ...shared, now: new Date("2026-12-12T10:00:00Z"), work: "[work:1] Pricing: running", message: "status?" });
  const second = buildTurnContext({ ...shared, now: new Date("2026-12-12T10:15:00Z"), work: "[work:1] Pricing: completed", message: "ship it" });

  assert.equal(first.systemPrompt, second.systemPrompt);
  assert.ok(first.systemPrompt.startsWith(SYSTEM_PROMPT));
  assert.ok(first.systemPrompt.includes("projects/kenwise.md"));
  assert.ok(!first.systemPrompt.includes("2026-12-12"));

  assert.equal(first.messages.length, 3);
  assert.equal(first.messages[0].role, "user");
  assert.equal(first.messages[1].role, "assistant");
  assert.ok(Array.isArray(first.messages[1].content) && first.messages[1].content[0].type === "text");
  assert.equal(first.messages[2].role, "user");
  assert.ok(first.messages[2].content.includes("Work in this conversation"));
  assert.ok(first.messages[2].content.endsWith("Their new message:\nstatus?"));

  // Coordinator tools must never trip EXECUTION_TOOL (verify T-05) and start_work.model stays optional.
  assert.deepEqual(TOOLS.map((t) => t.name).filter((name) => EXECUTION_TOOL.test(name)), []);
  assert.ok(!TOOLS.find((t) => t.name === "start_work").parameters.required.includes("model"));
});

test("takeTurn streams incremental deltas and emits tool_status running/done/error", async () => {
  let step = 0;
  const fetchImpl = async () => {
    step++;
    if (step === 1) {
      const fcOk = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_memory", arguments: JSON.stringify({ path: "user.md" }), status: "completed" };
      const fcErr = { type: "function_call", id: "fc_2", call_id: "call_2", name: "search_archive", arguments: JSON.stringify({ query: "budget" }), status: "completed" };
      const events = [
        { type: "response.created", response: { id: "resp_0", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...fcOk, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: fcOk.arguments },
        { type: "response.output_item.done", output_index: 0, item: fcOk },
        { type: "response.output_item.added", output_index: 1, item: { ...fcErr, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_2", delta: fcErr.arguments },
        { type: "response.output_item.done", output_index: 1, item: fcErr },
        { type: "response.completed", response: { id: "resp_0", status: "completed", output: [fcOk, fcErr], usage: { input_tokens: 15, output_tokens: 8, total_tokens: 23 } } }
      ];
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    }
    return streamingResponse(["All", " ", "clear", "."], 12);
  };

  const deltas = [];
  const deltaAt = [];
  const statuses = [];
  const started = Date.now();
  const ctx = buildTurnContext({ message: "check my budget notes" });
  const result = await takeTurn({
    systemPrompt: ctx.systemPrompt,
    messages: ctx.messages,
    run: async (name) => {
      if (name === "read_memory") return "# User\nConcise.";
      throw new Error("archive unavailable");
    },
    session: "streaming-brain-test",
    apiKey: "test",
    fetchImpl,
    retryDelaysMs: [],
    onDelta: (delta) => { deltas.push(delta); deltaAt.push(Date.now() - started); },
    onToolStatus: (status) => statuses.push(status)
  });

  assert.deepEqual(statuses, [
    { tool: "read_memory", label: "Reading memory/user.md...", state: "running" },
    { tool: "read_memory", label: "Reading memory/user.md...", state: "done" },
    { tool: "search_archive", label: 'Searching archive for "budget"...', state: "running" },
    { tool: "search_archive", label: 'Searching archive for "budget"...', state: "error" }
  ]);
  assert.deepEqual(deltas, ["All", " ", "clear", "."]);
  assert.equal(result.text, "All clear.");
  assert.equal(result.streamed, true);
  assert.ok(deltaAt.at(-1) > deltaAt[0], "deltas arrived incrementally rather than buffered");
});

test("modelTurn retries cleanly when a stream closes without a final message, and falls back when .stream is absent", async () => {
  let attempts = 0;
  const mockModel = { id: "mock", name: "mock", provider: "mock", api: "openai-responses", baseUrl: "http://mock", maxTokens: 100 };
  const okMessage = { role: "assistant", content: [{ type: "text", text: "recovered" }], stopReason: "stop", usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 } };

  try {
    useConnections({
      scanned: Promise.resolve(),
      ensureProvider() {},
      models: {
        getModel: () => mockModel,
        stream() {
          attempts++;
          return {
            async *[Symbol.asyncIterator]() {
              if (attempts > 1) {
                yield { type: "text_delta", delta: "recovered" };
                yield { type: "done", message: okMessage };
              }
            },
            async result() { return attempts === 1 ? null : okMessage; }
          };
        }
      }
    });

    const deltas = [];
    const recovered = await modelTurn({
      context: { messages: [userMessage("hi")] },
      session: "null-stream-retry",
      code: "MAIN_AGENT_UNAVAILABLE",
      label: "main-agent",
      spec: "mock/mock",
      apiKey: "k",
      retryDelaysMs: [0],
      onDelta: (d) => deltas.push(d)
    });
    assert.equal(attempts, 2);
    assert.equal(recovered.text, "recovered");
    assert.deepEqual(deltas, ["recovered"]);

    // Provider without .stream falls back to .complete and still emits onDelta.
    useConnections({
      scanned: Promise.resolve(),
      ensureProvider() {},
      models: {
        getModel: () => mockModel,
        async complete() { return okMessage; }
      }
    });
    const fallbackDeltas = [];
    const fallback = await modelTurn({
      context: { messages: [userMessage("hi")] },
      session: "complete-fallback",
      code: "MAIN_AGENT_UNAVAILABLE",
      label: "main-agent",
      spec: "mock/mock",
      apiKey: "k",
      retryDelaysMs: [],
      onDelta: (d) => fallbackDeltas.push(d)
    });
    assert.equal(fallback.text, "recovered");
    assert.deepEqual(fallbackDeltas, ["recovered"]);
  } finally {
    useConnections(new Connections());
  }
});
