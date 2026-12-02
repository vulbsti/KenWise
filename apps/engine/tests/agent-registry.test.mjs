import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openStore } from "../lib/store.mjs";
import { AgentRegistry, safeEvolutionPath } from "../lib/agent-registry.mjs";
import { probeSecurityArgs } from "../lib/openclaw-worker-adapter.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "kw-agents-"));
  const store = openStore({ path: join(root, "ev.sqlite") });
  const registry = new AgentRegistry({ store, agentsRoot: join(root, "agents") });
  return {
    root, store, registry,
    async close() { store.close(); await rm(root, { recursive: true, force: true }); }
  };
}

test("persistent specialist enforces NoMidRunEvolution and SingleActiveRunPerSpecialist invariants", async () => {
  const f = await fixture();
  try {
    const created = f.registry.create({
      agentId: "finance-manager",
      name: "Finance Manager",
      description: "Tracks cash flow and recurring budgets",
      soul: "# Finance Manager\nLead with causality and decision-relevant deltas."
    });
    assert.equal(created.version, 1);
    assert.equal(created.status, "idle");

    const running = f.registry.beginRun("finance-manager", "run-1");
    assert.equal(running.status, "running");
    assert.equal(running.activeRunVersion, 1);

    // SingleActiveRunPerSpecialist: second concurrent run is rejected while running.
    assert.throws(() => f.registry.beginRun("finance-manager", "run-2"), (err) => err?.code === "SPECIALIST_BUSY");

    // NoMidRunEvolution: evolution queued mid-run does NOT mutate disk or version yet.
    const queued = f.registry.queueEvolution("finance-manager", {
      rationale: "Clarify causal analysis over raw tables",
      files: { "SOUL.md": "# Finance Manager\nAlways explain why numbers moved, not just what moved." }
    });
    assert.equal(queued.status, "queued");
    const midRunDisk = await readFile(join(created.dir, "SOUL.md"), "utf8");
    assert.match(midRunDisk, /decision-relevant deltas/);
    assert.equal(f.registry.get("finance-manager").version, 1);

    // Ending the run flushes queued evolution atomically with a git commit and bumps version.
    const ended = f.registry.endRun("finance-manager", "run-1");
    assert.equal(ended.agent.status, "idle");
    assert.equal(ended.agent.version, 2);
    assert.equal(ended.appliedEvolutions.length, 1);
    assert.equal(ended.appliedEvolutions[0].status, "applied");
    assert.ok(ended.appliedEvolutions[0].commitSha);

    const afterDisk = await readFile(join(created.dir, "SOUL.md"), "utf8");
    assert.match(afterDisk, /why numbers moved/);

    // History includes diff, and 1-click revert restores prior content atomically.
    const history = f.registry.evolutionHistory("finance-manager", { includeDiff: true });
    assert.equal(history.length, 1);
    assert.match(history[0].diff, /why numbers moved/);

    const reverted = f.registry.revertEvolution("finance-manager", history[0].evolutionId);
    assert.equal(reverted.agent.version, 3);
    const restoredDisk = await readFile(join(created.dir, "SOUL.md"), "utf8");
    assert.match(restoredDisk, /decision-relevant deltas/);
  } finally { await f.close(); }
});

test("evolution path guard rejects escapes and non-allowlisted files", () => {
  assert.equal(safeEvolutionPath("SOUL.md"), "SOUL.md");
  assert.equal(safeEvolutionPath("skills/cash-flow/SKILL.md"), "skills/cash-flow/SKILL.md");
  for (const bad of ["../outside.md", ".git/config", "workspace/secret.txt", "skills/../SOUL.md", "skills/bad/other.md"]) {
    assert.throws(() => safeEvolutionPath(bad), (err) => err?.code === "INVALID_EVOLUTION_PATH");
  }
});

test("probeSecurityArgs falls back only when snap-Docker blocks no-new-privileges with EPERM", async () => {
  const strictOk = await probeSecurityArgs("docker", "img:a", {
    runner: async () => ({ ok: true, stderr: "" })
  });
  assert.deepEqual(strictOk, ["--security-opt", "no-new-privileges"]);

  const snapFallback = await probeSecurityArgs("docker", "img:b", {
    runner: async (_cli, args) => args.includes("no-new-privileges")
      ? { ok: false, stderr: "exec /sbin/docker-init: operation not permitted" }
      : { ok: true, stderr: "" }
  });
  assert.deepEqual(snapFallback, []);

  // Fail closed if container launch fails even without no-new-privileges.
  const brokenRuntime = await probeSecurityArgs("docker", "img:c", {
    runner: async () => ({ ok: false, stderr: "exec /sbin/docker-init: operation not permitted" })
  });
  assert.deepEqual(brokenRuntime, ["--security-opt", "no-new-privileges"]);
});
