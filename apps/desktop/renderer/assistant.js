const $ = (id) => document.getElementById(id);
const root = $("ev");
const elements = {
  stream: $("stream"),
  col: $("col"),
  earlier: $("earlier"),
  focusnote: $("focusnote"),
  empty: $("empty"),
  statusbar: $("statusbar"),
  composer: $("composer"),
  input: $("message-input"),
  send: $("send"),
  workNeed: $("work-need"),
  openWork: $("open-work"),
  workBody: $("work-body"),
  controlNeed: $("control-need"),
  openControl: $("open-control"),
  approvalsList: $("approvals-list"),
  nodesList: $("nodes-list"),
  agentsList: $("agents-list"),
  controlStatus: $("control-status"),
  engineStatusBadge: $("engine-status-badge"),
  railWork: $("rail-work"),
  findInput: $("find-input"),
  findBrowse: $("find-browse"),
  focusTitle: $("focus-title"),
  findNote: $("find-note"),
  findResults: $("find-results"),
  memoryFilter: $("memory-filter"),
  memoryStatus: $("memory-status"),
  memoryList: $("memory-list"),
  historyList: $("history-list"),
  memoryForm: $("memory-form"),
  memoryValue: $("memory-value")
};

let authMissing = false;
const nativeFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const response = await nativeFetch(...args);
  if (response.status === 401) { authMissing = true; showStatus(); }
  return response;
};

const conversationId = new URLSearchParams(location.search).get("conversation") ?? "default";
if (!/^[A-Za-z0-9._:-]{1,128}$/.test(conversationId)) location.replace("/");

let connection = "connecting";
let statusNote = "";
function showStatus(note) {
  if (note !== undefined) statusNote = note;
  const failed = [...pending.values()].some((item) => item.failed);
  const text = authMissing ? "Open KenWise from the link the daemon printed when it started."
    : statusNote ? statusNote
      : connection === "lost" ? "I can't reach KenWise right now. I'll keep trying, and anything you send waits here."
        : failed ? "Not sent yet. I'll send it as soon as I can reach KenWise."
          : "";
  elements.statusbar.textContent = text;
  elements.statusbar.hidden = !text;
}

const messages = new Map();
const tasks = new Map();
const pending = new Map();
const holdCommands = new Map();
const opened = new Set();
let thinking = false;
let awaiting = null;
let earlier = false;
let loadingEarlier = false;
let loaded = false;
let threadList = null;
let focus = null;
let following = true;

const PENDING_KEY = `ev.pending-messages.v1.${conversationId}`;
const DRAFT_KEY = `ev.draft.v1.${conversationId}`;
const LOOK_KEY = "ev-look";

function restorePending() {
  try {
    const stored = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "[]");
    for (const item of stored) {
      if (item?.clientMessageId && item?.text && item?.createdAt) pending.set(item.clientMessageId, { ...item, failed: true });
    }
  } catch {
    try { localStorage.removeItem(PENDING_KEY); } catch {}
  }
}

function persistPending() {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify([...pending.values()].map(({ clientMessageId, text, createdAt }) => ({ clientMessageId, text, createdAt }))));
  } catch {}
}

function upsertMessages(incoming = []) {
  for (const message of incoming) if (message?.messageId) messages.set(message.messageId, message);
  let changed = false;
  for (const message of messages.values()) {
    if (message.clientMessageId && pending.delete(message.clientMessageId)) changed = true;
    if (awaiting && message.replyTo === awaiting) awaiting = null;
  }
  if (changed) persistPending();
}

function upsertTasks(incoming = []) {
  for (const task of incoming) {
    if (!task?.taskId) continue;
    const known = tasks.get(task.taskId);
    if (!known || (task.revision ?? 0) >= (known.revision ?? 0)) tasks.set(task.taskId, { ...task, history: task.history ?? known?.history });
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
}

function renderAnswer(value) {
  const source = String(value ?? "");
  const tokens = /\[([^\]]{1,160})\]\((https?:\/\/[^\s)"'<>]+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
  let html = "";
  let cursor = 0;
  for (const match of source.matchAll(tokens)) {
    html += escapeHtml(source.slice(cursor, match.index));
    if (match[1]) html += `<a href="${escapeHtml(match[2])}" target="_blank" rel="noopener noreferrer">${escapeHtml(match[1])}</a>`;
    else if (match[3]) html += `<strong>${escapeHtml(match[3])}</strong>`;
    else html += `<code>${escapeHtml(match[4])}</code>`;
    cursor = match.index + match[0].length;
  }
  return html + escapeHtml(source.slice(cursor));
}

function make(tag, className, attributes = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function setHtml(node, html) {
  if (node._html !== html) { node.innerHTML = html; node._html = html; }
}
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

const ICON = {
  chevron: '<svg class="ic sm chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>',
  pause: '<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6v12M15 6v12"></path></svg>',
  file: '<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 19h14"></path></svg>',
  up: '<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"></path></svg>',
  out: '<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5h5v5M19 5l-8 8M11 7H6v11h11v-5"></path></svg>',
  back: '<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 19H5v-5M5 19l8-8M13 17h5V6H7v5"></path></svg>',
  play: '<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5z"></path></svg>'
};

const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
function dayKey(iso) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}` : "unknown";
}
function dayLabel(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "Earlier";
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: "long" });
  if (days < 14) return `Last ${date.toLocaleDateString(undefined, { weekday: "long" })}`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, { day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) });
}
const HOUR12 = Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 === true;
function untilLabel(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const time = HOUR12 ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }) : `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const days = Math.round((startOfDay(date) - startOfDay(new Date())) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `tomorrow ${time}`;
  return `${date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}
function shortWhen(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const label = dayLabel(iso);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return label === "Today" ? time : `${label}, ${time}`;
}

function taskLabel(status) {
  if (status === "leased" || status === "running") return "working";
  if (status === "verifying") return "in review";
  if (status === "waiting") return "waiting on you";
  if (status === "held") return "on hold";
  if (status === "completed") return "delivered";
  return "queued";
}

function taskState(task) {
  const report = task.capability === "openclaw-general-v1" && task.status === "completed" ? task.result?.report : null;
  if (report?.outcome === "partial") return { label: "Partial result", tone: "st-you" };
  if (report?.outcome === "blocked") return { label: "Blocked", tone: "st-you" };
  const label = taskLabel(task.status);
  const tone = { working: "st-working", "in review": "st-review", "waiting on you": "st-you", "on hold": "st-hold", delivered: "st-done", queued: "" }[label];
  const words = { working: "Working", "in review": "In review", "waiting on you": "Needs you", "on hold": "On hold", delivered: "Delivered", queued: "Queued" }[label];
  return { label: words, tone };
}

function reviewSummary(verification) {
  const reviews = verification?.reviews?.filter((review) => !review.unavailable) ?? [];
  if (!reviews.length) return "";
  const accepted = reviews.at(-1).verdict === "accept";
  if (reviews.length === 1) return accepted ? " Accepted on first review." : " Not accepted on review.";
  return accepted ? ` Accepted after ${reviews.length - 1} revision round${reviews.length > 2 ? "s" : ""}.` : ` Still short of the brief after ${reviews.length} review rounds.`;
}

function taskLine(task) {
  const isOpenClaw = task.capability === "openclaw-general-v1";
  const isR1 = task.capability === "r1-content-package-v1";
  const report = isOpenClaw && task.status === "completed" ? task.result?.report : null;
  if (task.status === "held") return "On hold. Everything it made is kept; tell me to carry on and the same agent picks it up.";
  if (task.status === "completed") return task.result?.summary ?? (isOpenClaw ? report?.outcome === "blocked" ? "The agent could not achieve the requested outcome. The reason is in the details." : report?.outcome === "partial" ? "Useful work is ready, with unfinished parts or concerns listed in the details." : "The requested work is ready." : isR1 ? "Finished with a draft, review receipt, and materially different final." : "Finished and verified.");
  if (task.status === "queued") return "Saved and waiting for its agent.";
  if (task.status === "waiting") { const question = task.history?.findLast((event) => event.type === "input_needed")?.question; return question ? `Paused until you answer: ${question}` : "Paused until you answer the question above."; }
  if (task.live?.now) return `Now: ${task.live.now}`;
  if (task.status === "verifying") return "Checking the result against its brief.";
  return isOpenClaw ? "An agent is working in this task's workspace." : "The reviewed worker is using its task workspace.";
}

const fileName = (file) => file.title || String(file.relativePath ?? "file").split("/").at(-1);
const downloadLink = (file, label = fileName(file)) => `<a class="btn" href="/api/assistant/artifacts/${encodeURIComponent(file.artifactId)}" download="${escapeHtml(String(file.relativePath ?? "").split("/").at(-1) || "file")}">${ICON.file}${escapeHtml(label)}</a>`;

function taskDetails(task) {
  const parts = [];
  const isOpenClaw = task.capability === "openclaw-general-v1";
  const isR1 = task.capability === "r1-content-package-v1";
  const report = isOpenClaw && task.status === "completed" ? task.result?.report : null;
  const asked = task.brief?.objective ?? task.request;
  if (asked) parts.push(`<section><h3>${task.brief?.objective ? "Interpreted as" : "The brief"}</h3><p>${escapeHtml(asked)}</p></section>`);
  if (task.brief?.successCriteria?.length) parts.push(`<section><h3>Done when</h3><ul>${task.brief.successCriteria.map((criterion) => `<li>${escapeHtml(criterion)}</li>`).join("")}</ul></section>`);
  const review = task.reviews?.at(-1);
  if (review) {
    const verdict = review.verdict === "accept" ? "Accepted" : "Sent back";
    const missing = review.missing?.length ? ` Missing: ${review.missing.join(" ")}` : "";
    parts.push(`<section><h3>Latest review${review.round ? `, round ${escapeHtml(review.round)}` : ""}</h3><p>${escapeHtml(`${verdict}.${review.summary ? ` ${review.summary}` : ""}${missing}`)}</p></section>`);
  }
  if (report) {
    if (report.goal) parts.push(`<section><h3>Goal</h3><p>${escapeHtml(report.goal)}</p></section>`);
    if (report.answer) parts.push(`<section><h3>Result</h3><p class="answer">${renderAnswer(report.answer)}</p></section>`);
    if (report.limitations?.length) parts.push(`<section><h3>${report.outcome === "completed" ? "Caveats" : "Unfinished or uncertain"}</h3><p>${escapeHtml(report.limitations.join(" "))}</p></section>`);
    if (report.evidence?.length) parts.push(`<section><h3>Sources (${report.evidence.length})</h3><ul>${report.evidence.map((source) => {
      let label;
      if (String(source.url).startsWith("file:")) {
        let path = source.url;
        try { path = decodeURIComponent(new URL(source.url).pathname); } catch {}
        label = `<span>${escapeHtml(source.title || "Local source")}</span> <code>${escapeHtml(path)}</code>`;
      } else label = /^https?:\/\//.test(source.url) ? `<a href="${escapeHtml(source.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.title || source.url)}</a>` : escapeHtml(source.title || source.url);
      return `<li>${label}${source.supports ? ` — ${escapeHtml(source.supports)}` : ""}${source.observedAt ? ` · ${escapeHtml(source.observedAt)}` : ""}</li>`;
    }).join("")}</ul></section>`);
    if (report.checks?.length) parts.push(`<section><h3>Agent checks</h3><ul>${report.checks.map((check) => `<li>${escapeHtml(check)}</li>`).join("")}</ul></section>`);
    if (task.artifacts?.length) parts.push(`<section><h3>Files</h3><ul class="files">${task.artifacts.map((file) => `<li>${downloadLink(file)}</li>`).join("")}</ul></section>`);
    const gate = report.verification?.qualityGate;
    parts.push(`<p class="note">${gate?.unavailable ? "Separate review unavailable." : gate?.skipped ? "Agent outcome and file checks recorded." : "KenWise reviewed the result against its brief."} ${report.verification?.deliverables?.filter((item) => item.verified).length ?? 0} files checked.${reviewSummary(report.verification)}</p>`);
  } else if (task.status === "completed") {
    if (task.result?.summary) parts.push(`<section><h3>Result</h3><p class="answer">${renderAnswer(task.result.summary)}</p></section>`);
    const artifact = task.artifacts?.[0];
    if (artifact) parts.push(`<section><h3>Files</h3><ul class="files"><li>${isR1
      ? `<a class="btn" href="/api/assistant/artifacts/${encodeURIComponent(artifact.artifactId)}?preview=1" target="_blank" rel="noopener">Open reviewed content package</a>`
      : downloadLink(artifact, "Download verified brief")}</li></ul></section>`);
  } else if (task.artifacts?.length) {
    parts.push(`<section><h3>Files so far</h3><ul class="files">${task.artifacts.map((file) => `<li>${downloadLink(file)}</li>`).join("")}</ul></section>`);
  }
  if (!parts.length) parts.push(`<p class="note">Nothing more to show yet.</p>`);
  return parts.join("");
}

const resting = (task) => ["completed", "held"].includes(task.status);

const nodes = new Map();
const cards = new Map();
let typing = null;

const keyOf = (message) => message.clientMessageId ? `c:${message.clientMessageId}` : `m:${message.messageId}`;
const linksOf = (message) => {
  const ids = (message.work ?? []).map((link) => link.taskId);
  if (message.taskId && !ids.includes(message.taskId)) ids.push(message.taskId);
  return ids;
};

function focusedMessages() {
  const shown = new Map(focus.messages);
  const said = new Set();
  for (const message of messages.values()) {
    if (message.clientMessageId && focus.sent.has(message.clientMessageId)) said.add(message.messageId);
  }
  for (const message of messages.values()) {
    if ((message.threads ?? []).includes(focus.threadId) || said.has(message.messageId) || said.has(message.replyTo)) shown.set(message.messageId, message);
    else if (shown.has(message.messageId)) shown.set(message.messageId, message);
  }
  return [...shown.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.sequence - b.sequence);
}

function visibleMessages() {
  const list = focus ? focusedMessages() : [...messages.values()].sort((a, b) => a.sequence - b.sequence);
  const confirmed = new Set(list.map((message) => message.clientMessageId).filter(Boolean));
  const waiting = [...pending.values()].filter((item) => !confirmed.has(item.clientMessageId) && (!focus || focus.sent.has(item.clientMessageId))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const item of waiting) list.push({ messageId: item.clientMessageId, clientMessageId: item.clientMessageId, role: "user", content: item.text, createdAt: item.createdAt, pending: true, failed: item.failed });
  return list;
}

function dayNode(key, iso) {
  const nodeKey = `d:${key}`;
  let node = nodes.get(nodeKey);
  if (!node) { node = make("div", "day"); nodes.set(nodeKey, node); }
  setText(node, dayLabel(iso));
  return node;
}

function strandNode(key, threadId) {
  const thread = threadList?.threads.find((item) => item.threadId === threadId);
  if (!thread) return null;
  const nodeKey = `s:${key}`;
  let node = nodes.get(nodeKey);
  if (!node) { node = make("button", "strand", { type: "button" }); nodes.set(nodeKey, node); }
  node.dataset.thread = threadId;
  setText(node, thread.name);
  return node;
}

function strandEnd(key) {
  const nodeKey = `e:${key}`;
  let node = nodes.get(nodeKey);
  if (!node) { node = make("div", "strand-end", { "aria-hidden": "true" }); nodes.set(nodeKey, node); }
  return node;
}

function placeControls(node, message) {
  let row = node.querySelector(".place");
  const show = focus && message.role === "user" && !message.pending && (message.threads ?? []).includes(focus.threadId);
  if (!show) { row?.remove(); return; }
  const others = (threadList?.threads ?? []).filter((thread) => thread.threadId !== focus.threadId);
  const item = `message:${message.messageId}`;
  const html = `<button type="button" class="btn quiet" data-unplace="${escapeHtml(item)}">Not this thread</button>${others.length ? `<select data-move="${escapeHtml(item)}" aria-label="Put in another thread"><option value="">Put in…</option>${others.map((thread) => `<option value="${escapeHtml(thread.threadId)}">${escapeHtml(thread.name)}</option>`).join("")}</select>` : ""}`;
  if (!row) { row = make("div", "place"); node.insertBefore(row, node.querySelector(".cards")); }
  if (row.dataset.html !== html) { row.innerHTML = html; row.dataset.html = html; }
}

function messageNode(message) {
  const key = keyOf(message);
  let node = nodes.get(key);
  if (!node) {
    if (message.role === "user") {
      node = make("article", "msg turn-me");
      const bubble = make("div", "me");
      bubble.append(make("p"));
      node.append(bubble, make("span", "sending"), make("span", "to-agent"), make("div", "cards"));
    } else {
      node = make("article", "msg said");
      node.append(make("p", "answer"), make("div", "cards"));
    }
    nodes.set(key, node);
  }
  node.dataset.messageId = message.messageId;
  node.dataset.messageStatus = message.pending ? "unconfirmed" : message.status ?? "answered";
  if (message.role === "user") {
    const bubble = node.querySelector(".me");
    bubble.classList.toggle("pending", Boolean(message.pending));
    setText(bubble.firstChild, message.content);
    const note = node.querySelector(".sending");
    note.classList.toggle("failed", Boolean(message.failed));
    setText(note, message.pending ? message.failed ? "Not sent yet. Retrying when KenWise is reachable." : "Sending" : "");
    note.hidden = !message.pending;
    const told = node.querySelector(".to-agent");
    const work = message.toAgent ? tasks.get(message.taskId) : null;
    setText(told, message.toAgent ? `To the agent of “${work?.title ?? "this work"}”${work?.live?.queued?.includes(message.messageId) ? ` · ${queuedWait(work)}` : ""}` : "");
    told.hidden = !message.toAgent;
  } else {
    setHtml(node.querySelector(".answer"), renderAnswer(message.content));
    drawReadAs(node, message);
    drawGrants(node, message);
  }
  return node;
}

const strikeText = (reading) => `About “${tasks.get(reading.workId)?.title ?? "that work"}”: not “${reading.text}”`;
function drawReadAs(node, message) {
  const readings = (message.replyTo ? messages.get(message.replyTo)?.readAs : null) ?? [];
  const said = new Set([...messages.values()].filter((item) => item.role === "user").map((item) => item.content).concat([...pending.values()].map((item) => item.text)));
  const html = readings.length ? `<div class="read"><span>Read as</span>${readings.map((reading, index) => `<button type="button" class="chip" data-strike="${index}" aria-pressed="${said.has(strikeText(reading))}" title="Strike this if it's not what you meant">${escapeHtml(reading.text)}</button>`).join("")}</div><p class="fix${readings.some((reading) => said.has(strikeText(reading))) ? " on" : ""}">Struck. Tell me what it should be and I'll change the brief.</p>` : "";
  let box = node.querySelector(".readas");
  if (!box && !html) return;
  if (!box) { box = make("div", "readas"); node.insertBefore(box, node.querySelector(".cards")); }
  setHtml(box, html);
}

const GRANT_SCOPE = { always: "for all work", goal: "for this goal", work: "for this piece of work" };
function drawGrants(node, message) {
  const grants = (message.replyTo ? messages.get(message.replyTo)?.grants : null) ?? [];
  const html = grants.map((grant) => `<p class="granted">${grant.taken ? `No longer writable by agents: <code>${escapeHtml(grant.shown)}</code>` : `Agents can now change <code>${escapeHtml(grant.shown)}</code>, ${escapeHtml(GRANT_SCOPE[grant.scope] ?? grant.scope)}. <button type="button" class="lnk" data-take-back="${escapeHtml(grant.id)}">Take back</button>`}</p>`).join("");
  let box = node.querySelector(".grants");
  if (!box && !html) return;
  if (!box) { box = make("div", "grants"); node.insertBefore(box, node.querySelector(".cards")); }
  setHtml(box, html);
}
elements.col.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-take-back]");
  if (!button) return;
  const reply = messages.get(button.closest("[data-message-id]")?.dataset.messageId);
  const grant = messages.get(reply?.replyTo)?.grants?.find((item) => item.id === button.dataset.takeBack);
  if (!grant) return;
  button.disabled = true;
  const response = await fetch(`/api/assistant/files/grants/${encodeURIComponent(grant.id)}`, { method: "DELETE" });
  if (response.ok || response.status === 404) grant.taken = true;
  button.disabled = false;
  drawGrants(button.closest("[data-message-id]"), reply);
});

elements.col.addEventListener("click", (event) => {
  const chip = event.target.closest("[data-strike]");
  if (!chip || chip.getAttribute("aria-pressed") === "true") return;
  const reply = messages.get(chip.closest("[data-message-id]")?.dataset.messageId);
  const reading = messages.get(reply?.replyTo)?.readAs?.[Number(chip.dataset.strike)];
  if (!reading) return;
  following = true;
  void sendPending({ clientMessageId: crypto.randomUUID(), text: strikeText(reading), createdAt: new Date().toISOString(), failed: false });
});

function cardNode(task) {
  let card = cards.get(task.taskId);
  if (!card) {
    card = make("section", "card glass", { "aria-label": "Work" });
    card.dataset.taskId = task.taskId;
    const detailsId = `work-${task.taskId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
    card.innerHTML = `<div class="card-h"><button type="button" class="card-t" data-toggle aria-expanded="false" aria-controls="${escapeHtml(detailsId)}"></button><span class="state"><span class="dot"></span><span class="state-label"></span></span></div>
      <p class="now"></p>
      <div class="livebox" hidden><ul class="feed" aria-live="polite"></ul><p class="routed"></p></div>
      <div class="details" id="${escapeHtml(detailsId)}" hidden></div>
      <div class="acts qa"><button type="button" class="btn quiet" data-toggle aria-expanded="false" aria-controls="${escapeHtml(detailsId)}">${ICON.chevron}<span>Details</span></button><button type="button" class="btn quiet" data-watch hidden></button><button type="button" class="btn quiet" data-pop hidden></button><button type="button" class="btn quiet" data-hold>${ICON.pause}Hold</button><button type="button" class="btn quiet" data-carry hidden>${ICON.play}Carry on</button></div>`;
    cards.set(task.taskId, card);
  }
  const state = taskState(task);
  setText(card.querySelector(".card-t"), task.title ?? "Background task");
  const badge = card.querySelector(".state");
  const tone = `state ${state.tone}`.trim();
  if (badge.className !== tone) badge.className = tone;
  setText(card.querySelector(".state-label"), state.label);
  const line = card.querySelector(".now");
  setText(line, taskLine(task));
  line.classList.toggle("warm", task.status === "waiting");
  const open = opened.has(task.taskId);
  const details = card.querySelector(".details");
  if (open) setHtml(details, taskDetails(task));
  details.hidden = !open;
  for (const toggle of card.querySelectorAll("[data-toggle]")) toggle.setAttribute("aria-expanded", String(open));
  setText(card.querySelector(".acts [data-toggle] span"), open ? "Less" : "Details");
  const hold = card.querySelector("[data-hold]");
  hold.hidden = resting(task);
  if (!holdCommands.has(task.taskId) || resting(task)) hold.disabled = false;
  const carry = card.querySelector("[data-carry]");
  carry.hidden = task.status !== "held";
  if (!holdCommands.has(task.taskId)) carry.disabled = false;
  drawLive(card, task);
  card.dataset.status = task.status;
  return card;
}

function arrange(parent, children, after = null) {
  const keep = new Set(children);
  for (const child of [...parent.children]) if (child !== after && !keep.has(child)) child.remove();
  let cursor = after ? after.nextSibling : parent.firstChild;
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(child, cursor);
  }
}

function render() {
  const list = visibleMessages();
  const home = new Map();
  for (const message of list) for (const taskId of linksOf(message)) {
    const task = tasks.get(taskId);
    if (task && !task.parentTaskId) { home.delete(taskId); home.set(taskId, keyOf(message)); }
  }
  const byMessage = new Map();
  for (const [taskId, key] of home) byMessage.set(key, [...(byMessage.get(key) ?? []), taskId]);

  const order = [elements.focusnote];
  const used = new Set();
  let lastDay = null;
  let lastThread = null;
  for (const message of list) {
    const day = dayKey(message.createdAt);
    if (day !== lastDay) { const divider = dayNode(day, message.createdAt); order.push(divider); used.add(`d:${day}`); lastDay = day; }
    if (!focus && message.role === "user" && message.threads?.length && message.threads[0] !== lastThread) {
      const strand = strandNode(keyOf(message), message.threads[0]);
      if (strand) { order.push(strand); used.add(`s:${keyOf(message)}`); }
    }
    if (!focus && message.role === "user" && !message.pending && !message.threads?.length && lastThread) {
      const end = strandEnd(keyOf(message));
      order.push(end); used.add(`e:${keyOf(message)}`);
      lastThread = null;
    }
    if (message.role === "user" && message.threads?.length) lastThread = message.threads[0];
    const node = messageNode(message);
    placeControls(node, message);
    used.add(keyOf(message));
    const ids = byMessage.get(keyOf(message)) ?? [];
    const named = linksOf(message);
    ids.sort((a, b) => named.indexOf(a) - named.indexOf(b));
    arrange(node.querySelector(".cards"), ids.map((taskId) => cardNode(tasks.get(taskId))));
    order.push(node);
  }
  for (const [key] of nodes) if (!used.has(key)) nodes.delete(key);
  for (const [taskId, card] of cards) if (!home.has(taskId)) { card.remove(); if (!tasks.has(taskId)) cards.delete(taskId); }

  const busy = thinking || Boolean(awaiting) || [...pending.values()].some((item) => !item.failed);
  if (busy) {
    if (!typing) {
      typing = make("div", "said typing", { role: "status", "aria-busy": "true", "aria-label": "KenWise is thinking" });
      typing.innerHTML = "<i></i><i></i><i></i>";
    }
    order.push(typing);
  } else typing = null;

  arrange(elements.col, order, elements.earlier);
  elements.earlier.hidden = !earlier || Boolean(focus);
  elements.empty.hidden = !loaded || list.length > 0 || earlier;
  renderWork();
  if (!poppedOut && restorePop && tasks.has(restorePop)) { const taskId = restorePop; restorePop = null; popOut(taskId); return; }
  if (poppedOut) drawPane();
  if (following) toBottom();
}

function toBottom() { elements.stream.scrollTop = elements.stream.scrollHeight; }

function workGroups() {
  const roots = [...tasks.values()].filter((task) => !task.parentTaskId).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return {
    needs: roots.filter((task) => task.status === "waiting"),
    under: roots.filter((task) => ["queued", "leased", "running", "verifying"].includes(task.status) || !["waiting", "held", "completed"].includes(task.status)),
    held: roots.filter((task) => task.status === "held"),
    delivered: roots.filter((task) => task.status === "completed").slice(0, 8)
  };
}

function workRow(task, action) {
  const sub = task.status === "completed" ? `${taskState(task).label}${task.updatedAt ? `, ${shortWhen(task.updatedAt)}` : ""}. Say anything to reopen it`
    : task.status === "held" ? `On hold${task.updatedAt ? ` since ${shortWhen(task.updatedAt)}` : ""}`
      : taskLine(task).replace(/^Now: /, "");
  const button = action === "hold"
    ? `<button type="button" class="btn quiet" data-hold="${escapeHtml(task.taskId)}"${holdCommands.has(task.taskId) ? " disabled" : ""}>Hold</button>`
    : `<button type="button" class="btn${action === "Answer" ? "" : " quiet"}" data-show="${escapeHtml(task.taskId)}">${action}</button>`;
  return `<div class="row"><div class="row-m"><span class="row-t">${escapeHtml(task.title ?? "Background task")}</span><span class="row-s${task.status === "waiting" ? " warm" : ""}">${escapeHtml(sub)}</span></div>${button}</div>`;
}

function renderWork() {
  const groups = workGroups();
  elements.workNeed.hidden = !groups.needs.length;
  elements.openWork.setAttribute("aria-label", groups.needs.length ? `Work. ${groups.needs.length === 1 ? "One thing needs" : `${groups.needs.length} things need`} you` : "Work");
  if (root.classList.contains("sheet-work")) {
    const section = (title, list, action) => list.length ? `<section><h3>${title}</h3><div class="tile rows">${list.map((task) => workRow(task, action)).join("")}</div></section>` : "";
    const any = groups.needs.length + groups.under.length + groups.held.length + groups.delivered.length;
    setHtml(elements.workBody, `<p class="lede">Everything I'm carrying for you. Holding work never loses it; it waits where it stopped.</p>${any ? "" : `<p class="note">Nothing yet. Ask for something and it shows up here while it runs.</p>`}${section("Needs you", groups.needs, "Answer")}${section("Under way", groups.under, "hold")}${section("On hold", groups.held, "Show")}${section("Delivered", groups.delivered, "Open")}`);
  }
  if (root.classList.contains("layout-rail")) {
    const list = [...groups.needs, ...groups.under, ...groups.held, ...groups.delivered.slice(0, 3)];
    setHtml(elements.railWork, list.length ? list.map((task) => `<div class="row"><div class="row-m"><span class="row-t">${escapeHtml(task.title ?? "Background task")}</span><span class="row-s${task.status === "waiting" ? " warm" : ""}">${escapeHtml(task.status === "waiting" ? "Needs one answer from you" : taskState(task).label)}</span></div></div>`).join("") : `<p class="note">Nothing under way.</p>`);
  }
}

function showTask(taskId, { open = false } = {}) {
  closeSheets();
  if (open) opened.add(taskId);
  render();
  const card = cards.get(taskId);
  if (!card?.isConnected) return;
  following = false;
  card.scrollIntoView({ block: "center", behavior: "smooth" });
  card.classList.remove("flash");
  void card.offsetWidth;
  card.classList.add("flash");
}

const steps = new Map();
const watching = new Set();
const outputs = new Map();
let poppedOut = null;
const POP_KEY = `ev.popped.v1.${conversationId}`;
let restorePop = (() => { try { return sessionStorage.getItem(POP_KEY); } catch { return null; } })();
const pane = { draftFiles: [], draftPath: null, draft: null, timer: null, fetchedAt: 0 };
const EXPLORING = new Set(["read", "searched"]);
const OPENS = new Set(["ran", "read", "searched", "web", "used"]);

function queuedWait(task) {
  if (task?.status === "held") return "waiting until you carry on";
  if (task?.live?.step?.running) return "waiting for its current step to finish, at most 2 minutes";
  return "waiting for its next step";
}
const isAgentWork = (task) => task.capability === "openclaw-general-v1" && task.status !== "queued" || Boolean(steps.get(task.taskId)?.bySeq.size);

function stepsOf(taskId) {
  if (!steps.has(taskId)) steps.set(taskId, { bySeq: new Map(), earlier: false, loaded: false });
  return steps.get(taskId);
}

function takeSteps(incoming) {
  for (const step of incoming) stepsOf(step.taskId).bySeq.set(step.seq, step);
  if (incoming.some((step) => step.taskId === poppedOut)) refreshDrafts();
}

async function loadSteps(taskId, { older = false } = {}) {
  const entry = stepsOf(taskId);
  const first = Math.min(...entry.bySeq.keys());
  const query = older && Number.isFinite(first) ? `?before=${first}` : "";
  try {
    const body = await fetch(`/api/assistant/tasks/${encodeURIComponent(taskId)}/steps${query}`, { cache: "no-store" }).then((response) => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)));
    for (const step of body.steps) entry.bySeq.set(step.seq, step);
    if (older || !entry.loaded) entry.earlier = body.earlier;
    entry.loaded = true;
    const task = tasks.get(taskId);
    if (task && body.live) tasks.set(taskId, { ...task, live: body.live });
  } catch (error) { showStatus(`Couldn't load what the agent did: ${error.message}`); setTimeout(() => showStatus(""), 5_000); }
  render();
  if (poppedOut === taskId) drawPane();
}

const clock = (iso) => { const at = new Date(iso); return Number.isNaN(at.getTime()) ? "" : at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };
function elapsed(iso) {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function feedRows(list) {
  const rows = [];
  for (const step of list) {
    const last = rows.at(-1);
    if (last && EXPLORING.has(step.kind) && last.group && !step.failed) { last.steps.push(step); continue; }
    rows.push({ group: EXPLORING.has(step.kind) && !step.failed, steps: [step] });
  }
  return rows.map(({ steps: run }) => {
    if (run.length === 1) return { step: run[0], label: run[0].label };
    const reads = run.filter((step) => step.kind === "read").flatMap((step) => step.parsed?.map((item) => item.target) ?? [step.label.replace(/^Read /, "")]);
    const searches = run.filter((step) => step.kind === "searched");
    const name = (path) => String(path).split("/").at(-1);
    const parts = [];
    if (reads.length) parts.push(reads.length <= 3 ? `Read ${reads.map(name).join(", ")}` : `Read ${reads.length} files`);
    if (searches.length) parts.push(searches.length === 1 ? searches[0].label : `searched ${searches.length} times`);
    return { step: run[0], label: parts.join(", "), folded: run.length };
  });
}

function feedHtml(task, { limit = 40 } = {}) {
  const entry = steps.get(task.taskId);
  const list = entry ? [...entry.bySeq.values()].sort((a, b) => a.seq - b.seq) : [];
  const rows = feedRows(list);
  const shown = rows.slice(-limit);
  const live = task.live;
  const running = live?.step?.running && ["leased", "running"].includes(task.status) ? live : null;
  const items = shown.map(({ step, label, folded }) => {
    const tone = step.kind === "reviewed" && !step.accepted ? " is-review" : step.cut || step.failed ? " is-cut" : step.kind === "asked" ? " is-review" : "";
    const opens = !folded && OPENS.has(step.kind) && step.id;
    const key = `${task.taskId}|${step.id}`;
    const output = outputs.has(key) ? `<pre class="out">${escapeHtml(outputs.get(key) ?? "Loading…")}</pre>` : "";
    return `<li class="${(tone + (opens ? " opens" : "")).trim()}"${opens ? ` data-step="${escapeHtml(step.id)}" title="Show what it printed"` : ""}><time>${escapeHtml(clock(step.endedAt ?? step.startedAt))}</time><span class="pt"></span><span>${escapeHtml(label)}${step.failed ? " (failed)" : ""}</span>${output}</li>`;
  });
  if (running) items.push(`<li class="is-now"><time>${escapeHtml(clock(running.step.startedAt))}</time><span class="pt"></span><span>${escapeHtml(running.now)} <span class="el">· ${escapeHtml(elapsed(running.step.startedAt))}</span></span></li>`);
  else if (live?.now && ["leased", "running", "verifying", "queued"].includes(task.status)) items.push(`<li class="is-now"><time>${escapeHtml(clock(live.nowAt))}</time><span class="pt"></span><span>${escapeHtml(live.now)}</span></li>`);
  if (!items.length) return `<li><time></time><span class="pt"></span><span>${entry?.loaded ? "Nothing yet." : "Loading…"}</span></li>`;
  return items.join("");
}

function routedLine(task) {
  const model = task.live?.model;
  if (!model) return "";
  const [provider, ...rest] = model.split("/");
  return rest.length ? `On ${rest.join("/")} through ${provider}.` : `On ${model}.`;
}

function drawLive(card, task) {
  const agent = isAgentWork(task);
  const watch = card.querySelector("[data-watch]");
  const pop = card.querySelector("[data-pop]");
  const isOut = poppedOut === task.taskId;
  const open = watching.has(task.taskId) && !isOut;
  watch.hidden = !agent || isOut;
  pop.hidden = !agent;
  setHtml(watch, open ? `${ICON.up}Less` : `${ICON.chevron}Watch`);
  watch.setAttribute("aria-expanded", String(open));
  setHtml(pop, isOut ? `${ICON.back}Pop back in` : `${ICON.out}Pop out`);
  card.classList.toggle("watching", open);
  const box = card.querySelector(".livebox");
  box.hidden = !open;
  if (open) {
    setHtml(box.querySelector(".feed"), feedHtml(task, { limit: 12 }));
    setText(box.querySelector(".routed"), routedLine(task));
  }
  if (isOut) setText(card.querySelector(".now"), "Open beside the chat");
}

function toggleWatch(taskId) {
  if (watching.has(taskId)) watching.delete(taskId);
  else { watching.add(taskId); if (!stepsOf(taskId).loaded) void loadSteps(taskId); }
  render();
}

function popOut(taskId) {
  poppedOut = taskId;
  pane.status = tasks.get(taskId)?.status;
  try { sessionStorage.setItem(POP_KEY, taskId); } catch {}
  pane.draftFiles = []; pane.draftPath = null; pane.draft = null;
  root.classList.add("live-out");
  if (!stepsOf(taskId).loaded) void loadSteps(taskId);
  refreshDrafts(true);
  render();
  drawPane();
  requestAnimationFrame(() => $("pane-input").focus());
}

function popIn() {
  const taskId = poppedOut;
  poppedOut = null;
  restorePop = null;
  try { sessionStorage.removeItem(POP_KEY); } catch {}
  root.classList.remove("live-out");
  clearTimeout(pane.timer);
  render();
  if (taskId) cards.get(taskId)?.querySelector("[data-pop]")?.focus();
}

function refreshDrafts(now = false) {
  if (!poppedOut) return;
  clearTimeout(pane.timer);
  const wait = now ? 0 : Math.max(0, pane.fetchedAt + 500 - Date.now());
  pane.timer = setTimeout(async () => {
    const taskId = poppedOut;
    if (!taskId) return;
    pane.fetchedAt = Date.now();
    const base = `/api/assistant/tasks/${encodeURIComponent(taskId)}/drafts`;
    try {
      const list = await fetch(base, { cache: "no-store" }).then((response) => response.json());
      if (poppedOut !== taskId) return;
      pane.draftFiles = list.files ?? [];
      if (!pane.draftFiles.some((file) => file.path === pane.draftPath)) pane.draftPath = pane.draftFiles[0]?.path ?? null;
      pane.draft = pane.draftPath ? (await fetch(`${base}?path=${encodeURIComponent(pane.draftPath)}`, { cache: "no-store" }).then((response) => response.json())).draft ?? null : null;
    } catch {  }
    if (poppedOut === taskId) drawPane();
  }, wait);
}

function draftKind(task) {
  if (task?.status === "completed") return { heading: "Delivered", badge: "" };
  if (task?.status === "verifying") return { heading: "In review", badge: `<span class="badge b-guess">Being reviewed</span>` };
  return { heading: "Draft so far", badge: `<span class="badge b-guess">Not reviewed yet</span>` };
}

function draftHtml(task) {
  if (!pane.draftFiles.length) return `<p class="note">${task?.status === "completed" ? "No files." : "Nothing written yet."}</p>`;
  const chooser = pane.draftFiles.length > 1 ? `<div class="files">${pane.draftFiles.slice(0, 8).map((file) => `<button type="button" class="btn quiet" data-draft="${escapeHtml(file.path)}" aria-pressed="${file.path === pane.draftPath}">${escapeHtml(file.path)}</button>`).join("")}</div>` : "";
  const draft = pane.draft;
  const body = !draft ? `<p class="note">Loading…</p>` : draft.text !== undefined ? `<pre>${escapeHtml(draft.text)}</pre>` : `<p class="note">${draft.binary ? "Not a text file." : "Too large to show here."} ${escapeHtml(String(draft.bytes))} bytes, last changed ${escapeHtml(clock(draft.modifiedAt))}.</p>`;
  return `${chooser}<div class="tile doc"><div class="card-h"><span class="doc-t">${escapeHtml(pane.draftPath ?? "")}</span>${draftKind(task).badge}</div>${body}</div>`;
}

function drawPane() {
  const task = poppedOut ? tasks.get(poppedOut) : null;
  if (!task) { if (poppedOut) popIn(); return; }
  setText($("pane-title"), task.title ?? "Background task");
  if (task.status !== pane.status) { pane.status = task.status; refreshDrafts(); }
  const state = taskState(task);
  const badge = $("pane-state");
  badge.className = `state ${state.tone}`.trim();
  const round = task.live?.round > 1 ? `, round ${task.live.round}` : "";
  setText(badge.querySelector(".state-label"), `${state.label}${["leased", "running", "verifying"].includes(task.status) ? round : ""}`);
  const holdButton = $("pane-hold");
  holdButton.hidden = task.status === "completed";
  setHtml(holdButton, task.status === "held" ? `${ICON.play}Carry on` : `${ICON.pause}Hold`);
  holdButton.disabled = holdCommands.has(task.taskId);
  const entry = steps.get(task.taskId);
  const body = $("pane-body");
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  setHtml(body, `<section><h3>Live</h3>${entry?.earlier ? `<button type="button" class="btn quiet" data-older>Earlier steps</button>` : ""}<ul class="feed" aria-live="polite">${feedHtml(task, { limit: 400 })}</ul></section><section><h3>${draftKind(task).heading}</h3>${draftHtml(task)}</section><p class="routed">${escapeHtml(routedLine(task))}</p>`);
  if (atBottom) body.scrollTop = body.scrollHeight;
  const waiting = (task.live?.queued ?? []).map((id) => messages.get(id)).filter((message) => message?.toAgent);
  const queued = $("pane-queued");
  queued.hidden = !waiting.length;
  setHtml(queued, waiting.map((message) => `<li>${escapeHtml(queuedWait(task).replace(/^w/, "W"))}: ${escapeHtml(message.content)}</li>`).join(""));
  const open = task.status !== "completed";
  $("pane-input").placeholder = task.status === "held" ? "Tell it something and it carries on" : task.status === "completed" ? "Tell it something to reopen this work" : "Tell this agent something";
  $("pane-now").hidden = !["leased", "running"].includes(task.status) || !open;
}

async function toggleOutput(taskId, stepId) {
  const key = `${taskId}|${stepId}`;
  if (outputs.has(key)) { outputs.delete(key); render(); if (poppedOut === taskId) drawPane(); return; }
  outputs.set(key, null);
  render(); if (poppedOut === taskId) drawPane();
  try {
    const body = await fetch(`/api/assistant/tasks/${encodeURIComponent(taskId)}/steps/${encodeURIComponent(stepId)}/output`, { cache: "no-store" }).then((response) => response.json());
    if (!outputs.has(key)) return;
    outputs.set(key, body.output ? (body.output.text || "(printed nothing)") : "The agent's record of this step is gone.");
  } catch { outputs.set(key, "Couldn't load it just now."); }
  render(); if (poppedOut === taskId) drawPane();
}

async function tellAgent(mode) {
  const taskId = poppedOut;
  const input = $("pane-input");
  const text = input.value.trim();
  if (!taskId || !text) return;
  input.value = "";
  try {
    const response = await fetch(`/api/assistant/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientMessageId: crypto.randomUUID(), text, mode })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    upsertMessages([body.message]);
    const task = tasks.get(taskId);
    if (task && body.live) tasks.set(taskId, { ...task, live: body.live });
    render();
  } catch (error) {
    input.value = text;
    showStatus(`Not sent to the agent: ${error.message}`);
    setTimeout(() => showStatus(""), 5_000);
  }
}

$("pane-form").addEventListener("submit", (event) => { event.preventDefault(); void tellAgent("next"); });
$("pane-now").addEventListener("click", () => void tellAgent("interrupt"));
$("pane-in").addEventListener("click", () => popIn());
$("pane-hold").addEventListener("click", (event) => {
  const task = tasks.get(poppedOut);
  if (!task) return;
  event.currentTarget.disabled = true;
  void holdTask(task.taskId, true, task.status === "held" ? "carry_on" : "hold");
});
$("pane-body").addEventListener("click", (event) => {
  if (event.target.closest("[data-older]")) { void loadSteps(poppedOut, { older: true }); return; }
  const file = event.target.closest("[data-draft]");
  if (file) { pane.draftPath = file.dataset.draft; pane.draft = null; drawPane(); refreshDrafts(true); return; }
  const row = event.target.closest(".feed li[data-step]");
  if (row) void toggleOutput(poppedOut, row.dataset.step);
});
document.addEventListener("keydown", (event) => { if (event.key === "Escape" && poppedOut && !SHEETS.some((name) => root.classList.contains(name))) popIn(); });
setInterval(() => { if (watching.size || poppedOut) render(); }, 10_000);

let source = null;
let retryMs = 1_000;
let retryTimer = null;

function applySnapshot(data) {
  messages.clear();
  tasks.clear();
  upsertMessages(data.messages);
  upsertTasks(data.tasks);
  thinking = Boolean(data.thinking);
  earlier = Boolean(data.earlier);
  takeLook(data.look);
  takeHeld(data.held ?? null);
  if (Array.isArray(data.approvals)) takeApprovals(data.approvals, { notify: false });
  if (Array.isArray(data.nodes)) takeNodes(data.nodes);
  loaded = true;
  render();
  toBottom();
  void loadThreads();
}

function applyChange(data) {
  if (focus) for (const message of data.messages ?? []) if (focus.messages.has(message.messageId)) focus.messages.set(message.messageId, message);
  if (data.threadsChanged) threadsSoon();
  upsertMessages(data.messages);
  upsertTasks(data.tasks);
  for (const record of data.live ?? []) {
    const task = tasks.get(record.taskId);
    if (task) tasks.set(record.taskId, { ...task, live: record });
  }
  takeSteps(data.steps ?? []);
  if (typeof data.thinking === "boolean") thinking = data.thinking;
  if (data.look) takeLook(data.look);
  if ("held" in data) takeHeld(data.held);
  if (Array.isArray(data.approvals)) takeApprovals(data.approvals, { notify: true });
  if (Array.isArray(data.nodes)) takeNodes(data.nodes);
  render();
}

function connect() {
  clearTimeout(retryTimer);
  source?.close();
  source = new EventSource(`/api/assistant/stream?conversationId=${encodeURIComponent(conversationId)}`);
  source.addEventListener("open", () => {
    retryMs = 1_000;
    authMissing = false;
    connection = "live";
    showStatus();
  });
  source.addEventListener("snapshot", (event) => {
    try { applySnapshot(JSON.parse(event.data)); } catch (error) { console.error(error); }
    void retryPending();
  });
  source.addEventListener("change", (event) => {
    try { applyChange(JSON.parse(event.data)); } catch (error) { console.error(error); }
  });
  source.addEventListener("error", () => {
    connection = "lost";
    if (source.readyState === EventSource.CLOSED) {
      void fetch(`/api/assistant/conversation?conversationId=${encodeURIComponent(conversationId)}&after=${Number.MAX_SAFE_INTEGER}`, { cache: "no-store" }).catch(() => {});
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
    }
    showStatus();
  });
}

async function loadEarlier() {
  if (loadingEarlier || !earlier) return;
  const first = Math.min(...[...messages.values()].map((message) => message.sequence));
  if (!Number.isFinite(first)) return;
  loadingEarlier = true;
  elements.earlier.disabled = true;
  try {
    const response = await fetch(`/api/assistant/conversation?conversationId=${encodeURIComponent(conversationId)}&before=${first}`, { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    const fromBottom = elements.stream.scrollHeight - elements.stream.scrollTop;
    for (const message of body.messages ?? []) if (!messages.has(message.messageId)) messages.set(message.messageId, message);
    earlier = Boolean(body.earlier);
    following = false;
    render();
    elements.stream.scrollTop = elements.stream.scrollHeight - fromBottom;
  } catch (error) {
    showStatus(`Could not load earlier messages: ${error.message}`);
    setTimeout(() => showStatus(""), 4_000);
  } finally {
    loadingEarlier = false;
    elements.earlier.disabled = false;
  }
}

async function sendPending(item) {
  item.failed = false;
  pending.set(item.clientMessageId, item);
  persistPending();
  render();
  try {
    const response = await fetch("/api/assistant/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId, clientMessageId: item.clientMessageId, text: item.text })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    pending.delete(item.clientMessageId);
    persistPending();
    if (body.message?.messageId) {
      const answered = [...messages.values()].some((message) => message.replyTo === body.message.messageId);
      if (!messages.has(body.message.messageId)) messages.set(body.message.messageId, body.message);
      if (!answered) awaiting = body.message.messageId;
    }
    statusNote = "";
    showStatus();
    render();
  } catch (error) {
    item.failed = true;
    pending.set(item.clientMessageId, item);
    persistPending();
    showStatus();
    render();
  }
}

let retrying = false;
async function retryPending() {
  if (retrying || !pending.size) return;
  retrying = true;
  try { for (const item of [...pending.values()]) await sendPending(item); }
  finally { retrying = false; }
}

function saveDraft() {
  try {
    if (elements.input.value) localStorage.setItem(DRAFT_KEY, elements.input.value);
    else localStorage.removeItem(DRAFT_KEY);
  } catch {}
}

function resizeInput() {
  elements.input.style.height = "auto";
  elements.input.style.height = `${Math.min(Math.max(elements.input.scrollHeight, 44), 160)}px`;
}

elements.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = elements.input.value.trim();
  if (!text) return;
  elements.input.value = "";
  saveDraft();
  resizeInput();
  following = true;
  const clientMessageId = crypto.randomUUID();
  focus?.sent.add(clientMessageId);
  void sendPending({ clientMessageId, text, createdAt: new Date().toISOString(), failed: false });
});
elements.input.addEventListener("input", () => { resizeInput(); saveDraft(); });
elements.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    elements.composer.requestSubmit();
  }
});

async function holdTask(taskId, retryOnConflict = true, type = "hold") {
  const task = tasks.get(taskId);
  if (!task || (type === "hold" ? resting(task) : task.status !== "held")) return;
  const commandId = holdCommands.get(taskId) ?? crypto.randomUUID();
  holdCommands.set(taskId, commandId);
  try {
    const response = await fetch(`/api/assistant/tasks/${encodeURIComponent(taskId)}/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commandId, type, expectedRevision: task.revision })
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && retryOnConflict) {
      const latest = await fetch(`/api/assistant/tasks?conversationId=${encodeURIComponent(conversationId)}`, { cache: "no-store" }).then((reply) => reply.json()).catch(() => ({}));
      upsertTasks((latest.tasks ?? []).filter((item) => item.taskId === taskId));
      holdCommands.delete(taskId);
      return holdTask(taskId, false, type);
    }
    if (!response.ok) throw new Error(body.error ?? `${type === "hold" ? "Hold" : "Carry on"} failed: HTTP ${response.status}`);
    holdCommands.delete(taskId);
    upsertTasks([body.task]);
  } catch (error) {
    holdCommands.delete(taskId);
    showStatus(error.message);
    setTimeout(() => showStatus(""), 5_000);
  }
  render();
}

elements.col.addEventListener("change", (event) => {
  const select = event.target.closest("select[data-move]");
  if (select?.value) void placeItem(select.dataset.move, select.value);
});

async function placeItem(item, to) {
  if (await threadCommand("move", { item, to, ...(to === null ? { from: focus?.threadId } : {}) })) await loadFocus();
}

elements.col.addEventListener("click", (event) => {
  const unplace = event.target.closest("[data-unplace]");
  if (unplace) { unplace.disabled = true; void placeItem(unplace.dataset.unplace, null); return; }
  if (event.target.closest("#earlier")) { void loadEarlier(); return; }
  const strand = event.target.closest(".strand");
  if (strand) { void focusThread(strand.dataset.thread); return; }
  const card = event.target.closest("[data-task-id]");
  if (!card) return;
  const taskId = card.dataset.taskId;
  if (event.target.closest("[data-toggle]")) {
    if (opened.has(taskId)) opened.delete(taskId); else opened.add(taskId);
    const task = tasks.get(taskId);
    if (task) cardNode(task);
    return;
  }
  const hold = event.target.closest("[data-hold]");
  if (hold) {
    hold.disabled = true;
    void holdTask(taskId);
    return;
  }
  const carry = event.target.closest("[data-carry]");
  if (carry) { carry.disabled = true; void holdTask(taskId, true, "carry_on"); return; }
  if (event.target.closest("[data-watch]")) { toggleWatch(taskId); return; }
  if (event.target.closest("[data-pop]")) { if (poppedOut === taskId) popIn(); else popOut(taskId); return; }
  const row = event.target.closest(".feed li[data-step]");
  if (row) void toggleOutput(taskId, row.dataset.step);
});

elements.stream.addEventListener("scroll", () => {
  const { scrollTop, scrollHeight, clientHeight } = elements.stream;
  following = scrollHeight - scrollTop - clientHeight < 80;
  if (scrollTop < 120 && earlier) void loadEarlier();
}, { passive: true });

new ResizeObserver(() => { if (following) toBottom(); }).observe(elements.col);

const SHEETS = ["sheet-find", "sheet-work", "sheet-control", "sheet-you", "sheet-settings"];
let sheetOpener = null;
function openSheet(name, opener) {
  closeSheets({ restore: false });
  sheetOpener = opener ?? document.activeElement;
  root.classList.add(name);
  if (name === "sheet-work") renderWork();
  if (name === "sheet-control") { renderControl(); void loadControl(); }
  if (name === "sheet-find") { renderBrowse(); elements.findInput.placeholder = focus ? `Search in ${focus.name}` : "Search everything said and done"; void loadThreads(); }
  const sheet = { "sheet-find": "sheet-find", "sheet-work": "sheet-work", "sheet-control": "sheet-control", "sheet-you": "sheet-you", "sheet-settings": "sheet-look" }[name];
  const focusable = name === "sheet-find" ? elements.findInput : $(sheet).querySelector("button, input");
  requestAnimationFrame(() => focusable?.focus());
}
function closeSheets({ restore = true } = {}) {
  const wasOpen = SHEETS.some((name) => root.classList.contains(name));
  root.classList.remove(...SHEETS);
  if (restore && wasOpen && sheetOpener?.isConnected) sheetOpener.focus();
}

$("open-find").addEventListener("click", (event) => openSheet("sheet-find", event.currentTarget));
$("open-work").addEventListener("click", (event) => openSheet("sheet-work", event.currentTarget));
$("open-control").addEventListener("click", (event) => openSheet("sheet-control", event.currentTarget));
$("open-you").addEventListener("click", (event) => { openSheet("sheet-you", event.currentTarget); void showUnderstanding(); });
$("open-look").addEventListener("click", (event) => { openSheet("sheet-settings", event.currentTarget); settingsTab(["models", "accounts", "files", "look"].find((name) => root.classList.contains(`stab-${name}`)) ?? "models"); });
$("scrim").addEventListener("click", () => closeSheets());
for (const button of document.querySelectorAll("[data-close]")) button.addEventListener("click", () => closeSheets());
document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeSheets(); });

elements.workBody.addEventListener("click", (event) => {
  const hold = event.target.closest("[data-hold]");
  if (hold) { hold.disabled = true; void holdTask(hold.dataset.hold); return; }
  const show = event.target.closest("[data-show]");
  if (!show) return;
  const taskId = show.dataset.show;
  const task = tasks.get(taskId);
  showTask(taskId, { open: task?.status === "completed" });
  if (task?.status === "waiting") elements.input.focus({ preventScroll: true });
});

const LOOK_DEFAULTS = { theme: "aurora", accent: "sky", glass: "frosted", layout: "column", density: "cosy", font: "sans" };
const LOOK_CHOICES = { theme: ["aurora", "graphite", "frost", "dawn"], accent: ["sky", "iris", "mint", "amber", "rose", "mono"], glass: ["clear", "frosted", "solid"], layout: ["column", "rail"], density: ["cosy", "compact"], font: ["sans", "serif", "mono"] };
const look = { ...LOOK_DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem(LOOK_KEY) ?? "{}");
  for (const [key, choices] of Object.entries(LOOK_CHOICES)) if (choices.includes(saved?.[key])) look[key] = saved[key];
} catch {}

function takeLook(saved) {
  if (!saved || typeof saved !== "object") return;
  let changed = false;
  for (const [key, choices] of Object.entries(LOOK_CHOICES)) if (choices.includes(saved[key]) && look[key] !== saved[key]) { look[key] = saved[key]; changed = true; }
  if (!changed) return;
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(look)); } catch {}
  applyLook();
}

function applyLook() {
  for (const [key, choices] of Object.entries(LOOK_CHOICES)) for (const choice of choices) root.classList.toggle(`${key}-${choice}`, look[key] === choice);
  for (const button of document.querySelectorAll("[data-look]")) {
    const [key, value] = button.dataset.look.split(":");
    button.setAttribute("aria-pressed", String(look[key] === value));
  }
  const light = look.theme === "frost" || look.theme === "dawn";
  document.querySelector('meta[name="theme-color"]').setAttribute("content", { aurora: "#0a0d13", graphite: "#0d0e0f", frost: "#e4e9f1", dawn: "#efe8df" }[look.theme]);
  document.body.style.background = { aurora: "#0a0d13", graphite: "#0d0e0f", frost: "#e4e9f1", dawn: "#efe8df" }[look.theme];
  document.documentElement.style.colorScheme = light ? "light" : "dark";
  renderWork();
}

$("sheet-look").addEventListener("click", (event) => {
  const button = event.target.closest("[data-look]");
  if (!button) return;
  const [key, value] = button.dataset.look.split(":");
  look[key] = value;
  applyLook();
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(look)); } catch {}
  fetch("/api/assistant/settings/look", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ look }) }).catch(() => {});
});

const NUMBER = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const count = (n, word, plural = `${word}s`) => `${NUMBER[n] ?? n} ${n === 1 ? word : plural}`;
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

function threadLine(thread) {
  const days = (thread.days ?? []).slice(0, 2).map((day, index) => { const label = dayLabel(`${day}T12:00:00`); return index && /^(Today|Yesterday|Last )/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label; });
  const when = days.join(" and ") || "";
  const by = (statuses) => thread.work.filter((work) => statuses.includes(work.status)).length;
  const under = by(["queued", "leased", "running", "verifying"]);
  const asking = by(["waiting"]);
  const held = by(["held"]);
  const delivered = by(["completed"]);
  const work = [
    under && `${count(under, "piece")} of work under way`,
    asking && `${count(asking, "question")} for you`,
    held && `${count(held, "piece")} on hold`,
    delivered && !under && !asking && `delivered${delivered > 1 ? ` ${count(delivered, "time")}` : ""}`
  ].filter(Boolean).join(", ") || "Mentioned, nothing started";
  const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);
  return [thread.quiet ? "Quiet" : "", when, sentence(work)].filter(Boolean).join(". ");
}

let threadsTimer = null;
function threadsSoon() {
  clearTimeout(threadsTimer);
  threadsTimer = setTimeout(() => { void loadThreads(); if (focus) void loadFocus(); }, 250);
}

async function loadThreads() {
  try {
    const response = await fetch("/api/assistant/threads", { cache: "no-store" });
    if (!response.ok) return;
    threadList = await response.json();
  } catch { return; }
  if (focus) {
    const now = threadList.threads.find((thread) => thread.threadId === focus.threadId);
    if (now) { focus.name = now.name; setText(elements.focusTitle, now.name); }
  }
  renderBrowse();
  render();
}

function renderBrowse() {
  if (!threadList) { setHtml(elements.findBrowse, `<p class="lede pad">One conversation, always.</p>`); return; }
  const { threads, notGrouped, lastRegroup, collecting } = threadList;
  const row = (thread) => `<button class="prow" type="button" data-thread="${escapeHtml(thread.threadId)}" aria-pressed="${focus?.threadId === thread.threadId}"><span class="row-m"><span class="row-t">${escapeHtml(thread.name)}</span><span class="row-s">${escapeHtml(threadLine(thread))}</span></span></button>`;
  const options = threads.filter((thread) => !thread.quiet).map((thread) => `<option value="${escapeHtml(thread.threadId)}">${escapeHtml(thread.name)}</option>`).join("");
  const loose = (item) => {
    const target = item.messageId ? ` data-message="${escapeHtml(item.messageId)}" data-sequence="${escapeHtml(item.sequence ?? "")}" data-conversation="${escapeHtml(item.conversationId ?? "")}"` : item.workId ? ` data-work="${escapeHtml(item.workId)}"` : "";
    return `<div class="loose"><button class="prow hit" type="button"${target}><span class="row-m"><span class="row-s">${escapeHtml(dayLabel(item.at))}${item.kind === "work" ? ", work" : item.kind === "import" ? ", imported" : ""}</span><span>${escapeHtml(item.text)}</span></span></button>${options ? `<select data-move="${escapeHtml(item.item)}" aria-label="Put in a thread"><option value="">Put in…</option>${options}</select>` : ""}</div>`;
  };
  const organised = lastRegroup
    ? `<span>Last organised ${escapeHtml(shortWhen(lastRegroup.at))}: ${escapeHtml(lastRegroup.undone ? "undone" : lastRegroup.summary)}.</span>${lastRegroup.undone || lastRegroup.summary === "Nothing changed" ? "" : `<button class="lnk" type="button" data-undo="${escapeHtml(lastRegroup.regroupId)}">Undo</button>`}`
    : "";
  setHtml(elements.findBrowse, [
    `<p class="lede pad">One conversation, always. I gather what belongs to the same work, whenever it was said, so you can pull it out.</p>`,
    `<button class="prow" type="button" data-thread="" aria-pressed="${!focus}"><span class="row-m"><span class="row-t">Everything</span><span class="row-s">The whole conversation, in order</span></span></button>`,
    threads.length ? `<h3>Threads of work</h3>${threads.map(row).join("")}` : "",
    collecting && !threads.length ? `<p class="note pad">I'm collecting for now. Once I've seen a few days of your work, I'll group it into threads. You can also ask me to organise it now.</p>` : "",
    notGrouped.count ? `<h3>Not grouped yet</h3><p class="note pad">${notGrouped.count === 1 ? "One new thing waits" : `${capital(count(notGrouped.count, "new thing"))} wait`} here until I next organise your work. Nothing here is lost.</p>${notGrouped.items.slice(0, 8).map(loose).join("")}${notGrouped.count > 8 ? `<p class="note pad">And ${notGrouped.count - 8} more.</p>` : ""}` : "",
    `<div class="organise">${organised}<button class="lnk" type="button" data-organise>Organise now</button></div>`
  ].join(""));
}

async function focusThread(threadId) {
  closeSheets({ restore: false });
  if (!threadId) {
    focus = null;
    root.classList.add("focus-all");
    setText(elements.focusTitle, "KenWise");
    following = true;
    render();
    toBottom();
    return;
  }
  const name = threadList?.threads.find((thread) => thread.threadId === threadId)?.name ?? "Thread";
  focus = { threadId, name, messages: new Map(), sent: new Set() };
  root.classList.remove("focus-all");
  setText(elements.focusTitle, name);
  await loadFocus();
  following = true;
  toBottom();
}

async function loadFocus() {
  const threadId = focus?.threadId;
  if (!threadId) return;
  try {
    const response = await fetch(`/api/assistant/threads/${encodeURIComponent(threadId)}`, { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    if (focus?.threadId !== threadId) return;
    if (body.thread.threadId !== threadId) { focus.threadId = body.thread.threadId; }
    focus.name = body.thread.name;
    setText(elements.focusTitle, body.thread.name);
    focus.messages = new Map(body.messages.map((message) => [message.messageId, message]));
    upsertTasks(body.tasks);
    render();
  } catch (error) {
    showStatus(`Could not open that thread: ${error.message}`);
    setTimeout(() => showStatus(""), 4_000);
  }
}

$("unfocus").addEventListener("click", () => void focusThread(null));

elements.findBrowse.addEventListener("click", (event) => {
  const thread = event.target.closest("[data-thread]");
  if (thread) { void focusThread(thread.dataset.thread || null); return; }
  const hit = event.target.closest("button.hit");
  if (hit) { void openHit(hit.dataset); return; }
  const undo = event.target.closest("[data-undo]");
  if (undo) { undo.disabled = true; void threadCommand("undo", { regroupId: undo.dataset.undo }); return; }
  if (event.target.closest("[data-organise]")) {
    void threadCommand("regroup", {}).then((ok) => { if (ok) { const line = elements.findBrowse.querySelector(".organise"); if (line) line.innerHTML = "<span>Organising your work. This takes a minute or two; this list updates when it is done.</span>"; } });
  }
});

elements.findBrowse.addEventListener("change", (event) => {
  const select = event.target.closest("select[data-move]");
  if (select?.value) void threadCommand("move", { item: select.dataset.move, to: select.value });
});

async function threadCommand(name, body) {
  try {
    const response = await fetch(`/api/assistant/threads/${name}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const reply = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(reply.error ?? `HTTP ${response.status}`);
    await loadThreads();
    return true;
  } catch (error) {
    showStatus(error.message);
    setTimeout(() => showStatus(""), 5_000);
    return false;
  }
}

let searchTimer = null;
let searchSeq = 0;
elements.findInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 220);
});

const [MARK_OPEN, MARK_CLOSE] = ["\u0002", "\u0003"];
function marked(excerpt) {
  return String(excerpt ?? "").split(MARK_OPEN).map((part, index) => {
    if (!index) return escapeHtml(part);
    const [hit, rest = ""] = part.split(MARK_CLOSE);
    return `<mark>${escapeHtml(hit)}</mark>${escapeHtml(rest)}`;
  }).join("");
}

function hitWhere(hit) {
  const day = hit.atIso ? dayLabel(hit.atIso) : "";
  const what = hit.kind === "message" ? (hit.from === "person" ? "you said" : "")
    : hit.kind === "work" ? `the work “${hit.title ?? "untitled"}”`
      : hit.kind === "result" ? "in the delivered result"
        : hit.kind === "memory" ? `noted about you${hit.status === "earlier version" ? ", earlier" : ""}`
          : hit.kind === "history" ? "in what has happened"
            : hit.kind === "session" ? `in a ${hit.tool ?? "outside"} session${hit.project ? ` (${hit.project})` : ""}` : hit.kind;
  return [day, what].filter(Boolean).join(", ");
}

let lastQuery = "";
async function runSearch() {
  const query = elements.findInput.value.trim();
  lastQuery = query;
  const seq = ++searchSeq;
  root.classList.toggle("search-yes", Boolean(query));
  if (!query) { elements.findResults.innerHTML = ""; return; }
  const scoped = focus ? `&thread=${encodeURIComponent(focus.threadId)}` : "";
  try {
    const response = await fetch(`/api/assistant/search?q=${encodeURIComponent(query)}${scoped}`, { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (seq !== searchSeq) return;
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    const hits = body.hits ?? [];
    const groups = new Map();
    for (const hit of hits) {
      const label = hit.threads?.[0]?.name ?? (["memory", "history"].includes(hit.kind) ? "What I know about you" : "Not grouped yet");
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(hit);
    }
    const threadCount = hits.length ? new Set(hits.map((hit) => hit.threads?.[0]?.id).filter(Boolean)).size : 0;
    const scope = focus ? ` <button class="lnk" type="button" data-everywhere>Search everything</button>` : "";
    setHtml(elements.findNote, hits.length
      ? `${escapeHtml(capital(count(hits.length, "place")))}${focus ? ` in ${escapeHtml(focus.name)}` : threadCount ? `, in ${escapeHtml(count(threadCount, "thread"))} of work` : ""}.${scope}`
      : `Nothing found by those words${focus ? ` in ${escapeHtml(focus.name)}` : ""}.${scope} <button class="lnk" type="button" data-ask>Ask KenWise to find it</button>`);
    elements.findResults.innerHTML = [...groups].map(([label, list]) => `<h3>${escapeHtml(label)}</h3>${list.map((hit) => {
      const messageId = hit.kind === "message" ? hit.id.slice("message:".length) : "";
      const workId = hit.work?.startsWith("work:") ? hit.work.slice(5) : "";
      const data = [
        messageId && `data-message="${escapeHtml(messageId)}" data-sequence="${escapeHtml(hit.sequence ?? "")}" data-conversation="${escapeHtml(hit.conversation ?? "")}"`,
        workId && `data-work="${escapeHtml(workId)}"`,
        hit.threads?.[0] && `data-in-thread="${escapeHtml(hit.threads[0].id.slice(7))}"`,
        ["memory", "history"].includes(hit.kind) && `data-you="1"`
      ].filter(Boolean).join(" ");
      return `<button class="prow hit" type="button" ${data}><span class="row-m"><span class="row-s">${escapeHtml(hitWhere(hit))}</span><span>${marked(hit.excerpt)}</span></span></button>`;
    }).join("")}`).join("");
  } catch (error) {
    if (seq === searchSeq) elements.findNote.textContent = `Search failed: ${error.message}`;
  }
}

elements.findNote.addEventListener("click", (event) => {
  if (event.target.closest("[data-everywhere]")) { focus = null; root.classList.add("focus-all"); setText(elements.focusTitle, "KenWise"); render(); void runSearch(); return; }
  if (event.target.closest("[data-ask]") && lastQuery) {
    closeSheets();
    const clientMessageId = crypto.randomUUID();
    focus?.sent.add(clientMessageId);
    following = true;
    void sendPending({ clientMessageId, text: `Can you find where we talked about ${lastQuery}?`, createdAt: new Date().toISOString(), failed: false });
  }
});

async function jumpToMessage(messageId, sequence) {
  if (focus && !focusedMessages().some((message) => message.messageId === messageId)) await focusThread(null);
  if (!messages.has(messageId) && Number.isInteger(sequence) && !focus) {
    const first = Math.min(...[...messages.values()].map((message) => message.sequence));
    if (Number.isFinite(first) && sequence < first) {
      try {
        const response = await fetch(`/api/assistant/conversation?conversationId=${encodeURIComponent(conversationId)}&before=${first}&from=${Math.max(1, sequence - 10)}`, { cache: "no-store" });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
        for (const message of body.messages ?? []) if (!messages.has(message.messageId)) messages.set(message.messageId, message);
        earlier = Boolean(body.earlier);
      } catch (error) { showStatus(`Could not open that point: ${error.message}`); setTimeout(() => showStatus(""), 4_000); return; }
    }
  }
  following = false;
  render();
  const node = [...elements.col.querySelectorAll("[data-message-id]")].find((item) => item.dataset.messageId === messageId);
  if (!node) return;
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.remove("flash");
  void node.offsetWidth;
  node.classList.add("flash");
}

async function openHit(data) {
  closeSheets();
  if (data.message && (!data.conversation || data.conversation === conversationId)) { await jumpToMessage(data.message, Number(data.sequence) || null); return; }
  if (data.work && tasks.has(data.work)) { showTask(data.work, { open: true }); return; }
  if (data.inThread) { await focusThread(data.inThread); return; }
  if (data.you) { openSheet("sheet-you"); void showUnderstanding(); }
}

elements.findResults.addEventListener("click", (event) => {
  const hit = event.target.closest("button.hit");
  if (hit) void openHit(hit.dataset);
});

let memoryClaims = [];
let historyLines = [];
let editingClaimId = null;
let memoryFilter = "all";
const KIND_LABELS = { fact: "About you", preference: "Preference", goal: "Goal", agreement: "How KenWise works with you", state: "Right now", lesson: "Lesson from earlier work" };
const claimText = (claim) => typeof claim.current.value === "string" ? claim.current.value : claim.current.value?.text ?? "";
function claimStanding(claim) {
  const current = claim.current;
  if (current.status === "candidate") return { kind: "guess", badge: "My guess", className: "b-guess" };
  if (current.status === "disputed") return { kind: "other", badge: "You have said both", className: "" };
  if (current.status !== "active") return { kind: "other", badge: current.status, className: "" };
  if (current.value?.reliedBecause) return { kind: "relied", badge: "Relied on", className: "" };
  if (current.authorType === "user") return { kind: "said", badge: "You said", className: "b-said" };
  return { kind: "other", badge: "", className: "" };
}
const day = (iso) => String(iso ?? "").slice(0, 10);
const evidenceItem = (item) => `<li>${escapeHtml(day(item.at))}: ${item.forgotten ? "(forgotten)" : item.said ? `“${escapeHtml(item.said)}”` : item.work ? `work “${escapeHtml(item.work)}”` : "entered by hand"}${item.situation && !item.forgotten ? `, when ${escapeHtml(item.situation)}` : ""}</li>`;

function renderMemory() {
  const shown = memoryClaims.filter((claim) => memoryFilter === "all" || claimStanding(claim).kind === memoryFilter);
  elements.memoryList.innerHTML = shown.length ? shown.map((claim) => {
    const standing = claimStanding(claim);
    const meta = [KIND_LABELS[claim.kind] ?? claim.kind, claim.current.value?.state ? String(claim.current.value.state).replace("_", " ") : "", claim.kind === "state" && claim.current.value?.until ? `until ${claim.current.value.until}` : "", `revision ${claim.current.revision}`].filter(Boolean);
    return `<article class="tile mem" data-claim-id="${escapeHtml(claim.claimId)}">
      <p>${escapeHtml(claimText(claim))}</p>
      <div class="meta">${standing.badge ? `<span class="badge ${standing.className}">${escapeHtml(standing.badge)}</span>` : ""}<span>${escapeHtml(meta.join(" · "))}</span></div>
      ${claim.current.value?.reliedBecause ? `<p class="why">Why: ${escapeHtml(claim.current.value.reliedBecause)}</p>` : ""}
      ${claim.evidence?.length ? `<details class="why"><summary>What this rests on (${claim.evidence.length})</summary><ul>${claim.evidence.map(evidenceItem).join("")}</ul></details>` : ""}
      ${editingClaimId === claim.claimId ? `<form class="edit"><input class="in" name="value" maxlength="2000" value="${escapeHtml(claimText(claim))}" aria-label="Correct what I remember" required><button class="btn" type="submit">Save</button></form>` : ""}
      <div class="links">
        <button type="button" class="lnk" data-memory-action="explain">Why I remember this</button>
        <button type="button" class="lnk" data-memory-action="correct">Correct</button>
        <button type="button" class="lnk" data-memory-action="stop_use">Stop using</button>
        <button type="button" class="lnk" data-memory-action="erase">Erase</button>
      </div>
      <p class="note memory-note" aria-live="polite"></p>
    </article>`;
  }).join("") : `<p class="note">${memoryClaims.length ? "Nothing of this kind." : "Nothing noted yet. I learn from our conversation and from finished work."}</p>`;
  elements.historyList.innerHTML = historyLines.length ? [...historyLines].reverse().map((line) => `
    <details class="hist">
      <summary><span class="when">${escapeHtml(line.label)}</span><span class="row-m"><span>${escapeHtml(line.text)}</span></span></summary>
      <ul>${(line.events ?? []).map((event) => `<li>${escapeHtml(day(event.at))}: ${event.work !== undefined ? `work “${escapeHtml(event.work ?? "untitled")}” settled` : `“${escapeHtml(event.said ?? "")}”`}</li>`).join("")}</ul>
    </details>`).join("") : `<div class="row"><span class="row-s">Nothing has happened yet.</span></div>`;
  for (const button of elements.memoryFilter.querySelectorAll("[data-filter]")) button.setAttribute("aria-pressed", String(button.dataset.filter === memoryFilter));
}

async function loadMemory() {
  const response = await fetch("/api/assistant/memory?scope=global", { cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Memory load failed: HTTP ${response.status}`);
  memoryClaims = body.claims ?? [];
  const timeline = await fetch("/api/assistant/timeline", { cache: "no-store" });
  historyLines = timeline.ok ? (await timeline.json().catch(() => ({}))).lines ?? [] : [];
  renderMemory();
}

async function memoryCommand(command) {
  const response = await fetch("/api/assistant/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Memory change failed: HTTP ${response.status}`);
  await loadMemory();
  return body;
}

let understanding = null;
let openLine = null;
const FIRMNESS = { said: "Firm", relied: "Usually", guess: "Trying this" };

async function loadUnderstanding() {
  const response = await fetch("/api/assistant/understanding", { cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Could not load the understanding: HTTP ${response.status}`);
  understanding = body;
  renderUnderstanding();
}

function renderUnderstanding() {
  if (!understanding) return;
  const { rightNow = [], portrait, calls = [] } = understanding;
  const under = workGroups();
  const busy = under.under.length + under.needs.length;
  const now = [...rightNow.map((item) => item.text), ...(busy ? [busy === 1 ? "One thing under way" : `${busy} things under way`] : [])];
  $("you-now").hidden = !now.length;
  setHtml($("you-now-chips"), now.map((text) => `<span class="chip">${escapeHtml(text)}</span>`).join(""));

  const lines = portrait?.lines ?? [];
  if (!lines.some((line) => line.lineId === openLine)) openLine = null;
  const box = $("you-portrait");
  box.classList.toggle("opened", Boolean(openLine));
  setHtml(box, lines.map((line) => {
    const verdict = line.reaction?.verdict;
    const open = line.lineId === openLine;
    return `<button type="button" data-line="${escapeHtml(line.lineId)}" aria-pressed="${open}" aria-expanded="${open}"${verdict === "not_quite" ? ` class="challenged"` : ""}>${escapeHtml(line.text)}${verdict === "not_quite" ? `<span class="firm">You said not quite</span>` : ""}</button>
      <div class="whybox${open ? " open" : ""}" data-for="${escapeHtml(line.lineId)}">
        ${line.why ? `<p>${escapeHtml(line.why)}</p>` : ""}
        ${verdict === "not_quite" ? `<p class="said-off">You said this isn't quite right${line.reaction.words ? `: “${escapeHtml(line.reaction.words)}”` : ""}. I'm not leaning on it, and I'll rewrite it.</p>` : verdict === "thats_me" ? `<p>You said that's you.</p>` : ""}
        <div class="acts"><button type="button" class="mini" data-verdict="thats_me" aria-pressed="${verdict === "thats_me"}">That's me</button><button type="button" class="mini" data-verdict="not_quite" aria-pressed="${verdict === "not_quite"}">Not quite</button><input class="in" type="text" maxlength="1000" aria-label="Say what is off" placeholder="Say what's off, in your own words"></div>
      </div>`;
  }).join(""));
  setText($("you-portrait-note"), lines.length ? "Tap a line to see why I think it, or to tell me it's off." : "Nothing yet. After we've talked a while, I'll write here who I think you are to work with, and why.");

  $("you-calls").hidden = !calls.length;
  setHtml($("you-calls-list"), calls.map((call) => `<div class="tile call" data-call="${escapeHtml(call.callId)}"><b>${escapeHtml(call.made)}</b>${call.why ? `<p class="why">${escapeHtml(call.why)}</p>` : ""}
    <div class="acts"><button type="button" class="mini" data-verdict="right" aria-pressed="${call.reaction?.verdict === "right"}">Right call</button><button type="button" class="mini" data-verdict="other" aria-pressed="${call.reaction?.verdict === "other"}">${escapeHtml(call.other || "Not the right call")}</button></div></div>`).join(""));

  const order = Object.keys(FIRMNESS);
  const ways = memoryClaims.filter((claim) => claim.kind === "agreement" && FIRMNESS[claimStanding(claim).kind]).sort((a, b) => order.indexOf(claimStanding(a).kind) - order.indexOf(claimStanding(b).kind));
  $("you-ways").hidden = !ways.length;
  setHtml($("you-ways-list"), ways.map((claim) => `<div class="row"><div class="row-m"><span>${escapeHtml(claimText(claim))}</span></div><span class="firm">${FIRMNESS[claimStanding(claim).kind]}</span></div>`).join(""));

  const question = portrait?.question;
  $("you-question").hidden = !question;
  if (question) setHtml($("you-question-box"), `<p>${escapeHtml(question.text)}</p>${question.answer
    ? `<p class="q-done">${escapeHtml(question.answer.option ?? `“${question.answer.words ?? ""}”`)}. Thanks. I'll weigh that with what's at stake each time.</p>`
    : `<div class="acts" data-question="${escapeHtml(portrait.versionId)}">${(question.options ?? []).map((option) => `<button type="button" class="mini" data-option="${escapeHtml(option)}">${escapeHtml(option)}</button>`).join("")}<input class="in" type="text" maxlength="1000" aria-label="Answer in your own words" placeholder="Or say it in your own words"></div>`}`);
}

async function reactTo(on, verdict, { words = "", option = "" } = {}) {
  const status = $("you-status");
  status.textContent = "Saving…";
  try {
    const response = await fetch("/api/assistant/understanding/react", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on, verdict, words, option }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    await loadUnderstanding();
    status.textContent = verdict === "not_quite" ? "Thanks. I won't lean on that line, and I'll rewrite it from what you said." : "Thanks. I learn from this case, not a rule.";
  } catch (error) { status.textContent = `Not saved: ${error.message}`; }
}

$("you-portrait").addEventListener("click", (event) => {
  const line = event.target.closest("[data-line]");
  if (line) { openLine = openLine === line.dataset.line ? null : line.dataset.line; renderUnderstanding(); return; }
  const button = event.target.closest("[data-verdict]");
  const box = button?.closest("[data-for]");
  if (box) void reactTo(`line:${box.dataset.for}`, button.dataset.verdict, { words: box.querySelector("input").value.trim() });
});
$("you-portrait").addEventListener("keydown", (event) => {
  const box = event.target.closest("[data-for]");
  if (event.key !== "Enter" || !box || !event.target.value.trim()) return;
  void reactTo(`line:${box.dataset.for}`, "not_quite", { words: event.target.value.trim() });
});
$("you-calls-list").addEventListener("click", (event) => {
  const button = event.target.closest("[data-verdict]");
  if (button) void reactTo(`call:${button.closest("[data-call]").dataset.call}`, button.dataset.verdict);
});
$("you-question-box").addEventListener("click", (event) => {
  const button = event.target.closest("[data-option]");
  if (button) void reactTo(`question:${button.closest("[data-question]").dataset.question}`, "answer", { option: button.dataset.option });
});
$("you-question-box").addEventListener("keydown", (event) => {
  const acts = event.target.closest("[data-question]");
  if (event.key === "Enter" && acts && event.target.value.trim()) void reactTo(`question:${acts.dataset.question}`, "answer", { words: event.target.value.trim() });
});
$("you-tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-ytab]");
  if (!button) return;
  root.classList.remove("ytab-portrait", "ytab-notes");
  root.classList.add(`ytab-${button.dataset.ytab}`);
  for (const tab of $("you-tabs").querySelectorAll("[data-ytab]")) tab.setAttribute("aria-pressed", String(tab === button));
});

async function showUnderstanding() {
  elements.memoryStatus.textContent = "Loading what I've noted…";
  try {
    await loadMemory();
    await loadUnderstanding();
    elements.memoryStatus.textContent = "Changes apply to work started from now on, not work already running.";
  } catch (error) {
    elements.memoryStatus.textContent = error.message;
    $("you-status").textContent = error.message;
  }
}

elements.memoryFilter.addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  memoryFilter = button.dataset.filter;
  renderMemory();
});

elements.memoryForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = elements.memoryValue.value.trim();
  if (!value) return;
  elements.memoryStatus.textContent = "Saving…";
  void memoryCommand({ action: "remember", value, scope: "global" }).then(() => {
    elements.memoryValue.value = "";
    elements.memoryStatus.textContent = "Noted, as something you said.";
  }).catch((error) => { elements.memoryStatus.textContent = error.message; });
});

elements.memoryList.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-memory-action]");
  if (!button) return;
  const item = button.closest("[data-claim-id]");
  const claimId = item?.dataset.claimId;
  const claim = memoryClaims.find((candidate) => candidate.claimId === claimId);
  if (!claim) return;
  const action = button.dataset.memoryAction;
  if (action === "correct") {
    editingClaimId = claimId;
    renderMemory();
    elements.memoryList.querySelector(`[data-claim-id="${CSS.escape(claimId)}"] input`)?.focus();
    return;
  }
  if (action === "explain") {
    void fetch(`/api/assistant/memory/${encodeURIComponent(claimId)}/explain`, { cache: "no-store" })
      .then((response) => response.json().then((body) => ({ response, body })))
      .then(({ response, body }) => {
        if (!response.ok) throw new Error(body.error ?? "Could not explain this memory");
        const sources = body.explanation.sources.map((source) => source.sourceType).join(", ");
        item.querySelector(".memory-note").textContent = `Active in ${body.explanation.scope}; revision ${body.explanation.currentRevision.revision}; source: ${sources || "none"}.`;
      }).catch((error) => { item.querySelector(".memory-note").textContent = error.message; });
    return;
  }
  if (action === "erase" && !window.confirm("Erase this? This is separate from merely stopping its use.")) return;
  button.disabled = true;
  void memoryCommand({ action, claimId }).then(() => {
    elements.memoryStatus.textContent = action === "erase" ? "Erased and left out of anything from now on." : "Stopped using this.";
  }).catch((error) => { elements.memoryStatus.textContent = error.message; button.disabled = false; });
});

elements.memoryList.addEventListener("submit", (event) => {
  const form = event.target.closest("form.edit");
  if (!form) return;
  event.preventDefault();
  const item = form.closest("[data-claim-id]");
  const claim = memoryClaims.find((candidate) => candidate.claimId === item?.dataset.claimId);
  const value = new FormData(form).get("value")?.trim();
  if (!claim || !value) return;
  void memoryCommand({ action: "correct", claimId: claim.claimId, expectedRevision: claim.current.revision, value }).then(() => {
    editingClaimId = null;
    elements.memoryStatus.textContent = "Correction saved as a new revision.";
    renderMemory();
  }).catch((error) => { elements.memoryStatus.textContent = error.message; });
});

applyLook();
restorePending();
try { elements.input.value = localStorage.getItem(DRAFT_KEY) ?? ""; } catch {}
resizeInput();
render();
connect();
elements.input.focus({ preventScroll: true });
window.addEventListener("online", () => { if (connection !== "live") connect(); void retryPending(); });

const PERSONAL_BADGE = { said: ["You said", "b-said"], seen: ["Seen", "b-said"], relied_on: ["Relied on", ""] };
const ATLAS_BADGE = { reported: ["Reported", "b-guess"], tested: ["Tested", ""] };
const LIMIT_EXPLAIN = {
  decide: "I weigh it each time: whether you are waiting, how far off the reset is, and what paying would cost. I say why.",
  wait: "I wait for the subscription to come back. One that needs you to sign in again is not waited on.",
  switch: "I carry on through a route paid per token straight away, within your cap, and tell you once.",
  ask: "Nothing is paid for until you say so with the button below."
};
let modelsView = null;

const SCOPE_LABEL = { always: "For all work", goal: "For one goal", work: "For one piece of work" };
async function filesCall(path = "", { method = "GET", body } = {}) {
  const response = await fetch(`/api/assistant/files${path}`, { method, cache: "no-store", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `HTTP ${response.status}`);
  return response.json();
}
let filesNow = null;
const shortPath = (path) => filesNow && path.startsWith(`${filesNow.home}/`) ? `~/${path.slice(filesNow.home.length + 1)}` : filesNow && path === filesNow.home ? "~ (your home)" : path;
const empty = (text) => `<div class="row"><div class="row-m"><span class="row-s">${escapeHtml(text)}</span></div></div>`;
function renderFiles() {
  const files = filesNow;
  root.classList.toggle("place-cloud", files.place === "cloud");
  root.classList.toggle("files-open", !files.contained);
  $("files-lede").textContent = !files.contained
    ? "Agents run directly on this machine, as you, with no container (EV_OPENCLAW_SANDBOX=host). Nothing below is enforced in this mode: they can read and change anything you can."
    : files.place === "cloud"
    ? `KenWise runs on a cloud machine. Each piece of work has its own computer there, and all of them can change ${shortPath(files.workFolder)}.`
    : "Each piece of work has its own computer. It can read your files, but changes only its own copy unless you let it change a folder here. When it needs a folder it can't change, it works on a copy and I ask you before applying it.";
  $("files-grants").innerHTML = files.grants.map((grant) => `<div class="row"><div class="row-m"><span class="row-t mono">${escapeHtml(grant.shown)}</span><span class="row-s">${escapeHtml(SCOPE_LABEL[grant.scope] ?? grant.scope)}${grant.source?.startsWith("message:") ? ", from what you told me" : ""}</span></div><button class="lnk" type="button" data-revoke="${escapeHtml(grant.id)}">Take back</button></div>`).join("")
    || empty(files.place === "cloud" ? "Only the work folder." : "No folders yet. Agents change only their own copies.");
  $("files-read").innerHTML = files.readRoots.map((path, index) => `<div class="row"><div class="row-m"><span class="row-t mono">${escapeHtml(shortPath(path))}</span><span class="row-s">Read only</span></div>${index ? `<button class="lnk" type="button" data-unread="${escapeHtml(path)}">Remove</button>` : ""}</div>`).join("");
  $("files-status").textContent = files.runtime ?? "";
  $("files-hidden-default").textContent = `Always hidden: keys and credentials (${files.defaultHidden.filter((name) => /ssh|gnupg|aws|azure|gcloud|kube|netrc|credentials/.test(name)).join(", ")}), browser profiles, password managers, other AI tools' sign-ins, shell history, KenWise's own data, and .env files (up to five folders deep). Not hidden: other secrets in ordinary files inside folders agents can read—add their folder below.`;
  $("files-hidden").innerHTML = files.hidden.map((path) => `<div class="row"><div class="row-m"><span class="row-t mono">${escapeHtml(path)}</span></div><button class="lnk" type="button" data-unhide="${escapeHtml(path)}">Remove</button></div>`).join("") || "";
}
async function loadFiles() {
  try { $("files-status").textContent = ""; filesNow = await filesCall(); renderFiles(); }
  catch (error) { $("files-status").textContent = `Could not load your files settings: ${error.message}`; }
}
async function filesAct(run) {
  $("files-status").textContent = "";
  try { filesNow = await run(); renderFiles(); return true; } catch (error) { $("files-status").textContent = error.message; return false; }
}
$("grant-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const folder = $("grant-folder").value.trim();
  const wide = /^~\/?$/.test(folder) || folder === filesNow?.home || folder === `${filesNow?.home}/`;
  if (wide && $("grant-folder").dataset.warned !== folder) {
    $("grant-folder").dataset.warned = folder;
    $("files-status").textContent = "Your whole home: agents could then change almost everything in it, including creating files your shell runs at start. Your secrets stay hidden and KenWise stays read-only. Press Enter again to allow it.";
    return;
  }
  if (folder && await filesAct(() => filesCall("/grants", { method: "POST", body: { folder, scope: "always" } }))) { $("grant-folder").value = ""; delete $("grant-folder").dataset.warned; }
});
$("read-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const folder = $("read-folder").value.trim();
  if (folder && await filesAct(() => filesCall("", { method: "POST", body: { readRoots: [...filesNow.readRoots.slice(1), folder] } }))) $("read-folder").value = "";
});
$("hide-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const path = $("hide-path").value.trim();
  if (path && await filesAct(() => filesCall("", { method: "POST", body: { hidden: [...filesNow.hidden, path] } }))) $("hide-path").value = "";
});
$("sheet-look").addEventListener("click", (event) => {
  const revoke = event.target.closest("[data-revoke]")?.dataset.revoke;
  if (revoke) void filesAct(() => filesCall(`/grants/${revoke}`, { method: "DELETE" }));
  const unread = event.target.closest("[data-unread]")?.dataset.unread;
  if (unread) void filesAct(() => filesCall("", { method: "POST", body: { readRoots: filesNow.readRoots.slice(1).filter((path) => path !== unread) } }));
  const unhide = event.target.closest("[data-unhide]")?.dataset.unhide;
  if (unhide) void filesAct(() => filesCall("", { method: "POST", body: { hidden: filesNow.hidden.filter((path) => path !== unhide) } }));
});

async function setupCall(path, { method = "GET", body } = {}) {
  const response = await fetch(`/api/assistant/setup${path}`, { method, cache: "no-store", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `HTTP ${response.status}`);
  return response.json();
}

function claimLine(claim, personal, { sources = false } = {}) {
  const [label, tone] = (personal ? PERSONAL_BADGE : ATLAS_BADGE)[claim.state] ?? [];
  if (!label) return "";
  const source = sources && !personal && claim.source ? `<span class="src">${escapeHtml(claim.source)}</span>` : "";
  const why = personal && claim.why ? `<span class="why">${escapeHtml(claim.why)}</span>` : "";
  const forget = personal && claim.id ? `<button class="lnk" type="button" data-forget-claim="${escapeHtml(claim.id)}">Forget</button>` : "";
  return `<p>${escapeHtml(claim.text)} <span class="badge ${tone}">${label}</span></p>${why || source || forget ? `<div class="links">${why}${source}${forget}</div>` : ""}`;
}

function renderModels(view) {
  modelsView = view;
  const cards = view.models.map((model) => {
    const own = model.personal.map((claim) => claimLine(claim, true)).filter(Boolean);
    const atlas = model.atlas.filter((claim) => ATLAS_BADGE[claim.state]);
    const shown = atlas.length ? `<div class="preview">${atlas.slice(0, 2).map((claim) => claimLine(claim, false)).join("")}</div>` : "";
    const all = atlas.length ? `<div class="all">${atlas.map((claim) => claimLine(claim, false, { sources: true })).join("")}</div>` : "";
    const more = atlas.length ? `<button class="lnk" type="button" data-more aria-expanded="false">${atlas.length > 2 ? `${atlas.length - 2} more, and sources` : "Sources"}</button>` : "";
    const lines = [...own, shown].join("");
    const via = model.own ? `Your own server, ${model.via.join(", ")}` : model.via.join(", ");
    return `<div class="tile mem"><div class="card-h"><span class="card-t">${escapeHtml(model.name)}</span><span class="row-x">${escapeHtml(via)}</span></div>`
      + `${lines || `<p class="why">Nothing known yet. I learn it from the work it does for you.</p>`}`
      + `${all}<div class="links">${more}<button class="lnk" type="button" data-model-off="${escapeHtml(model.key)}">Don't use this model</button></div></div>`;
  });
  const off = view.off.map((key) => `<div class="tile mem off"><div class="card-h"><span class="card-t">${escapeHtml(key)}</span><span class="row-x">Not used</span></div><div class="links"><button class="lnk" type="button" data-model-on="${escapeHtml(key)}">Use it again</button></div></div>`);
  const thinking = view.thinking ? `<p class="note">I'm thinking with ${escapeHtml(view.thinking.name)} myself, since no account reaches my usual model.</p>` : "";
  $("models-list").innerHTML = thinking + ([...cards, ...off].join("") || `<p class="note">No models are reachable yet. Connect an account to start.</p>`);
  const unknown = $("models-unknown");
  unknown.hidden = !view.unknown.length;
  unknown.textContent = view.unknown.length ? `Also within your subscriptions, with nothing known yet: ${view.unknown.map((model) => model.name).join(", ")}.` : "";
  const ran = view.lastRun?.at ?? view.lastRun;
  $("models-runs").textContent = [ran ? `Last looked at your work ${shortWhen(ran)}.` : "I haven't looked at your work yet.", view.nextRun ? `Next look ${shortWhen(view.nextRun)}.` : ""].filter(Boolean).join(" ");
  $("models-changes").innerHTML = view.changes.map((change) => `<div class="row"><div class="row-m"><span class="row-s">${escapeHtml(shortWhen(change.at))}${change.kind === "atlas" ? ", from the shared research" : change.kind === "note" ? ", from you" : ""}</span><span>${escapeHtml(change.summary)}</span></div>${change.canUndo ? `<button class="btn quiet" type="button" data-undo-change="${escapeHtml(change.id)}">Undo</button>` : change.undone ? `<span class="undone">Undone</span>` : ""}</div>`).join("")
    || `<div class="row"><div class="row-m"><span class="row-s">Nothing has changed in the last month.</span></div></div>`;
  $("model-notes").innerHTML = view.general.map((claim) => `<div class="tile mem">${claimLine(claim, true)}</div>`).join("");
}

function renderLimit(limit) {
  for (const button of $("limit-choice").querySelectorAll("[data-limit]")) button.setAttribute("aria-pressed", String(button.dataset.limit === limit.choice));
  $("limit-explain").textContent = LIMIT_EXPLAIN[limit.choice] ?? "";
  if (document.activeElement !== $("limit-cap")) $("limit-cap").value = limit.monthlyCapUsd ?? "";
  const spent = `$${Number(limit.spentThisMonthUsd ?? 0).toFixed(2)}`;
  $("limit-spent").textContent = `${spent} spent on paid routes this month${limit.monthlyCapUsd ? ` of your $${limit.monthlyCapUsd} cap` : ""}. The cap is never crossed without your say-so.`;
  $("limit-allow").hidden = !limit.outNow?.length || !limit.paidReady || limit.allowedNow;
  $("limit-allow").textContent = `Use paid routes until ${limit.outNow?.join(", ") || "my subscriptions"} ${limit.outNow?.length === 1 ? "is" : "are"} back`;
}

async function loadModels() {
  $("models-status").textContent = modelsView ? "" : "Loading what I've learnt…";
  try {
    renderModels(await setupCall("/guide"));
    $("models-status").textContent = "";
  } catch (error) { $("models-status").textContent = `Could not load this: ${error.message}`; }
}

async function modelsAct(run) {
  $("models-status").textContent = "";
  try { await run(); await loadModels(); } catch (error) { $("models-status").textContent = error.message; }
}

function settingsTab(name) {
  root.classList.remove("stab-models", "stab-accounts", "stab-files", "stab-engine", "stab-look");
  root.classList.add(`stab-${name}`);
  for (const tab of $("settings-tabs").querySelectorAll("[data-stab]")) tab.setAttribute("aria-pressed", String(tab.dataset.stab === name));
  if (name === "models") void loadModels();
  if (name === "accounts") { void loadAccounts(); void loadHarnesses(); }
  if (name === "files") void loadFiles();
  if (name === "engine") void loadEngineTab();
}
$("settings-tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-stab]");
  if (button) settingsTab(button.dataset.stab);
});
$("sheet-look").addEventListener("click", (event) => {
  const more = event.target.closest("[data-more]");
  if (more) {
    const open = more.closest(".mem").classList.toggle("open");
    more.dataset.label ??= more.textContent;
    more.textContent = open ? "Show less" : more.dataset.label;
    more.setAttribute("aria-expanded", String(open));
    return;
  }
  const target = event.target.closest("[data-undo-change], [data-forget-claim], [data-model-off], [data-model-on], [data-limit]");
  if (!target) return;
  target.disabled = true;
  const { undoChange, forgetClaim, modelOff, modelOn, limit } = target.dataset;
  if (undoChange) void modelsAct(() => setupCall("/guide/undo", { method: "POST", body: { change: undoChange } }));
  else if (forgetClaim) void modelsAct(() => setupCall(`/guide/note/${encodeURIComponent(forgetClaim)}`, { method: "DELETE" }));
  else if (modelOff || modelOn) void modelsAct(() => setupCall("/guide/off", { method: "POST", body: { model: modelOff || modelOn, off: Boolean(modelOff) } }));
  else if (limit) void accountsAct(() => setupCall("/limit", { method: "POST", body: { choice: limit } })).finally(() => { target.disabled = false; });
});
$("models-run").addEventListener("click", (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  $("models-status").textContent = "Looking at your recent work…";
  void modelsAct(() => setupCall("/guide/run", { method: "POST", body: {} })).finally(() => { button.disabled = false; });
});
$("model-note-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("model-note").value.trim();
  if (!text) return;
  void modelsAct(async () => { await setupCall("/guide/note", { method: "POST", body: { text } }); $("model-note").value = ""; });
});
$("limit-cap").addEventListener("change", (event) => {
  const value = event.target.value.trim();
  void accountsAct(() => setupCall("/limit", { method: "POST", body: { monthlyCapUsd: value === "" ? null : Number(value) } }));
});
$("limit-allow").addEventListener("click", () => void accountsAct(() => setupCall("/limit/allow", { method: "POST", body: {} })));

try {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (timeZone) void fetch("/api/assistant/setup/time-zone", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ timeZone, hour12: HOUR12 }) }).catch(() => {});
} catch {}

let setup = { providers: [], connections: [] };
let signIn = null;
let removing = null;

const COMMON_KEYS = ["opencode-go", "openrouter", "openai", "anthropic", "google", "deepseek", "mistral", "zai", "opencode"];
const usableNow = (connection) => connection.status === "ready" || (connection.status === "limited" && (!connection.until || Date.parse(connection.until) <= Date.now()));
const DOTS = ["p-a", "p-b", "p-c"];
const dotFor = (provider) => DOTS[[...provider].reduce((sum, character) => sum + character.charCodeAt(0), 0) % DOTS.length];

function accountLine(connection) {
  const name = `${connection.providerName}${connection.label ? ` (${connection.label})` : ""}`;
  const how = connection.endpoint ? `Your own endpoint at ${connection.endpoint.baseUrl}, model ${connection.endpoint.model}${connection.hint ? `, key ending ${connection.hint.replace(/^…/, "")}` : ""}`
    : connection.method === "oauth" ? `Signed in${connection.hint && connection.hint !== "signed in" ? ` as ${connection.hint}` : ""}`
    : connection.method === "env" || connection.source ? `Key ${connection.hint ? `ending ${connection.hint.replace(/^…/, "")}, ` : ""}from ${connection.source ?? "the environment"}`
      : `Key${connection.hint ? ` ending ${connection.hint.replace(/^…/, "")}` : ""}`;
  const several = setup.connections.filter((other) => other.provider === connection.provider).length > 1;
  const inUse = several ? (connection.active ? ". In use" : "") : "";
  let state;
  const covered = setup.connections.some((other) => other.provider === connection.provider && other.id !== connection.id && usableNow(other));
  if (connection.status === "needs-sign-in" && covered) {
    state = `<span class="state"><span class="dot"></span>Not used</span>`;
  } else if (connection.status === "needs-sign-in") {
    state = connection.method === "oauth"
      ? `<button class="btn" type="button" data-resign="${escapeHtml(connection.provider)}">Sign in again</button>`
      : `<button class="btn" type="button" data-rekey="${escapeHtml(connection.provider)}">Paste a new key</button>`;
  } else if (!usableNow(connection)) {
    state = `<span class="state st-you"><span class="dot"></span>Limited until ${escapeHtml(untilLabel(connection.until))}</span>`;
  } else state = `<span class="state st-done"><span class="dot"></span>Ready</span>`;
  const why = connection.status === "needs-sign-in" ? (connection.method === "oauth" ? ". The sign-in ran out" : ". The key is no longer accepted") : "";
  const stored = !connection.source && connection.method !== "env";
  const acts = [
    several && !connection.active && stored ? `<button class="lnk" type="button" data-use="${escapeHtml(connection.id)}">Use this one</button>` : "",
    stored ? `<button class="lnk" type="button" data-remove="${escapeHtml(connection.id)}">${removing === connection.id ? "Remove for good" : "Remove"}</button>` : ""
  ].join("");
  return `<div class="row"><span class="pdot ${dotFor(connection.provider)}"></span><div class="row-m"><span class="row-t">${escapeHtml(name)}</span><span class="row-s">${escapeHtml(how + inUse + why)}</span></div>${acts ? `<span class="acct-acts">${acts}</span>` : ""}${state}</div>`;
}

function renderAccounts() {
  const list = setup.connections;
  $("accounts-list").innerHTML = list.map(accountLine).join("") || `<div class="row"><div class="row-m"><span class="row-s">Nothing connected yet. Add a connection below.</span></div></div>`;
  const signable = setup.providers.filter((provider) => provider.signIn);
  $("signin-providers").innerHTML = signable.map((provider) => `<div class="row"><div class="row-m"><span class="row-t">${escapeHtml(provider.name)}</span></div>${provider.connected ? `<span class="row-s">Connected</span><button class="btn quiet" type="button" data-signin="${escapeHtml(provider.id)}">Add another</button>` : `<button class="btn" type="button" data-signin="${escapeHtml(provider.id)}">Sign in</button>`}</div>`).join("")
    || `<div class="row"><div class="row-m"><span class="row-s">No subscription sign-in is offered yet.</span></div></div>`;
  const select = $("key-provider");
  const chosen = select.value;
  const withKey = setup.providers.filter((provider) => provider.key).sort((a, b) => a.name.localeCompare(b.name));
  const option = (provider) => `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.name)}</option>`;
  const common = COMMON_KEYS.map((id) => withKey.find((provider) => provider.id === id)).filter(Boolean);
  select.innerHTML = `<optgroup label="Common">${common.map(option).join("")}</optgroup><optgroup label="All">${withKey.map(option).join("")}</optgroup>`;
  if (chosen) select.value = chosen;
  renderResting();
}

let heldNow = null;
function takeHeld(value) { heldNow = value && value.reason ? value : null; renderResting(); }

function renderResting() {
  const hasHarnessBrain = Boolean(harnessesState?.brainFallback && harnessesState.harnesses?.some((h) => h.id === harnessesState.brainFallback && h.available && h.enabled));
  root.classList.toggle("view-first", loadedSetup && !setup.connections.length && !hasHarnessBrain);
  root.classList.toggle("model-waiting", Boolean(heldNow));
  if (!heldNow) return;
  const { reason, account, until, paid, capUsd } = heldNow;
  $("restbar-text").textContent = reason === "cap"
    ? `I'm holding your message: answering would go past your monthly cap of $${capUsd}.`
    : reason === "limited"
      ? `I'm holding your message until ${until ? untilLabel(until) : `your ${account} account is back`}.${paid ? ` Your ${paid} account could carry on now, paid per token.` : ""}`
      : reason === "needs-sign-in"
        ? `I'm holding your message until ${account} is signed in again.${paid ? ` Your ${paid} account could carry on now, paid per token.` : ""}`
        : "I'm holding your message until an account is added.";
  const allow = $("restbar-allow");
  allow.hidden = !(paid || reason === "cap");
  allow.textContent = reason === "cap" ? "Go past the cap" : `Use ${paid}`;
}

let loadedSetup = false;
async function loadAccounts() {
  try {
    setup = await setupCall("");
    loadedSetup = true;
    renderAccounts();
    const limit = await setupCall("/limit");
    renderLimit(limit);
    $("accounts-status").textContent = "";
  } catch (error) { $("accounts-status").textContent = `Could not load your accounts: ${error.message}`; }
}

async function accountsAct(run) {
  $("accounts-status").textContent = "";
  try { await run(); } catch (error) { $("accounts-status").textContent = error.message; }
  await loadAccounts();
}

function addMode(mode) {
  root.classList.remove("add-sub", "add-key", "add-own");
  if (["sub", "key", "own"].includes(mode)) root.classList.add(`add-${mode}`);
  for (const option of document.querySelectorAll(".st-accounts [data-add].opt")) option.setAttribute("aria-pressed", String(option.dataset.add === mode));
  if (mode !== "sub" && signIn && ["started", "waiting", "completing"].includes(signIn.state)) void cancelSignIn();
  if (mode === "sub" && !signIn) signInView("idle");
  if (mode === "key") requestAnimationFrame(() => $("key-value").focus());
  if (mode === "own") requestAnimationFrame(() => $("own-name").focus());
}

function signInView(view) {
  root.classList.remove("signin-idle", "signin-wait", "signin-done");
  root.classList.add(`signin-${view}`);
}

async function startSignIn(provider) {
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  signIn = { state: "started", tab, sent: false };
  signInView("wait");
  $("signin-title").textContent = "Starting the sign-in…";
  $("signin-detail").textContent = "";
  $("signin-link").hidden = true;
  $("signin-code-form").hidden = true;
  try {
    const attempt = await setupCall("/signin", { method: "POST", body: { provider } });
    signIn = { ...attempt, tab, sent: false };
    void followSignIn();
  } catch (error) { tab?.close(); signIn = null; signInDone(false, error.message); }
}

async function followSignIn() {
  while (signIn?.id) {
    let attempt;
    try { attempt = await setupCall(`/signin/${encodeURIComponent(signIn.id)}`); } catch (error) { signInDone(false, error.message); return; }
    if (!signIn || signIn.id !== attempt.id) return;
    signIn = { ...attempt, tab: signIn.tab, sent: signIn.sent };
    if (attempt.state === "saved") { signInDone(true); return; }
    if (["failed", "expired", "cancelled"].includes(attempt.state)) {
      signInDone(false, attempt.state === "expired" ? "The sign-in took too long and was stopped. Try again when you're ready." : attempt.state === "cancelled" ? null : attempt.error);
      return;
    }
    if (attempt.url) {
      if (signIn.tab && !signIn.sent && !signIn.tab.closed) { try { signIn.tab.location.href = attempt.url; } catch {} }
      signIn.sent = true;
      $("signin-link").href = attempt.url;
      $("signin-link").hidden = false;
    }
    $("signin-title").textContent = attempt.deviceCode ? `Enter ${attempt.deviceCode} on the page that just opened` : attempt.url ? "Approve KenWise in the browser tab that just opened" : "Starting the sign-in…";
    $("signin-detail").textContent = attempt.state === "completing" ? "Finishing…" : attempt.instructions ?? "This finishes by itself once you approve.";
    $("signin-code-form").hidden = !attempt.paste;
    if (attempt.paste) {
      $("signin-question").textContent = attempt.question ?? "If I run on another machine, paste the code or the address the page ends on";
      $("signin-code").type = "text";
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}

function signInDone(ok, error = null) {
  signIn = null;
  if (!ok && !error) { signInView("idle"); return; }
  signInView("done");
  $("signin-result").textContent = ok ? "Connected" : "Not connected";
  $("signin-result").parentElement.classList.toggle("ok", ok);
  $("signin-result-detail").textContent = ok ? "I'll start using its models where they suit the work. I renew the sign-in myself." : error;
  void loadAccounts();
}

async function cancelSignIn() {
  const attempt = signIn;
  signIn = null;
  attempt?.tab?.close?.();
  if (attempt?.id) await setupCall(`/signin/${encodeURIComponent(attempt.id)}`, { method: "DELETE" }).catch(() => {});
  signInView("idle");
}

$("sheet-look").addEventListener("click", (event) => {
  const target = event.target.closest("[data-add], [data-signin], [data-resign], [data-rekey], [data-use], [data-remove]");
  if (!target) return;
  const { add, signin, resign, rekey, use, remove } = target.dataset;
  if (add) { if (add === "none") signInView("idle"); addMode(add); return; }
  if (signin || resign) { addMode("sub"); void startSignIn(signin || resign); return; }
  if (rekey) { addMode("key"); $("key-provider").value = rekey; return; }
  if (use) { void accountsAct(() => setupCall(`/connections/${encodeURIComponent(use)}`, { method: "POST", body: { active: true } })); return; }
  if (remove) {
    if (removing !== remove) { removing = remove; renderAccounts(); setTimeout(() => { if (removing === remove) { removing = null; renderAccounts(); } }, 4_000); return; }
    removing = null;
    void accountsAct(() => setupCall(`/connections/${encodeURIComponent(remove)}`, { method: "DELETE" }));
  }
});
$("signin-cancel").addEventListener("click", () => void cancelSignIn());
const API_NOTES = {
  "openai-responses": "OpenAI's newer shape. Some servers speak it alongside Chat Completions.",
  "openai-completions": "The most widely supported shape. Most open models and local servers use it.",
  "anthropic-messages": "Anthropic's shape, for servers that copy Claude's API."
};
let ownApi = "openai-completions";
$("own-api").addEventListener("click", (event) => {
  const button = event.target.closest("[data-api]");
  if (!button) return;
  ownApi = button.dataset.api;
  for (const option of $("own-api").querySelectorAll("[data-api]")) option.setAttribute("aria-pressed", String(option === button));
  $("own-api-note").textContent = API_NOTES[ownApi];
});
$("own-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("own-save").disabled = true;
  $("own-note").textContent = "Trying it…";
  try {
    const { connection } = await setupCall("/endpoints", { method: "POST", body: { name: $("own-name").value, baseUrl: $("own-url").value, api: ownApi, model: $("own-model").value, key: $("own-key").value } });
    for (const id of ["own-name", "own-url", "own-model", "own-key"]) $(id).value = "";
    $("own-note").textContent = "";
    addMode("none");
    $("accounts-status").textContent = `${connection.providerName ?? "Your endpoint"} is connected.`;
    await loadAccounts();
  } catch (error) { $("own-note").textContent = error.message; }
  finally { $("own-save").disabled = false; }
});
$("signin-code-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const code = $("signin-code").value.trim();
  if (!code || !signIn?.id) return;
  $("signin-code").value = "";
  void setupCall(`/signin/${encodeURIComponent(signIn.id)}/code`, { method: "POST", body: { code } }).catch((error) => { $("signin-detail").textContent = error.message; });
});
$("key-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const key = $("key-value").value.trim();
  if (!key) { $("key-note").textContent = "Paste the key first."; return; }
  $("key-save").disabled = true;
  $("key-note").textContent = "Trying the key…";
  try {
    const { connection } = await setupCall("/connections", { method: "POST", body: { provider: $("key-provider").value, key, label: $("key-label").value.trim() || null } });
    $("key-value").value = "";
    $("key-label").value = "";
    $("key-note").textContent = "";
    addMode("none");
    $("accounts-status").textContent = `${connection.providerName ?? "The account"} is connected${connection.status === "limited" ? ", though it is at its limit right now" : ""}.`;
    await loadAccounts();
  } catch (error) { $("key-note").textContent = error.message; }
  finally { $("key-save").disabled = false; }
});
for (const button of document.querySelectorAll("[data-first]")) button.addEventListener("click", (event) => {
  openSheet("sheet-settings", event.currentTarget);
  settingsTab("accounts");
  if (button.dataset.first === "cli") {
    addMode("none");
    void loadHarnesses();
    requestAnimationFrame(() => $("harnesses-section")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  } else {
    addMode(button.dataset.first);
  }
});
$("first-remote")?.addEventListener("click", () => {
  void window.kenwiseDesktop?.openConnectScreen?.({ mode: "remote" });
});

let harnessesState = { harnesses: [], preferredWorker: "auto", brainFallback: null };

async function harnessCall(path = "", { method = "GET", body } = {}) {
  const response = await fetch(`/api/v1/harnesses${path}`, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `HTTP ${response.status}`);
  return response.json();
}

function renderHarnesses() {
  const list = harnessesState.harnesses ?? [];
  const box = $("harnesses-list");
  if (!box) return;
  box.innerHTML = list.map((h) => {
    const sub = h.available
      ? `${h.version ?? "Installed"}${h.authHint ? ` · ${h.authHint}` : ""}`
      : `Not found on PATH (${h.binary})`;
    const toggle = h.available
      ? `<button class="btn ${h.enabled ? "primary" : "quiet"}" type="button" data-harness-toggle="${escapeHtml(h.id)}" data-next="${h.enabled ? "0" : "1"}">${h.enabled ? "Enabled" : "Enable"}</button>`
      : `<span class="row-s">Unavailable</span>`;
    return `<div class="row"><div class="row-m"><span class="row-t">${escapeHtml(h.name)}</span><span class="row-s">${escapeHtml(sub)}</span></div>${toggle}</div>`;
  }).join("") || `<div class="row"><div class="row-m"><span class="row-s">No CLI harnesses detected.</span></div></div>`;

  const pref = $("harness-preferred");
  if (pref) {
    const options = [
      { value: "auto", label: "Auto (OpenClaw default, CLI fallback)" },
      { value: "openclaw", label: "OpenClaw container" },
      ...list.filter((h) => h.available && h.enabled).map((h) => ({ value: h.id, label: `${h.name} (CLI subscription)` })),
    ];
    pref.innerHTML = options.map((opt) => `<option value="${escapeHtml(opt.value)}">${escapeHtml(opt.label)}</option>`).join("");
    pref.value = options.some((o) => o.value === harnessesState.preferredWorker) ? harnessesState.preferredWorker : "auto";
  }
  const brain = $("harness-brain");
  if (brain) brain.value = harnessesState.brainFallback ?? "";
  renderResting();
}

async function loadHarnesses() {
  try {
    harnessesState = await harnessCall();
    renderHarnesses();
  } catch (error) {
    $("accounts-status").textContent = `Could not check local CLIs: ${error.message}`;
  }
}

$("harnesses-rescan")?.addEventListener("click", async () => {
  $("accounts-status").textContent = "Scanning installed CLIs…";
  try {
    harnessesState = await harnessCall("/rescan", { method: "POST", body: {} });
    $("accounts-status").textContent = "";
    renderHarnesses();
  } catch (error) { $("accounts-status").textContent = error.message; }
});
$("harnesses-list")?.addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-harness-toggle]");
  if (!btn) return;
  btn.disabled = true;
  try {
    harnessesState = await harnessCall("", { method: "POST", body: { enabled: { [btn.dataset.harnessToggle]: btn.dataset.next === "1" } } });
    renderHarnesses();
  } catch (error) { $("accounts-status").textContent = error.message; }
  finally { btn.disabled = false; }
});
$("harness-preferred")?.addEventListener("change", async (event) => {
  try {
    harnessesState = await harnessCall("", { method: "POST", body: { preferredWorker: event.target.value } });
    renderHarnesses();
  } catch (error) { $("accounts-status").textContent = error.message; }
});
$("harness-brain")?.addEventListener("change", async (event) => {
  try {
    const val = event.target.value || null;
    harnessesState = await harnessCall("", { method: "POST", body: { brainFallback: val } });
    renderHarnesses();
  } catch (error) { $("accounts-status").textContent = error.message; }
});

async function loadEngineTab() {
  const statusEl = $("engine-tab-status");
  const box = $("engine-connection-box");
  const acts = $("engine-desktop-acts");
  if (!box) return;
  statusEl.textContent = "";
  try {
    const [desktopStatus, clientsRes] = await Promise.all([
      window.kenwiseDesktop?.engineStatus?.().catch(() => null),
      fetch("/api/v1/clients", { cache: "no-store" }).then((r) => r.ok ? r.json() : { clients: [] }),
    ]);

    const rows = [];
    if (desktopStatus) {
      rows.push(`<div class="row"><div class="row-m"><span class="row-t">${desktopStatus.mode === "remote" ? "Remote Engine" : "Local Engine"}</span><span class="row-s mono">${escapeHtml(desktopStatus.url || location.origin)}</span></div><span class="state node-online"><span class="dot"></span>Connected</span></div>`);
      if (desktopStatus.mode === "remote") {
        rows.push(`<div class="row"><div class="row-m"><span class="row-t">Paired Local PC Node</span><span class="row-s">${desktopStatus.nodeActive ? `Active (${escapeHtml(desktopStatus.nodeId || "sandbox")})` : "Disabled"}</span></div><span class="state ${desktopStatus.nodeActive ? "node-online" : "node-offline"}"><span class="dot"></span>${desktopStatus.nodeActive ? "Online" : "Off"}</span></div>`);
      } else if (desktopStatus.dataDir) {
        rows.push(`<div class="row"><div class="row-m"><span class="row-t">Local Data Directory</span><span class="row-s mono">${escapeHtml(desktopStatus.dataDir)}</span></div></div>`);
      }
      acts.hidden = false;
      const bgBtn = $("engine-bg-btn");
      if (bgBtn) {
        bgBtn.hidden = desktopStatus.mode !== "local" || !desktopStatus.backgroundService?.supported;
        bgBtn.textContent = desktopStatus.backgroundService?.enabled ? "Disable background service" : "Keep running in background";
        bgBtn.dataset.enabled = desktopStatus.backgroundService?.enabled ? "1" : "0";
      }
      const nodeBtn = $("engine-node-btn");
      if (nodeBtn) {
        nodeBtn.hidden = desktopStatus.mode !== "remote";
        nodeBtn.textContent = desktopStatus.nodeActive ? "Disable Local PC Node" : "Enable Local PC Node";
        nodeBtn.dataset.enabled = desktopStatus.nodeActive ? "1" : "0";
      }
    } else {
      rows.push(`<div class="row"><div class="row-m"><span class="row-t">KenWise Engine</span><span class="row-s mono">${escapeHtml(location.origin)}</span></div><span class="state node-online"><span class="dot"></span>Connected</span></div>`);
      acts.hidden = true;
    }
    box.innerHTML = rows.join("");

    const clients = clientsRes.clients ?? [];
    $("clients-list").innerHTML = clients.length
      ? clients.map((c) => `<div class="row"><div class="row-m"><span class="row-t">${escapeHtml(c.name)}</span><span class="row-s">${escapeHtml(c.platform || "client")} · ${escapeHtml(c.clientId)}${c.lastSeenAt ? ` · seen ${escapeHtml(shortWhen(c.lastSeenAt))}` : ""}</span></div><button class="lnk" type="button" data-revoke-client="${escapeHtml(c.clientId)}">Revoke</button></div>`).join("")
      : `<div class="row"><div class="row-m"><span class="row-s">No remote desktop or mobile devices paired yet.</span></div></div>`;
  } catch (error) {
    statusEl.textContent = `Could not load engine details: ${error.message}`;
  }
}

$("engine-switch-btn")?.addEventListener("click", () => void window.kenwiseDesktop?.openConnectScreen?.());
$("engine-bg-btn")?.addEventListener("click", async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    await window.kenwiseDesktop?.toggleBackgroundService?.(btn.dataset.enabled !== "1");
    await loadEngineTab();
  } catch (error) { $("engine-tab-status").textContent = error.message; }
  finally { btn.disabled = false; }
});
$("engine-node-btn")?.addEventListener("click", async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    await window.kenwiseDesktop?.toggleLocalNode?.({ enabled: btn.dataset.enabled !== "1" });
    await loadEngineTab();
  } catch (error) { $("engine-tab-status").textContent = error.message; }
  finally { btn.disabled = false; }
});
$("pair-client-btn")?.addEventListener("click", async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    const res = await fetch("/api/v1/clients/pair-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serverUrl: location.origin }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    const out = $("pair-client-out");
    out.hidden = false;
    out.innerHTML = `
      <span class="pair-code">${escapeHtml(data.code)}</span>
      <span class="row-s">Expires ${escapeHtml(shortWhen(data.expiresAt))} · single-use</span>
      ${data.connectUri ? `<code class="pair-uri">${escapeHtml(data.connectUri)}</code>` : ""}
      <div class="acts">
        <button class="btn" type="button" data-copy="${escapeHtml(data.code)}">Copy code</button>
        ${data.connectUri ? `<button class="btn quiet" type="button" data-copy="${escapeHtml(data.connectUri)}">Copy link</button>` : ""}
      </div>`;
  } catch (error) { $("engine-tab-status").textContent = error.message; }
  finally { btn.disabled = false; }
});
$("pair-client-out")?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-copy]");
  if (!btn) return;
  void navigator.clipboard?.writeText(btn.dataset.copy).then(() => {
    const prev = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = prev; }, 1500);
  }).catch(() => {});
});
$("clients-list")?.addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-revoke-client]");
  if (!btn) return;
  btn.disabled = true;
  try {
    const res = await fetch(`/api/v1/clients/${encodeURIComponent(btn.dataset.revokeClient)}`, { method: "DELETE" });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    await loadEngineTab();
  } catch (error) { $("engine-tab-status").textContent = error.message; btn.disabled = false; }
});
void loadHarnesses();
$("restbar-allow").addEventListener("click", (event) => {
  event.currentTarget.disabled = true;
  void setupCall("/limit/allow", { method: "POST", body: {} }).catch((error) => showStatus(error.message)).finally(() => { $("restbar-allow").disabled = false; });
});
$("restbar-open").addEventListener("click", (event) => { openSheet("sheet-settings", event.currentTarget); settingsTab("accounts"); });
void loadAccounts();

let pendingApprovals = [];
let pairedNodes = [];
const notifiedApprovals = new Set();

function renderDiff(diff) {
  return String(diff ?? "").split("\n").map((line) => {
    const cls = line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") ? "diff-hdr"
      : line.startsWith("+") ? "diff-add"
      : line.startsWith("-") ? "diff-del"
      : "";
    return cls ? `<span class="${cls}">${escapeHtml(line)}</span>` : `${escapeHtml(line)}\n`;
  }).join("");
}

function takeApprovals(list = [], { notify = false } = {}) {
  pendingApprovals = list.filter((item) => item?.status === "pending");
  for (const item of pendingApprovals) {
    if (!notifiedApprovals.has(item.approvalId)) {
      notifiedApprovals.add(item.approvalId);
      if (notify && window.kenwiseDesktop?.notifyApproval) {
        void window.kenwiseDesktop.notifyApproval({ approvalId: item.approvalId, title: item.title, summary: item.summary }).catch(() => {});
      }
    }
  }
  renderControl();
}

let registeredAgents = [];

function takeNodes(list = []) {
  pairedNodes = Array.isArray(list) ? list : [];
  renderControl();
}

function takeAgents(list = []) {
  registeredAgents = Array.isArray(list) ? list : [];
  renderControl();
}

function renderControl() {
  const countPending = pendingApprovals.length;
  elements.controlNeed.hidden = countPending === 0;
  elements.openControl.setAttribute("aria-label", countPending ? `Approvals and paired nodes. ${countPending} pending approval${countPending === 1 ? "" : "s"}` : "Approvals and paired nodes");
  if (!root.classList.contains("sheet-control")) return;

  elements.approvalsList.innerHTML = countPending
    ? pendingApprovals.map((card) => `
      <article class="tile approval-card" data-approval-id="${escapeHtml(card.approvalId)}">
        <div class="card-h">
          <span class="card-t">${escapeHtml(card.title)}</span>
          <span class="badge">${escapeHtml(card.kind === "file_patch" || card.kind === "node_file_patch" ? "Diff & Apply" : "Tier 1")}</span>
        </div>
        <p class="card-b">${escapeHtml(card.summary)}</p>
        ${card.targetPath ? `<p class="note"><code>${escapeHtml(card.targetPath)}</code></p>` : ""}
        ${card.previewDiff ? `<pre class="diff">${renderDiff(card.previewDiff)}</pre>` : ""}
        <div class="acts">
          <button type="button" class="btn primary" data-approve="${escapeHtml(card.approvalId)}">Approve</button>
          <button type="button" class="btn quiet" data-dismiss="${escapeHtml(card.approvalId)}">Dismiss</button>
        </div>
      </article>`).join("")
    : `<p class="note">No pending approvals.</p>`;

  elements.nodesList.innerHTML = pairedNodes.length
    ? pairedNodes.map((node) => {
      const caps = Array.isArray(node.capabilities) ? node.capabilities : [];
      const pills = caps.length ? `<div class="cap-pills">${caps.map((cap) => `<span class="cap-pill">${escapeHtml(cap)}</span>`).join("")}</div>` : "";
      return `
      <div class="row">
        <div class="row-m">
          <span class="row-t">${escapeHtml(node.name)}</span>
          <span class="row-s">${escapeHtml(node.mode === "dedicated" ? "Dedicated host" : "Personal sandbox")}${node.lastSeenAt ? ` · seen ${escapeHtml(shortWhen(node.lastSeenAt))}` : ""}</span>
          ${pills}
        </div>
        <span class="state ${node.online ? "node-online" : "node-offline"}"><span class="dot"></span>${node.online ? "Online" : "Offline"}</span>
      </div>`;
    }).join("")
    : `<div class="row"><div class="row-m"><span class="row-s">No paired execution nodes yet.</span></div></div>`;

  if (elements.agentsList) {
    elements.agentsList.innerHTML = registeredAgents.length
      ? registeredAgents.map((agent) => `
        <div class="row">
          <div class="row-m">
            <span class="row-t">${escapeHtml(agent.name)}</span>
            <span class="row-s">${escapeHtml(agent.agentId)} · v${escapeHtml(String(agent.version))}${agent.pendingEvolution ? " · evolution queued" : ""}</span>
          </div>
          <span class="state ${agent.status === "running" ? "node-online" : "node-offline"}"><span class="dot"></span>${escapeHtml(agent.status)}</span>
        </div>`).join("")
      : `<div class="row"><div class="row-m"><span class="row-s">No persistent specialists yet.</span></div></div>`;
  }
}

async function loadControl() {
  try {
    const [approvalsRes, nodesRes, agentsRes] = await Promise.all([
      fetch("/api/v1/approvals?status=pending", { cache: "no-store" }).then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))),
      fetch("/api/v1/nodes", { cache: "no-store" }).then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))),
      fetch("/api/v1/agents", { cache: "no-store" }).then((r) => r.ok ? r.json() : { agents: [] }),
    ]);
    elements.controlStatus.textContent = "";
    takeApprovals(approvalsRes.approvals ?? [], { notify: false });
    takeNodes(nodesRes.nodes ?? []);
    takeAgents(agentsRes.agents ?? []);
  } catch (error) {
    elements.controlStatus.textContent = `Could not load control state: ${error.message}`;
  }
}

elements.approvalsList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-approve], [data-dismiss]");
  if (!button) return;
  const approvalId = button.dataset.approve || button.dataset.dismiss;
  const decision = button.dataset.approve ? "approve" : "dismiss";
  button.disabled = true;
  elements.controlStatus.textContent = "";
  try {
    const response = await fetch(`/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    await loadControl();
  } catch (error) {
    elements.controlStatus.textContent = error.message;
    button.disabled = false;
  }
});

if (window.kenwiseDesktop) {
  const firstRemote = $("first-remote");
  if (firstRemote) firstRemote.hidden = false;
  void window.kenwiseDesktop.engineStatus?.().then((status) => {
    if (!status) return;
    elements.engineStatusBadge.textContent = status.mode === "remote" ? "Remote Engine" : "Local Engine";
    elements.engineStatusBadge.title = status.url ?? "";
    elements.engineStatusBadge.hidden = false;
  }).catch(() => {});
  window.kenwiseDesktop.onFocusApproval?.((approvalId) => {
    openSheet("sheet-control", elements.openControl);
    if (approvalId) {
      requestAnimationFrame(() => {
        const card = elements.approvalsList.querySelector(`[data-approval-id="${CSS.escape(approvalId)}"]`);
        card?.scrollIntoView({ block: "center", behavior: "smooth" });
        card?.classList.add("flash");
      });
    }
  });
}
