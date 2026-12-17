import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ApprovalManager } from "../lib/approvals.mjs";
import { DeepArchive } from "../lib/deep-archive.mjs";
import { EmbeddingClient, FULL_DIM, MAX_MEDIA_BYTES } from "../lib/embeddings.mjs";
import { openStore } from "../lib/store.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function unitVec(slot = 0) {
  const vec = new Array(FULL_DIM).fill(0);
  vec[slot] = 1;
  return vec;
}

test("EmbeddingClient.embedMedia encodes real multimodal payloads for provider/Google/Ollama, rejects OpenAI, and enforces size/file checks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kw-media-emb-"));
  const pngPath = join(dir, "sample.png");
  const mp4Path = join(dir, "clip.mp4");
  const bigPath = join(dir, "too-big.png");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  writeFileSync(pngPath, pngBytes);
  writeFileSync(mp4Path, mp4Bytes);
  writeFileSync(bigPath, Buffer.alloc(2048, 0x41));

  try {
    // 1) Custom provider receives { mediaPath, mimeType, bytes, base64 } read from disk
    let providerInput = null;
    const providerClient = new EmbeddingClient({
      autoProbe: false,
      provider: async ({ inputs, mode }) => {
        assert.equal(mode, "media");
        providerInput = inputs[0];
        return [unitVec(3)];
      },
    });
    const provRes = await providerClient.embedMedia({ mediaPath: pngPath });
    assert.equal(provRes.emb768.length, 768);
    assert.equal(provRes.emb256.length, 256);
    assert.equal(providerInput.mimeType, "image/png");
    assert.equal(providerInput.base64, pngBytes.toString("base64"));
    assert.ok(Buffer.isBuffer(providerInput.bytes));

    // 2) Google Gemini multimodal payload format (explicit remote opt-in)
    let googleBody = null;
    const googleClient = new EmbeddingClient({
      url: null,
      allowRemote: true,
      env: { GEMINI_API_KEY: "test-gemini-key" },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/api/tags")) throw new Error("no local ollama");
        googleBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ embedding: { values: unitVec(7) } }), { status: 200 });
      },
    });
    await googleClient.embedMedia({ mediaPath: mp4Path });
    assert.deepEqual(googleBody.content.parts, [{
      inlineData: { mimeType: "video/mp4", data: mp4Bytes.toString("base64") },
    }]);
    assert.equal(googleBody.outputDimensionality, FULL_DIM);

    // 3) Ollama multimodal payloads: image/* uses images:[base64], video/* uses input:[{mime_type, data}]
    const ollamaBodies = [];
    const ollamaClient = new EmbeddingClient({
      url: "http://127.0.0.1:11434/api/embed",
      model: "embeddinggemma",
      fetchImpl: async (_url, init) => {
        ollamaBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ embeddings: [unitVec(2)] }), { status: 200 });
      },
    });
    await ollamaClient.embedMedia({ mediaPath: pngPath });
    await ollamaClient.embedMedia({ mediaPath: mp4Path });
    assert.deepEqual(ollamaBodies[0], {
      model: "embeddinggemma",
      input: "",
      images: [pngBytes.toString("base64")],
    });
    assert.deepEqual(ollamaBodies[1], {
      model: "embeddinggemma",
      input: [{ mime_type: "video/mp4", data: mp4Bytes.toString("base64") }],
    });

    // 4) Ollama HTTP 400 -> EMBEDDING_MEDIA_UNSUPPORTED, and DeepArchive falls back cleanly to FTS-only
    const ollamaUnsupported = new EmbeddingClient({
      url: "http://127.0.0.1:11434/api/embed",
      fetchImpl: async () => new Response("model does not support multimodal inputs", { status: 400 }),
    });
    await assert.rejects(
      () => ollamaUnsupported.embedMedia({ mediaPath: pngPath }),
      { code: "EMBEDDING_MEDIA_UNSUPPORTED" }
    );
    const archive = await DeepArchive.open({ embeddings: ollamaUnsupported });
    try {
      const indexed = await archive.indexArchiveItem({
        kind: "image",
        title: "Architecture diagram screenshot",
        preview: "Whiteboard sketch showing engine relay architecture.",
        mediaPath: pngPath,
        mimeType: "image/png",
      });
      assert.equal(indexed.mediaPath, pngPath);
      const hits = await archive.searchSemantic({ probes: ["relay architecture"], limit: 5 });
      assert.equal(hits.length, 1);
      assert.equal(hits[0].id, indexed.id);
    } finally {
      await archive.close();
    }

    // 5) OpenAI rejects immediately with EMBEDDING_MEDIA_UNSUPPORTED and ZERO network requests
    let openAiCalls = 0;
    const openAiClient = new EmbeddingClient({
      url: "https://api.openai.com/v1/embeddings",
      apiKey: "sk-test",
      fetchImpl: async () => {
        openAiCalls += 1;
        throw new Error("should never be called");
      },
    });
    await assert.rejects(
      () => openAiClient.embedMedia({ mediaPath: pngPath }),
      { code: "EMBEDDING_MEDIA_UNSUPPORTED" }
    );
    assert.equal(openAiCalls, 0);

    // 6) Safety limits: size cap & missing file rejection
    assert.equal(MAX_MEDIA_BYTES, 15 * 1024 * 1024);
    await assert.rejects(
      () => providerClient.embedMedia({ mediaPath: bigPath, maxBytes: 1024 }),
      { code: "MEDIA_TOO_LARGE" }
    );
    await assert.rejects(
      () => providerClient.embedMedia({ bytes: Buffer.alloc(2048), mimeType: "image/png", maxBytes: 1024 }),
      { code: "MEDIA_TOO_LARGE" }
    );
    await assert.rejects(
      () => providerClient.embedMedia({ mediaPath: join(dir, "missing.png") }),
      { code: "MEDIA_UNREADABLE" }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/run-qa-memory.mjs --plumbing verifies deterministic archive plumbing without faking semantic eval", () => {
  const output = execFileSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", "run-qa-memory.mjs"), "--plumbing"],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  assert.match(output, /PLUMBING CHECK ONLY/);
  assert.match(output, /Plumbing invariants: \d+\/\d+ \(OK\)/);
});

test("Tier 2 Scoped Standing Mandates enforce scope isolation, rate caps, spend caps, expiry, audit logging, and instant revoke", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kw-mandates-"));
  const docsDir = join(dir, "docs");
  const docsSecretDir = join(dir, "docs-secret");
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(docsSecretDir, { recursive: true });

  const store = openStore();
  let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
  let execCount = 0;

  try {
    const approvals = new ApprovalManager({
      store,
      allowedRoots: [dir],
      clock: () => nowMs,
      onExecute: async (card, payload) => {
        execCount += 1;
        return { ok: true, seq: execCount, action: payload.action ?? card.kind };
      },
    });

    // --- 1) File patch mandate with strict path-prefix isolation ---
    const docsMandate = approvals.createMandate({
      title: "Auto-update docs folder",
      description: "Allow docs-agent to update markdown files under docs/",
      kind: "file_patch",
      agentId: "docs-agent",
      scopePrefix: docsDir,
      maxRunsPerWindow: 2,
      windowMs: 60_000,
    });
    assert.equal(docsMandate.status, "active");

    // Matching path under docs/ auto-executes immediately as Tier 2
    const docTarget = join(docsDir, "changelog.md");
    const m1 = await approvals.proposeAndMaybeExecute({
      kind: "file_patch",
      agentId: "docs-agent",
      title: "Update changelog",
      summary: "Append v1.2 entry",
      targetPath: docTarget,
      payload: { content: "# Changelog\n- v1.2\n" },
    });
    assert.equal(m1.autoApproved, true);
    assert.equal(m1.executed, true);
    assert.equal(m1.mandateId, docsMandate.mandateId);
    assert.equal(m1.approval.tier, "tier2_standing");
    assert.equal(m1.approval.status, "approved");
    assert.equal(m1.approval.executedCount, 1);
    assert.equal(readFileSync(docTarget, "utf8"), "# Changelog\n- v1.2\n");

    // Sibling prefix escape (/docs-secret) MUST NOT match /docs mandate -> falls back to Tier 1 pending!
    const secretTarget = join(docsSecretDir, "keys.md");
    const sibling = await approvals.proposeAndMaybeExecute({
      kind: "file_patch",
      agentId: "docs-agent",
      title: "Touch sibling dir",
      summary: "Should require explicit Tier 1 confirmation",
      targetPath: secretTarget,
      payload: { content: "should not write\n" },
    });
    assert.equal(sibling.autoApproved, false);
    assert.equal(sibling.executed, false);
    assert.equal(sibling.approval.tier, "tier1_confirm");
    assert.equal(sibling.approval.status, "pending");

    // Wrong agentId MUST NOT match docs-agent mandate -> falls back to Tier 1 pending!
    const wrongAgent = await approvals.proposeAndMaybeExecute({
      kind: "file_patch",
      agentId: "other-agent",
      title: "Unauthorized agent patch",
      summary: "Wrong agent",
      targetPath: docTarget,
      payload: { content: "blocked\n" },
    });
    assert.equal(wrongAgent.autoApproved, false);
    assert.equal(wrongAgent.executed, false);
    assert.equal(wrongAgent.approval.status, "pending");

    // --- 2) Rate cap enforcement: 2nd run succeeds, 3rd run (N+1) falls back to Tier 1 pending ---
    const m2 = await approvals.proposeAndMaybeExecute({
      kind: "file_patch",
      agentId: "docs-agent",
      title: "Second docs update",
      summary: "Append v1.3 entry",
      targetPath: docTarget,
      payload: { content: "# Changelog\n- v1.3\n" },
    });
    assert.equal(m2.autoApproved, true);
    assert.equal(m2.executed, true);

    const m3RateCapped = await approvals.proposeAndMaybeExecute({
      kind: "file_patch",
      agentId: "docs-agent",
      title: "Third docs update (exceeds 2/min cap)",
      summary: "Should fall back to Tier 1",
      targetPath: docTarget,
      payload: { content: "# Changelog\n- v1.4\n" },
    });
    assert.equal(m3RateCapped.autoApproved, false);
    assert.equal(m3RateCapped.executed, false);
    assert.equal(m3RateCapped.approval.tier, "tier1_confirm");
    assert.equal(m3RateCapped.approval.status, "pending");
    assert.equal(readFileSync(docTarget, "utf8"), "# Changelog\n- v1.3\n");

    // Audit log recorded the 2 executed runs
    const docsAudit = approvals.listMandateAudit(docsMandate.mandateId);
    assert.equal(docsAudit.length, 2);
    assert.ok(docsAudit.every((entry) => entry.outcome === "executed"));

    // --- 3) Spend cap & expiry enforcement ---
    const spendMandate = approvals.createMandate({
      title: "Small API spend mandate",
      kind: "external_action",
      scopePrefix: "billing:topup",
      maxRunsPerWindow: 10,
      windowMs: 3_600_000,
      maxSpendUsd: 10.0,
      expiresAt: new Date(nowMs + 120_000).toISOString(),
    });

    const s1 = await approvals.proposeAndMaybeExecute({
      kind: "external_action",
      scope: "billing:topup:compute",
      spendUsd: 6.5,
      title: "Top up $6.50",
      summary: "Compute credits",
      payload: { action: "topup" },
    });
    assert.equal(s1.autoApproved, true);
    assert.equal(s1.executed, true);
    assert.equal(approvals.getMandate(spendMandate.mandateId).spentUsd, 6.5);

    // $4.00 more would total $10.50 > $10.00 -> MUST fall back to Tier 1 pending without spending!
    const s2OverCap = await approvals.proposeAndMaybeExecute({
      kind: "external_action",
      scope: "billing:topup:compute",
      spendUsd: 4.0,
      title: "Top up $4.00 (over cap)",
      summary: "Exceeds remaining $3.50 budget",
      payload: { action: "topup" },
    });
    assert.equal(s2OverCap.autoApproved, false);
    assert.equal(s2OverCap.executed, false);
    assert.equal(s2OverCap.approval.status, "pending");
    assert.equal(approvals.getMandate(spendMandate.mandateId).spentUsd, 6.5);

    // $3.50 fits exactly -> auto-executes
    const s3Exact = await approvals.proposeAndMaybeExecute({
      kind: "external_action",
      scope: "billing:topup:compute",
      spendUsd: 3.5,
      title: "Top up $3.50 (exact cap)",
      summary: "Uses remaining budget",
      payload: { action: "topup" },
    });
    assert.equal(s3Exact.autoApproved, true);
    assert.equal(s3Exact.executed, true);
    assert.equal(approvals.getMandate(spendMandate.mandateId).spentUsd, 10.0);

    // Expiry: advance clock past expiresAt -> status becomes 'expired' and zero-spend action is blocked
    const expMandate = approvals.createMandate({
      title: "Short-lived calendar mandate",
      kind: "external_action",
      scopePrefix: "calendar:sync",
      maxRunsPerWindow: 5,
      windowMs: 60_000,
      expiresAt: new Date(nowMs + 30_000).toISOString(),
    });
    nowMs += 31_000;
    const afterExpiry = await approvals.proposeAndMaybeExecute({
      kind: "external_action",
      scope: "calendar:sync:work",
      title: "Sync calendar after expiry",
      summary: "Must not auto-approve",
      payload: { action: "sync" },
    });
    assert.equal(afterExpiry.autoApproved, false);
    assert.equal(afterExpiry.executed, false);
    assert.equal(afterExpiry.approval.status, "pending");
    assert.equal(approvals.getMandate(expMandate.mandateId).status, "expired");

    // --- 4) Instant revoke blocks the VERY NEXT action ---
    const revMandate = approvals.createMandate({
      title: "Slack ops alerts",
      kind: "external_action",
      scopePrefix: "slack:#ops",
      maxRunsPerWindow: 10,
      windowMs: 60_000,
    });
    const beforeRevoke = await approvals.proposeAndMaybeExecute({
      kind: "external_action",
      scope: "slack:#ops",
      title: "Post deploy notice",
      summary: "Before revoke",
      payload: { action: "slack" },
    });
    assert.equal(beforeRevoke.autoApproved, true);
    assert.equal(beforeRevoke.executed, true);

    const revoked = approvals.revokeMandate(revMandate.mandateId, { reason: "user clicked revoke" });
    assert.equal(revoked.status, "revoked");
    assert.ok(revoked.revokedAt);
    assert.equal(approvals.findMatchingMandate({ kind: "external_action", scope: "slack:#ops" }), null);

    const afterRevoke = await approvals.proposeAndMaybeExecute({
      kind: "external_action",
      scope: "slack:#ops",
      title: "Post deploy notice after revoke",
      summary: "Must fall back to Tier 1 immediately",
      payload: { action: "slack" },
    });
    assert.equal(afterRevoke.autoApproved, false);
    assert.equal(afterRevoke.executed, false);
    assert.equal(afterRevoke.approval.tier, "tier1_confirm");
    assert.equal(afterRevoke.approval.status, "pending");

    // Confirm listMandates filters by status cleanly
    assert.ok(approvals.listMandates({ status: "revoked" }).some((m) => m.mandateId === revMandate.mandateId));
    assert.ok(approvals.listMandates({ status: "expired" }).some((m) => m.mandateId === expMandate.mandateId));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
