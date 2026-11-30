import { readFileSync } from "node:fs";

/**
 * What EV tells the agent doing a piece of work. EV writes the brief itself
 * when it starts the work (`start_work`); the agent organises its own job and
 * keeps one session from the first prompt to the accepted result, so every
 * later prompt here is sent into that same session.
 */

const SKILL = readFileSync(new URL("../skills/worker.md", import.meta.url), "utf8").trim();
const text = (value, max = 6_000) => typeof value === "string" ? value.trim().slice(0, max) : "";

export const DEFAULT_TASK_TOKEN_BUDGET = Number(process.env.EV_AGENT_TOKEN_BUDGET ?? 3_000_000);

/**
 * The brief a piece of work is done to and reviewed against: EV's own brief,
 * and whatever the person said about the work later (`updates`, which
 * override the brief where they differ). What the person literally wrote is
 * in the conversation in CONTEXT.md; when one message held several asks, EV
 * gave each piece of work only its own.
 */
export function workBrief(metadata = {}, updates = []) {
  return {
    goal: text(metadata.sourceRequest) || "Carry out the request.",
    ...(updates.length ? { updates } : {}),
    budget: { maxTotalTokens: DEFAULT_TASK_TOKEN_BUDGET }
  };
}

function briefSummary(brief) {
  return JSON.stringify({ goal: brief.goal, ...(brief.updates?.length ? { laterFromThePerson: brief.updates } : {}) });
}

const NEEDS_INPUT = 'If you cannot go on without something only the person can give or decide (a choice between materially different outcomes, a login or secret, approval for a payment or another irreversible or external action, a file they did not provide), and no safe, reversible default exists, stop there: return outcome "needs_input" with "question" set to one short, concrete question, and put what you have done so far in answer. EV asks the person, then this same session continues. Never use it for something you can find out or sensibly assume; omit "question" otherwise.';

const REPORT = '{"goal":string,"outcome":"completed"|"partial"|"blocked"|"needs_input","question":string,"answer":string,"evidence":[{"url":string,"title":string,"supports":string,"observedAt":string}],"deliverables":[{"path":string,"title":string}],"checks":[string],"limitations":[string]}';

export function executionPrompt({ request, brief, sharedPath = null, files = null }) {
  return [
    sharedPath
      ? `Read ${sharedPath}/BRIEF.md and ${sharedPath}/CONTEXT.md first, and work in your own working directory.`
      : "Read CONTEXT.md first, and work in this workspace.",
    SKILL,
    ...(files ? [files] : []),
    `Original request:\n${request}`,
    `EV's brief (what the person wants and how the result will be judged):\n${briefSummary(brief)}`,
    "Evidence and deliverables contract: for web sources, include direct URLs you actually inspected and observation times; for local evidence, use file:// URLs, optionally with short exact quotes or JSON pointers; never include secrets. List downloadable files under deliverables with paths inside your workspace (no ../ paths); if you modified an external file and a download is useful, copy it into your workspace and note the original modified path in answer.",
    `Return JSON only: ${REPORT}. "completed" means the requested outcome was achieved; "partial" preserves useful work with an unmet criterion; "blocked" means no useful requested outcome was achieved.`,
    NEEDS_INPUT
  ].join("\n\n");
}

/**
 * Sent to the same agent session after a review round asks for changes. The
 * agent keeps its context and files, so it revises rather than starts over.
 */
export function revisionPrompt({ request, brief, review, round, sharedPath = null, formatOnly = false }) {
  return [
    formatOnly
      ? "EV could not read your last result as the required JSON task report."
      : `EV reviewed your result against the brief and it is not ready for the person yet (review round ${round}). You and EV keep going until it is.`,
    sharedPath ? `The full review history is in ${sharedPath}/REVIEW.md.` : "",
    review?.summary ? `Reviewer summary: ${review.summary}` : "",
    review?.missing?.length ? `What is missing:\n${review.missing.map((item) => `- ${item}`).join("\n")}` : "",
    review?.feedback?.length ? `What to change:\n${review.feedback.map((item) => `- ${item}`).join("\n")}` : "",
    "Address these points with your tools. Keep what already holds up, close the gaps the feedback names, and inspect the actual result again before answering. If something genuinely cannot be achieved with your access, state that honestly in limitations and mark the outcome partial or blocked instead of inventing support.",
    `Original request:\n${request}`,
    `EV's brief:\n${briefSummary(brief)}`,
    NEEDS_INPUT,
    `Return a complete replacement JSON task report only: ${REPORT}.`
  ].filter(Boolean).join("\n\n");
}

/**
 * Sent to the same agent session to carry on: after it waited for input,
 * when the person said something about the work while it was running, or
 * when they came back to it (`cameBack`) after it was held or delivered.
 */
export function continuationPrompt({ request, brief, answers = [], instructions = [], cameBack = null, files = null }) {
  const listed = (items) => items.map((item) => `- ${item}`).join("\n");
  return [
    cameBack ? `The person came back to this work after ${cameBack.after === "held" ? "it was put on hold and you were stopped" : "your result was delivered to them"}. ${cameBack.said.length ? `What they said (it updates the brief where they differ):\n${listed(cameBack.said)}` : "They asked you to carry on as you were."}` : "",
    answers.length ? `Answer to your question:\n${listed(answers)}` : "",
    instructions.length ? `While you were working, the person told EV this about the task (it updates the brief where they differ):\n${listed(instructions)}` : "",
    cameBack || answers.length || instructions.length ? "Carry on from where you are: keep what still fits, update what no longer does, and verify the actual result before answering." : "You were interrupted. Inspect what is already in your workspace and carry on from where you left off.",
    files ? `Your files now: ${files}` : "",
    `Original request:\n${request}`,
    `EV's brief:\n${briefSummary(brief)}`,
    NEEDS_INPUT,
    `Return a complete replacement JSON task report only: ${REPORT}.`
  ].filter(Boolean).join("\n\n");
}

/**
 * Sent in the same session after EV stopped the agent so that what the
 * person just said reaches it (steering). `cut` says the step it was in the
 * middle of was cut short.
 */
export function steeredPrompt({ request, brief, instructions = [], cut = false }) {
  return [
    cut
      ? "EV stopped you mid-action so a message from the person could reach you. That action may be half-done: inspect its actual effect before relying on it."
      : "EV paused you between steps so a message from the person could reach you. Nothing you were doing was cut short.",
    continuationPrompt({ request, brief, instructions })
  ].join("\n\n");
}

/** Sent once, in the same session, when an agent is stopped at its budget. */
export function wrapUpPrompt({ request, brief }) {
  return [
    "You have used the budget for this task, so stop working now and make no more tool calls.",
    "Write up the result as it stands for the person: what you finished (with paths to files you made), what remains unfinished, and what the next step would be.",
    `Original request:\n${request}`,
    `EV's brief:\n${briefSummary(brief)}`,
    'Return a JSON task report only: {"goal":string,"outcome":"completed"|"partial"|"blocked","answer":string,"evidence":[{"url":string,"title":string,"supports":string,"observedAt":string}],"deliverables":[{"path":string,"title":string}],"checks":[string],"limitations":[string]}. Use "partial" unless the work is in fact complete, and list what is left under limitations.'
  ].join("\n\n");
}
