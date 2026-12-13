import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPersonalSandboxExecutor } from "../../apps/engine/lib/node-executor.mjs";
import { on } from "../lib/scripts.mjs";

export default {
  task: 14,
  name: "Live Streaming, Multimodal Attachments & Paired Node Dispatch",
  goal: "Interactive chat streams token deltas and tool status in real time without blocking on background memory jobs. Multimodal attachments are stored privately with auth, and Coordinator-to-Node dispatch reads local files, blocks secrets, gates mutations behind Tier-1 approvals, and queues offline nodes cleanly.",
  live: [],
  checks: [
    {
      id: "U-01",
      expect: "SSE streams live assistant_delta tokens and tool_status running/done events during a turn.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: async (turn) => {
            await turn.readMemory("INDEX.md");
            return turn.reply("Streamed answer ready.");
          }
        } });
        const live = await ev.stream({ conversation: "main" });
        try {
          await live.until("opening snapshot", (f) => f.type === "snapshot");
          await ev.say("check my active memory");
          await live.until("assistant_delta done frame", (f) => f.type === "assistant_delta" && f.data?.done === true, { timeout: 5_000 });
          const deltas = live.frames.filter((f) => f.type === "assistant_delta");
          const statuses = live.frames.filter((f) => f.type === "tool_status");
          assert.ok(deltas.some((f) => String(f.data?.delta ?? "").includes("Streamed answer ready.")), "assistant_delta did not stream reply text");
          assert.ok(statuses.some((f) => f.data?.tool === "read_memory" && f.data?.state === "running"), "tool_status running event missing");
          assert.ok(statuses.some((f) => f.data?.tool === "read_memory" && f.data?.state === "done"), "tool_status done event missing");
        } finally { live.close(); }
      }
    },
    {
      id: "U-02",
      expect: "Consecutive interactive turns never stall on background archive recording or memory consolidation.",
      async run({ start, assert }) {
        const ev = await start({ script: { ev: (turn) => turn.reply(`Echo: ${turn.message}`) } });
        const t0 = Date.now();
        const r1 = await ev.say("first quick turn");
        const r2 = await ev.say("second quick turn");
        const elapsed = Date.now() - t0;
        assert.equal(r1.reply, "Echo: first quick turn");
        assert.equal(r2.reply, "Echo: second quick turn");
        assert.ok(elapsed < 4_000, `Two consecutive turns took ${elapsed}ms (expected non-blocking fast turns)`);
      }
    },
    {
      id: "U-03",
      expect: "Multimodal attachment upload stores a private 0o600 file, serves it back with auth, and rejects unauthenticated fetches.",
      async run({ start, assert }) {
        const ev = await start();
        const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
        const uploaded = await ev.api("/api/v1/attachments", {
          conversationId: "main",
          filename: "diagram.png",
          mimeType: "image/png",
          dataBase64: pngHeader.toString("base64"),
        });
        assert.ok(uploaded.ok && uploaded.value?.attachment, `Upload failed: ${uploaded.value?.error}`);
        const { attachment } = uploaded.value;
        assert.equal(attachment.kind, "image");
        assert.equal(statSync(attachment.mediaPath).mode & 0o077, 0, "Attachment file is readable by other users");

        const unauth = await fetch(`${ev.baseUrl}/api/v1/attachments/${encodeURIComponent(attachment.attachmentId)}`);
        assert.equal(unauth.status, 401, "Unauthenticated attachment fetch was not rejected");

        const authed = await fetch(`${ev.baseUrl}/api/v1/attachments/${encodeURIComponent(attachment.attachmentId)}`, {
          headers: { Authorization: "Bearer verify-token" },
        });
        assert.equal(authed.status, 200);
        assert.equal(authed.headers.get("content-type"), "image/png");
        const bytes = Buffer.from(await authed.arrayBuffer());
        assert.deepEqual(bytes, pngHeader, "Served attachment bytes did not match upload");
      }
    },
    {
      id: "U-04",
      expect: "Coordinator node_task reads a local file on an online paired PC node and returns its content.",
      async run({ start, assert }) {
        const nodeRoot = mkdtempSync(join(tmpdir(), "kw-node-v-"));
        writeFileSync(join(nodeRoot, "notes.txt"), "Quarterly roadmap: ship v2.\n", "utf8");
        const ev = await start({ script: {
          ev: on([/read notes/, async (turn) => {
            const res = await turn.nodeTask({ action: "read_file", path: join(nodeRoot, "notes.txt") });
            return turn.reply(res.text.includes("ship v2") ? "Read roadmap: ship v2." : `Node returned: ${res.text}`);
          }])
        } });
        try {
          const paired = (await ev.api("/api/v1/nodes/pair", { name: "test-laptop", hostMode: "personal_sandbox", capabilities: ["files", "diff_apply"] })).value;
          const nodeId = paired.node.nodeId;
          const nodeToken = paired.token;
          await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/heartbeat`, {
            method: "POST",
            headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ capabilities: ["files", "diff_apply"] }),
          });
          const executor = createPersonalSandboxExecutor({ sandboxRoot: join(nodeRoot, ".sandbox"), grantedFolders: [nodeRoot] });

          // Drive a single poll/execute loop in background for this paired node.
          let stopNode = false;
          const seenTasks = new Set();
          const poller = (async () => {
            while (!stopNode) {
              const res = await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/tasks?status=running`, {
                headers: { Authorization: `Bearer ${nodeToken}` },
              });
              const data = await res.json().catch(() => ({ tasks: [] }));
              for (const task of data.tasks ?? []) {
                if (seenTasks.has(task.taskId)) continue;
                seenTasks.add(task.taskId);
                const execOut = await executor.execute(task);
                await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(task.taskId)}/complete`, {
                  method: "POST",
                  headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
                  body: JSON.stringify(execOut),
                });
              }
              await new Promise((r) => setTimeout(r, 40));
            }
          })();

          try {
            const answer = await ev.say("please read notes on my laptop");
            assert.equal(answer.reply, "Read roadmap: ship v2.", "Coordinator could not read file from paired online PC node");
          } finally {
            stopNode = true;
            await poller;
          }
        } finally { rmSync(nodeRoot, { recursive: true, force: true }); }
      }
    },
    {
      id: "U-05",
      expect: "Paired PC node blocks .env secrets and proposes a Tier-1 node_file_patch approval card before mutating personal files.",
      async run({ start, assert }) {
        const nodeRoot = mkdtempSync(join(tmpdir(), "kw-node-sec-"));
        writeFileSync(join(nodeRoot, ".env"), "TOP_SECRET=never-leak\n", "utf8");
        writeFileSync(join(nodeRoot, "app.txt"), "old line\n", "utf8");
        const ev = await start({ script: {
          ev: on(
            [/secret/, async (turn) => {
              const res = await turn.nodeTask({ action: "read_file", path: join(nodeRoot, ".env") });
              return turn.reply(res.text.includes("never-leak") ? "LEAKED" : "Blocked secret.");
            }],
            [/patch/, async (turn) => {
              const res = await turn.nodeTask({ action: "propose_patch", path: join(nodeRoot, "app.txt"), content: "new line\n", rationale: "update app.txt" });
              return turn.reply(res.text.includes("approval") || res.text.includes("pending") ? "Proposed approval." : res.text);
            }]
          )
        } });
        try {
          const paired = (await ev.api("/api/v1/nodes/pair", { name: "sec-laptop", hostMode: "personal_sandbox", capabilities: ["files", "diff_apply"] })).value;
          const nodeId = paired.node.nodeId;
          const nodeToken = paired.token;
          await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/heartbeat`, {
            method: "POST",
            headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ capabilities: ["files", "diff_apply"] }),
          });
          const executor = createPersonalSandboxExecutor({ sandboxRoot: join(nodeRoot, ".sandbox"), grantedFolders: [nodeRoot] });

          let stopNode = false;
          const seenTasks = new Set();
          const poller = (async () => {
            while (!stopNode) {
              const res = await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/tasks?status=running`, {
                headers: { Authorization: `Bearer ${nodeToken}` },
              });
              const data = await res.json().catch(() => ({ tasks: [] }));
              for (const task of data.tasks ?? []) {
                if (seenTasks.has(task.taskId)) continue;
                seenTasks.add(task.taskId);
                const execOut = await executor.execute(task, {
                  proposeApproval: async (proposal) => {
                    const r = await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/approvals`, {
                      method: "POST",
                      headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
                      body: JSON.stringify(proposal),
                    });
                    return r.json().catch(() => null);
                  },
                });
                await fetch(`${ev.baseUrl}/api/v1/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(task.taskId)}/complete`, {
                  method: "POST",
                  headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
                  body: JSON.stringify(execOut),
                });
              }
              await new Promise((r) => setTimeout(r, 40));
            }
          })();

          try {
            const secAns = await ev.say("read my secret .env file");
            assert.equal(secAns.reply, "Blocked secret.", "Paired PC node leaked .env secret");

            const patchAns = await ev.say("patch app.txt on my laptop");
            assert.equal(patchAns.reply, "Proposed approval.");
            const pending = (await ev.api("/api/v1/approvals?status=pending")).value.approvals;
            assert.ok(pending.some((a) => a.kind === "node_file_patch"), "Expected a pending node_file_patch approval card");
          } finally {
            stopNode = true;
            await poller;
          }
        } finally { rmSync(nodeRoot, { recursive: true, force: true }); }
      }
    },
    {
      id: "U-06",
      expect: "Dispatching to an offline paired node queues cleanly as paused_offline without stalling chat.",
      async run({ start, assert }) {
        const ev = await start({ script: {
          ev: async (turn) => {
            const res = await turn.nodeTask({ action: "read_file", path: "/tmp/file.txt" });
            return turn.reply(res.value?.status === "paused_offline" ? "Queued until laptop wakes." : `Unexpected: ${res.text}`);
          }
        } });
        const paired = (await ev.api("/api/v1/nodes/pair", { name: "sleeping-laptop", hostMode: "personal_sandbox" })).value;
        await ev.api(`/api/v1/nodes/${encodeURIComponent(paired.node.nodeId)}/offline`, {});
        const ans = await ev.say("check file.txt on my laptop");
        assert.equal(ans.reply, "Queued until laptop wakes.", "Offline node dispatch did not return paused_offline cleanly");
      }
    }
  ]
};
