#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jar = process.env.TLA2TOOLS_JAR || ["/tmp/tla2tools.jar", join(root, "tla2tools.jar")].find((p) => existsSync(p));

if (!jar || !existsSync(jar)) {
  console.error("tla2tools.jar not found. Set TLA2TOOLS_JAR=/path/to/tla2tools.jar (download from https://github.com/tlaplus/tlaplus/releases).");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "kenwise-tla-"));
try {
  cpSync(join(root, "docs", "architecture", "04-lifecycle.tla"), join(work, "KenWiseLifecycle.tla"));
  cpSync(join(root, "docs", "architecture", "04-lifecycle.cfg"), join(work, "liveness.cfg"));
  writeFileSync(join(work, "multi-node-safety.cfg"), `SPECIFICATION Spec

CONSTANTS
  Agents = {"ops", "finance"}
  Nodes = {"cloud", "laptop"}
  Tasks = {"t1", "t2"}
  Approvals = {"a1"}
  Facts = {"f1"}
  MaxVersion = 2

INVARIANTS
  Safety

PROPERTIES
  ApprovalTerminalImmutable
  EraseIsPermanent
`);

  for (const [label, cfg] of [
    ["Safety + Liveness (04-lifecycle.cfg)", join(work, "liveness.cfg")],
    ["Multi-Agent & Multi-Node Safety", join(work, "multi-node-safety.cfg")],
  ]) {
    console.log(`\n=== TLC: ${label} ===`);
    const res = spawnSync(
      "java",
      ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "auto", "-deadlock", "-config", cfg, join(work, "KenWiseLifecycle.tla")],
      { cwd: work, stdio: "inherit" }
    );
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
