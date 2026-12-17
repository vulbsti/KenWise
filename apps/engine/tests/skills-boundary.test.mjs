import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SKILLS_DIR = join(REPO_ROOT, "apps", "engine", "skills");
const LIB_DIR = join(REPO_ROOT, "apps", "engine", "lib");

test("All cognitive prompts live in apps/engine/skills/*.md and are loaded by their runtime modules", () => {
  const expectedSkills = [
    "coordinator.md",
    "review.md",
    "worker.md",
    "daily-reflection.md",
    "archive-retriever.md",
  ];
  for (const name of expectedSkills) {
    const full = join(SKILLS_DIR, name);
    assert.equal(existsSync(full), true, `Missing skill file: apps/engine/skills/${name}`);
    const content = readFileSync(full, "utf8").trim();
    assert.ok(content.length > 200, `Skill file ${name} is unexpectedly empty or stubbed`);
  }

  const bindings = [
    ["apps/engine/lib/ev-main-agent.mjs", "../skills/coordinator.md"],
    ["apps/engine/lib/ev-quality-gate.mjs", "../skills/review.md"],
    ["apps/engine/lib/ev-work-prompts.mjs", "../skills/worker.md"],
    ["apps/engine/lib/daily-compiler.mjs", "../skills/daily-reflection.md"],
    ["apps/engine/lib/archive-retriever.mjs", "../skills/archive-retriever.md"],
  ];
  for (const [modulePath, skillRef] of bindings) {
    const src = readFileSync(join(REPO_ROOT, modulePath), "utf8");
    assert.equal(src.includes(skillRef), true, `${modulePath} must load its cognitive skill from ${skillRef}`);
  }

  // No hidden inline cognitive persona prompts or competing legacy consolidators in apps/engine/lib/*.mjs
  for (const file of readdirSync(LIB_DIR)) {
    if (!file.endsWith(".mjs")) continue;
    const src = readFileSync(join(LIB_DIR, file), "utf8");
    assert.equal(
      src.includes("You are KenWise's"),
      false,
      `Found hidden inline cognitive prompt in apps/engine/lib/${file} — move it to apps/engine/skills/*.md`
    );
    assert.equal(
      src.includes("class ActiveMemoryConsolidator"),
      false,
      `Competing ActiveMemoryConsolidator must stay deleted (found in apps/engine/lib/${file})`
    );
  }
});

test("scripts/run-qa-memory.mjs does not contain self-grading synthetic CONCEPT_CLUSTERS", () => {
  const src = readFileSync(join(REPO_ROOT, "scripts", "run-qa-memory.mjs"), "utf8");
  assert.equal(src.includes("CONCEPT_CLUSTERS"), false, "Synthetic CONCEPT_CLUSTERS must not be used to fake semantic recall");
});
