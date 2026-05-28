// Verify proactive-curator Sub-phase a:
//   - fingerprint stability (sort/normalization invariants)
//   - decline-store persistence + expiry + reset
//   - InsightProposer trigger logic (4 thresholds + 4 placement actions)
//
// Uses os.tmpdir() for the instance root so verification does not touch
// real data. The Mock LLMJudge below is queue-based — each test seeds the
// answers it expects the proposer to draw.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/proactive-curator
// Or directly:
//   node modules/proactive-curator/scripts/verify.mjs

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AmbientBackpressure,
  ClaudeCodeLLMJudge,
  ClaudeCodeLLMJudgeError,
  HubProposer,
  InsightProposer,
  TurnBuffer,
  computeFingerprint,
  loadDeclinedFingerprints,
  recordAcceptance,
  recordDecline,
  resetDeclined,
} from "@vortex-os/proactive-curator";

let failed = false;
const log = (...a) => console.log("[verify-proactive-curator]", ...a);
const fail = (...a) => {
  console.error("[verify-proactive-curator] FAIL —", ...a);
  failed = true;
};

class MockLLMJudge {
  constructor() {
    this.host = "mock";
    this.queue = [];
    this.calls = [];
  }
  enqueue(answer) {
    this.queue.push(answer);
  }
  async ask(prompt, expected) {
    this.calls.push({ prompt, expected });
    if (this.queue.length === 0) {
      throw new Error("MockLLMJudge: queue empty");
    }
    return this.queue.shift();
  }
}

// ---------- 1) fingerprint stability ----------
{
  const a = computeFingerprint({
    kind: "capture-insight",
    turnIds: ["t1", "t2", "t3"],
    topic: "Proposer Design",
    actionKind: "append-section",
    targetPath: "Projects/Home/vortex/proposer.md",
  });
  const b = computeFingerprint({
    kind: "capture-insight",
    turnIds: ["t3", "t1", "t2"], // different order
    topic: "  proposer design  ", // different case + whitespace
    actionKind: "append-section",
    targetPath: "Projects\\Home\\vortex\\proposer.md", // backslash
  });
  if (a !== b) {
    fail(`fingerprint stability — expected equal hashes for normalized-equivalent inputs, got a=${a} b=${b}`);
  } else {
    log(`fingerprint stability OK (${a})`);
  }

  const c = computeFingerprint({
    kind: "capture-insight",
    turnIds: ["t1", "t2", "t3"],
    topic: "Proposer Design",
    actionKind: "create-file", // different action
    targetPath: "Projects/Home/vortex/proposer.md",
  });
  if (c === a) {
    fail(`fingerprint action-sensitivity — same input with different actionKind produced same hash`);
  } else {
    log(`fingerprint action-sensitivity OK (a=${a}, c=${c})`);
  }
}

// ---------- 2) decline-store ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-decline-"));
  try {
    const now1 = new Date("2026-05-29T01:00:00Z");
    const empty = await loadDeclinedFingerprints(tmp, now1);
    if (empty.size !== 0) {
      fail(`decline-store empty — expected size=0, got ${empty.size}`);
    } else {
      log(`decline-store empty OK`);
    }

    await recordDecline(tmp, {
      kind: "capture-insight",
      fingerprint: "abc123",
      topic: "test-topic",
      actionKind: "append-section",
      targetPath: "Projects/Test/file.md",
      now: now1,
    });
    const active = await loadDeclinedFingerprints(tmp, now1);
    if (active.size !== 1 || !active.has("abc123")) {
      fail(`decline-store after record — expected {abc123}, got ${[...active].join(",")}`);
    } else {
      log(`decline-store record + load OK`);
    }

    // Expiry — read 31 days later, entry should have expired (default 30d).
    const later = new Date(now1.getTime() + 31 * 24 * 60 * 60 * 1000);
    const expired = await loadDeclinedFingerprints(tmp, later);
    if (expired.size !== 0) {
      fail(`decline-store expiry — expected size=0 after 31 days, got ${expired.size}`);
    } else {
      log(`decline-store expiry OK (default 30d)`);
    }

    // Acceptance log
    await recordAcceptance(tmp, {
      kind: "capture-insight",
      fingerprint: "xyz999",
      topic: "test-topic",
      actionKind: "create-file",
      writtenPath: "/tmp/test/file.md",
      now: now1,
    });
    const logFile = join(tmp, "data", "_proactive-curator", "accepted.log");
    if (!existsSync(logFile)) {
      fail(`recordAcceptance — accepted.log missing`);
    } else {
      const contents = await readFile(logFile, "utf8");
      const line = JSON.parse(contents.trim());
      if (line.fingerprint !== "xyz999" || line.actionKind !== "create-file") {
        fail(`recordAcceptance — log line mismatch: ${contents}`);
      } else {
        log(`recordAcceptance log line OK`);
      }
    }

    // Reset
    await recordDecline(tmp, {
      kind: "create-hub",
      fingerprint: "hub-fp",
      topic: "hub-topic",
      actionKind: "create-file",
      targetPath: "hubs/_HUB-hub-topic.md",
      now: now1,
    });
    await resetDeclined(tmp, "capture-insight");
    const afterReset = await loadDeclinedFingerprints(tmp, now1);
    if (afterReset.has("abc123") || !afterReset.has("hub-fp")) {
      fail(`resetDeclined kind=capture-insight should clear insight but keep hub, got ${[...afterReset].join(",")}`);
    } else {
      log(`resetDeclined scoped to one kind OK`);
    }
    await resetDeclined(tmp);
    const afterFullReset = await loadDeclinedFingerprints(tmp, now1);
    if (afterFullReset.size !== 0) {
      fail(`resetDeclined (full) — expected size=0, got ${afterFullReset.size}`);
    } else {
      log(`resetDeclined full clear OK`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 3) InsightProposer trigger logic ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-proposer-"));
  try {
    // Seed an existing topic tree so placement decisions have context.
    await mkdir(join(tmp, "data", "Projects", "Home", "vortex-framework"), { recursive: true });
    await writeFile(
      join(tmp, "data", "Projects", "Home", "vortex-framework", "proposer-design.md"),
      "---\ntopic: proactive-curator\ntags: [design]\n---\n\n# Proposer design\n\nInitial notes.\n",
      "utf8",
    );
    // Reserved system-meta dir — should be excluded from the tree.
    await mkdir(join(tmp, "data", "worklog", "2026", "05"), { recursive: true });
    await writeFile(
      join(tmp, "data", "worklog", "2026", "05", "2026-05-28-foo.md"),
      "---\ntype: worklog\n---\n\n# Foo\n",
      "utf8",
    );

    const now = new Date("2026-05-29T01:30:00Z");
    const proposer = new InsightProposer({
      minTokensAccumulated: 2000,
      minTurnsBeforeFirstCheck: 6,
    });
    const sharedTurns = [
      { turnId: "t1", role: "user", content: "Let's design the proposer." },
      { turnId: "t2", role: "assistant", content: "Two surfaces, one module." },
      { turnId: "t3", role: "user", content: "Topic-aware placement." },
      { turnId: "t4", role: "assistant", content: "Four action kinds." },
      { turnId: "t5", role: "user", content: "Decline durability matters." },
      { turnId: "t6", role: "assistant", content: "Action-aware fingerprints." },
    ];

    // 3a) Below token threshold → null without any LLM call.
    {
      const llm = new MockLLMJudge();
      const result = await proposer.evaluate(
        { recentTurns: sharedTurns, accumulatedTokens: 500 },
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`token-threshold — expected null, got proposal`);
      else if (llm.calls.length !== 0) fail(`token-threshold — LLM should not be called, got ${llm.calls.length} calls`);
      else log(`token-threshold gate OK (no LLM call, returned null)`);
    }

    // 3b) Capture LLM says "no" → null after one LLM call.
    {
      const llm = new MockLLMJudge();
      llm.enqueue({ verdict: "no" });
      const result = await proposer.evaluate(
        { recentTurns: sharedTurns, accumulatedTokens: 3000 },
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`capture-no — expected null`);
      else if (llm.calls.length !== 1) fail(`capture-no — expected 1 LLM call, got ${llm.calls.length}`);
      else log(`capture-no gate OK (1 LLM call, returned null)`);
    }

    // 3c) Full path → append-section proposal + onAccept writes the section.
    {
      const llm = new MockLLMJudge();
      llm.enqueue({
        verdict: "yes",
        summary: "We decided proposer actions are a 4-kind union with extend-before-create preference.",
        topic: "proactive-curator",
      });
      llm.enqueue({
        actionKind: "append-section",
        rationale: "Existing proposer-design.md is the right home for this addition.",
        filePath: "Projects/Home/vortex-framework/proposer-design.md",
        sectionHeader: "Active-placement union",
      });
      const result = await proposer.evaluate(
        { recentTurns: sharedTurns, accumulatedTokens: 3000 },
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (!result) fail(`full-path append-section — expected proposal, got null`);
      else if (result.action.kind !== "append-section") fail(`expected append-section, got ${result.action.kind}`);
      else if (llm.calls.length !== 2) fail(`expected 2 LLM calls, got ${llm.calls.length}`);
      else {
        // Trigger onAccept and confirm the section was written.
        const accept = await result.onAccept();
        if (accept.actionApplied !== "append-section") fail(`accept.actionApplied wrong: ${accept.actionApplied}`);
        const updated = await readFile(accept.writtenPath, "utf8");
        if (!updated.includes("## Active-placement union")) {
          fail(`onAccept did not append section header (got: ${updated.slice(-200)})`);
        } else {
          log(`full-path append-section OK (file=${accept.writtenPath.split(/[\\\/]/).slice(-3).join("/")})`);
        }
      }
    }

    // 3d) Full path → create-folder proposal + onAccept creates folder + file.
    {
      const llm = new MockLLMJudge();
      llm.enqueue({
        verdict: "yes",
        summary: "Sketched the priming-avoidance grep ritual as its own topic.",
        topic: "priming-avoidance",
      });
      llm.enqueue({
        actionKind: "create-folder",
        rationale: "No existing folder for priming hygiene — new topic.",
        folderPath: "Projects/Home/priming-hygiene",
        filename: "grep-ritual.md",
      });
      const result = await proposer.evaluate(
        { recentTurns: sharedTurns, accumulatedTokens: 3000 },
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (!result || result.action.kind !== "create-folder") fail(`expected create-folder, got ${result?.action?.kind}`);
      else {
        const accept = await result.onAccept();
        if (!existsSync(accept.writtenPath)) fail(`create-folder did not write file at ${accept.writtenPath}`);
        else {
          const body = await readFile(accept.writtenPath, "utf8");
          if (!body.includes("topic: priming-avoidance")) fail(`create-folder body missing frontmatter topic`);
          else log(`full-path create-folder OK (new folder created)`);
        }
      }
    }

    // 3e) System-meta path rejected at normalization.
    {
      const llm = new MockLLMJudge();
      llm.enqueue({ verdict: "yes", summary: "Routine note.", topic: "routine" });
      llm.enqueue({
        actionKind: "append-section",
        rationale: "Should be rejected because path is in worklog/.",
        filePath: "worklog/2026/05/2026-05-28-foo.md",
        sectionHeader: "Should not land",
      });
      const result = await proposer.evaluate(
        { recentTurns: sharedTurns, accumulatedTokens: 3000 },
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`system-meta rejection — expected null, got proposal targeting ${result.action?.filePath ?? result.action?.folderPath}`);
      else log(`system-meta path rejection OK (worklog/ filtered)`);
    }

    // 3f) Declined fingerprint short-circuits emission.
    {
      const llm = new MockLLMJudge();
      llm.enqueue({
        verdict: "yes",
        summary: "Same insight as before — should be muted.",
        topic: "proactive-curator",
      });
      llm.enqueue({
        actionKind: "append-section",
        rationale: "Same target.",
        filePath: "Projects/Home/vortex-framework/proposer-design.md",
        sectionHeader: "Active-placement union",
      });
      // Compute the fingerprint the proposer will compute and pre-declined it.
      const fp = computeFingerprint({
        kind: "capture-insight",
        turnIds: sharedTurns.map((t) => t.turnId),
        topic: "proactive-curator",
        actionKind: "append-section",
        targetPath: "Projects/Home/vortex-framework/proposer-design.md",
      });
      const result = await proposer.evaluate(
        { recentTurns: sharedTurns, accumulatedTokens: 3000 },
        { cwd: tmp, declinedFingerprints: new Set([fp]), llm, now },
      );
      if (result !== null) fail(`decline short-circuit — expected null, got proposal`);
      else log(`decline short-circuit OK (pre-declined fingerprint suppressed proposal)`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 4) HubProposer trigger logic ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-hub-"));
  try {
    const now = new Date("2026-05-29T02:30:00Z");

    // 4a) Threshold gate — only 2 docs in the cluster, LLM never called.
    {
      await mkdir(join(tmp, "data", "worklog", "2026", "05"), { recursive: true });
      await writeFile(
        join(tmp, "data", "worklog", "2026", "05", "2026-05-01-network-incident.md"),
        "---\ntype: worklog\ntopic: network\ntags: [network, incident]\n---\n\n# Network incident\n",
        "utf8",
      );
      await writeFile(
        join(tmp, "data", "worklog", "2026", "05", "2026-05-02-network-followup.md"),
        "---\ntype: worklog\ntopic: network\ntags: [network]\n---\n\n# Follow-up\n",
        "utf8",
      );
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`hub threshold gate — expected null with 2 docs, got proposal for "${result.action.kind}"`);
      else if (llm.calls.length !== 0) fail(`hub threshold gate — LLM should not be called, got ${llm.calls.length}`);
      else log(`hub threshold gate OK (2 docs, below weak signal, no LLM call)`);
    }

    // Seed a third doc — now at the weak-signal floor.
    await writeFile(
      join(tmp, "data", "worklog", "2026", "05", "2026-05-03-network-resolution.md"),
      "---\ntype: worklog\ntopic: network\ntags: [network, resolution]\n---\n\n# Resolution\n",
      "utf8",
    );

    // 4b) Weak-signal propose-veto: LLM says no → null.
    {
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      llm.enqueue({ verdict: "no" });
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`hub weak-signal LLM-no — expected null`);
      else if (llm.calls.length !== 1) fail(`hub weak-signal — expected 1 LLM call, got ${llm.calls.length}`);
      else log(`hub weak-signal propose-veto (LLM no) OK`);
    }

    // 4c) Weak-signal propose-veto: LLM says yes WITHOUT context → suppressed.
    // (Context paragraph is required at weak signal to surface.)
    {
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      llm.enqueue({ verdict: "yes" }); // missing contextParagraph
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`hub weak-signal LLM-yes-no-context — expected null (context required)`);
      else log(`hub weak-signal requires contextParagraph at LLM yes OK`);
    }

    // 4d) Weak-signal propose-veto: LLM yes + context → proposal surfaces.
    {
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      llm.enqueue({
        verdict: "yes",
        contextParagraph: "Three docs covering the same May network incident from detection through resolution.",
      });
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (!result) fail(`hub weak-signal full path — expected proposal`);
      else if (result.action.kind !== "create-file") fail(`hub action kind expected create-file, got ${result.action.kind}`);
      else if (result.action.folderPath !== "hubs") fail(`hub folderPath expected hubs, got ${result.action.folderPath}`);
      else if (!result.action.filename.startsWith("_HUB-")) fail(`hub filename should start with _HUB-, got ${result.action.filename}`);
      else {
        const accept = await result.onAccept();
        const body = await readFile(accept.writtenPath, "utf8");
        if (!body.includes("type: hub")) fail(`hub body missing type:hub frontmatter`);
        else if (!body.includes("Cross-linked docs")) fail(`hub body missing cross-link section`);
        else if (!body.includes("2026-05-01-network-incident")) fail(`hub body missing source doc link`);
        else log(`hub weak-signal full path OK (file=${accept.writtenPath.split(/[\\\/]/).slice(-2).join("/")})`);
        // Clean up so subsequent cases re-trigger the same cluster.
        await rm(accept.writtenPath, { force: true });
      }
    }

    // 4e) Strong-signal suppress-veto: bump cluster to 5 docs, LLM says yes (default propose).
    await writeFile(
      join(tmp, "data", "worklog", "2026", "05", "2026-05-04-network-postmortem.md"),
      "---\ntype: worklog\ntopic: network\ntags: [network, postmortem]\n---\n\n# Postmortem\n",
      "utf8",
    );
    await writeFile(
      join(tmp, "data", "worklog", "2026", "05", "2026-05-05-network-runbook.md"),
      "---\ntype: worklog\ntopic: network\ntags: [network, runbook]\n---\n\n# Runbook\n",
      "utf8",
    );
    {
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      llm.enqueue({ verdict: "yes" }); // context optional at strong signal
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (!result) fail(`hub strong-signal LLM-yes — expected proposal (suppress-veto allows missing context)`);
      else if (!result.rationale.includes("strong-signal")) fail(`hub strong-signal rationale should mention strong-signal, got: ${result.rationale}`);
      else {
        const accept = await result.onAccept();
        await rm(accept.writtenPath, { force: true });
        log(`hub strong-signal suppress-veto (LLM yes, default propose) OK`);
      }
    }

    // 4f) Strong-signal suppress-veto: LLM says no → suppressed.
    {
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      llm.enqueue({ verdict: "no" });
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`hub strong-signal LLM-no — expected suppression`);
      else log(`hub strong-signal suppress-veto (LLM no) OK`);
    }

    // 4g) Decline short-circuit.
    {
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      // Compute the fingerprint the proposer will compute and pre-decline it.
      const docs = [
        "worklog/2026/05/2026-05-01-network-incident.md",
        "worklog/2026/05/2026-05-02-network-followup.md",
        "worklog/2026/05/2026-05-03-network-resolution.md",
        "worklog/2026/05/2026-05-04-network-postmortem.md",
        "worklog/2026/05/2026-05-05-network-runbook.md",
      ];
      const fp = computeFingerprint({
        kind: "create-hub",
        topic: "network",
        sourceDocs: docs,
        actionKind: "create-file",
        targetPath: "hubs/_HUB-network.md",
      });
      llm.enqueue({ verdict: "yes" });
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set([fp]), llm, now },
      );
      if (result !== null) fail(`hub decline short-circuit — expected null, got proposal`);
      else log(`hub decline short-circuit OK`);
    }

    // 4h) Existing hub on disk → skip that cluster.
    {
      const hubDir = join(tmp, "data", "hubs");
      await mkdir(hubDir, { recursive: true });
      await writeFile(join(hubDir, "_HUB-network.md"), "# pre-existing\n", "utf8");
      const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
      const llm = new MockLLMJudge();
      // pickCluster() will skip "network" because the hub file exists.
      // Other candidate topics (incident, resolution, runbook, postmortem,
      // followup) are 1-doc clusters; none meets the weak threshold of 3.
      // So expect null with no LLM call.
      const result = await proposer.evaluate(
        {},
        { cwd: tmp, declinedFingerprints: new Set(), llm, now },
      );
      if (result !== null) fail(`hub existing-hub skip — expected null, got proposal at ${result.action.filename}`);
      else if (llm.calls.length !== 0) fail(`hub existing-hub skip — LLM should not be called (no other cluster meets threshold), got ${llm.calls.length}`);
      else log(`hub existing-hub skip OK (no other cluster ≥ weakSignalAt)`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 5) AmbientTracker (TurnBuffer + AmbientBackpressure) ----------
{
  // TurnBuffer — sliding window + token estimate.
  const buf = new TurnBuffer({ maxTurns: 3 });
  buf.add({ turnId: "t1", role: "user", content: "first turn" });
  buf.add({ turnId: "t2", role: "assistant", content: "second turn" });
  buf.add({ turnId: "t3", role: "user", content: "third turn" });
  buf.add({ turnId: "t4", role: "assistant", content: "fourth — evicts t1" });
  if (buf.length !== 3) fail(`TurnBuffer length expected 3, got ${buf.length}`);
  const recent = buf.recent(2);
  if (recent.length !== 2 || recent[0].turnId !== "t3" || recent[1].turnId !== "t4") {
    fail(`TurnBuffer recent(2) mismatch — got ${recent.map((r) => r.turnId).join(",")}`);
  } else {
    log(`TurnBuffer sliding cap OK (t1 evicted, recent=[t3,t4])`);
  }
  if (buf.tokenCount() <= 0) fail(`TurnBuffer tokenCount expected > 0, got ${buf.tokenCount()}`);
  buf.clear();
  if (buf.length !== 0) fail(`TurnBuffer clear() — expected length 0, got ${buf.length}`);
  log(`TurnBuffer tokenCount + clear OK`);

  // AmbientBackpressure — 3 consecutive declines flip isActive(); accept clears.
  const bp = new AmbientBackpressure({ maxStreak: 3 });
  if (bp.isActive()) fail(`AmbientBackpressure isActive at start should be false`);
  bp.recordDecline();
  bp.recordDecline();
  if (bp.isActive()) fail(`AmbientBackpressure isActive after 2 declines expected false`);
  bp.recordDecline();
  if (!bp.isActive()) fail(`AmbientBackpressure isActive after 3 declines expected true`);
  bp.recordAccept();
  if (bp.isActive()) fail(`AmbientBackpressure isActive after accept expected false`);
  log(`AmbientBackpressure 3-decline threshold + accept reset OK`);
}

// ---------- 6) ClaudeCodeLLMJudge adapter ----------
{
  // 6a) Bare JSON object passes through.
  const bareJudge = new ClaudeCodeLLMJudge(async ({ prompt }) => {
    if (!prompt.includes("Return ONLY")) fail(`adapter prompt framing missing in bare-json case`);
    return '{"verdict":"yes","summary":"sample","topic":"sample-topic"}';
  });
  const bare = await bareJudge.ask("test prompt", { shape: "json", schema: {} });
  if (!bare || bare.verdict !== "yes" || bare.topic !== "sample-topic") {
    fail(`adapter bare JSON parse — got ${JSON.stringify(bare)}`);
  } else {
    log(`ClaudeCodeLLMJudge bare JSON parse OK`);
  }

  // 6b) JSON inside ```json ... ``` fence is stripped.
  const fencedJudge = new ClaudeCodeLLMJudge(async () =>
    '```json\n{"verdict":"no"}\n```',
  );
  const fenced = await fencedJudge.ask("test", { shape: "json", schema: {} });
  if (!fenced || fenced.verdict !== "no") {
    fail(`adapter fenced JSON parse — got ${JSON.stringify(fenced)}`);
  } else {
    log(`ClaudeCodeLLMJudge fenced JSON parse OK`);
  }

  // 6c) JSON surrounded by prose is recovered (first { to last }).
  const sloppyJudge = new ClaudeCodeLLMJudge(async () =>
    'Here is the answer:\n{"verdict":"yes","summary":"x","topic":"y"}\nLet me know.',
  );
  const sloppy = await sloppyJudge.ask("test", { shape: "json", schema: {} });
  if (!sloppy || sloppy.verdict !== "yes") {
    fail(`adapter sloppy JSON recovery — got ${JSON.stringify(sloppy)}`);
  } else {
    log(`ClaudeCodeLLMJudge sloppy-surround JSON recovery OK`);
  }

  // 6d) String shape returns trimmed raw.
  const stringJudge = new ClaudeCodeLLMJudge(async () => "  network-incident  \n");
  const str = await stringJudge.ask("test", { shape: "string" });
  if (str !== "network-incident") {
    fail(`adapter string shape — expected "network-incident", got ${JSON.stringify(str)}`);
  } else {
    log(`ClaudeCodeLLMJudge string-shape trim OK`);
  }

  // 6e) Invalid JSON throws typed error.
  const brokenJudge = new ClaudeCodeLLMJudge(async () => "this is not json at all");
  let caught = null;
  try {
    await brokenJudge.ask("test", { shape: "json", schema: {} });
  } catch (e) {
    caught = e;
  }
  if (!(caught instanceof ClaudeCodeLLMJudgeError)) {
    fail(`adapter invalid JSON — expected ClaudeCodeLLMJudgeError, got ${caught?.constructor?.name}`);
  } else {
    log(`ClaudeCodeLLMJudge invalid-JSON typed error OK`);
  }
}

// ---------- 7) InsightProposer full lifecycle (evaluate -> accept) ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-e2e-"));
  try {
    await mkdir(join(tmp, "data", "Projects", "Home", "vortex"), { recursive: true });
    await writeFile(
      join(tmp, "data", "Projects", "Home", "vortex", "design.md"),
      "---\ntopic: vortex-design\n---\n\n# Design\n",
      "utf8",
    );

    const now = new Date("2026-05-29T03:00:00Z");
    const proposer = new InsightProposer({
      minTokensAccumulated: 2000,
      minTurnsBeforeFirstCheck: 6,
    });
    const turns = Array.from({ length: 6 }, (_, i) => ({
      turnId: `e2e-t${i + 1}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn ${i + 1} content`,
    }));

    // Use the Claude Code adapter as the LLMJudge — exercises both the
    // adapter and the proposer in the same path.
    const judge = new ClaudeCodeLLMJudge(async ({ prompt }) => {
      if (prompt.includes("placement action")) {
        return JSON.stringify({
          actionKind: "append-section",
          rationale: "Existing Projects/Home/vortex/design.md is the right home.",
          filePath: "Projects/Home/vortex/design.md",
          sectionHeader: "End-to-end verification note",
        });
      }
      return JSON.stringify({
        verdict: "yes",
        summary: "End-to-end test of the full proposal lifecycle.",
        topic: "vortex-design",
      });
    });

    const initial = await loadDeclinedFingerprints(tmp, now);
    const result = await proposer.evaluate(
      { recentTurns: turns, accumulatedTokens: 3000 },
      { cwd: tmp, declinedFingerprints: initial, llm: judge, now },
    );
    if (!result) fail(`e2e — evaluate returned null unexpectedly`);
    else if (result.action.kind !== "append-section") fail(`e2e — expected append-section, got ${result.action.kind}`);
    else {
      const accept = await result.onAccept();
      if (accept.actionApplied !== "append-section") fail(`e2e — accept.actionApplied wrong: ${accept.actionApplied}`);
      const body = await readFile(accept.writtenPath, "utf8");
      if (!body.includes("## End-to-end verification note")) {
        fail(`e2e — section not appended; got tail: ${body.slice(-200)}`);
      } else {
        // Confirm accepted.log received an entry.
        const acceptedLog = await readFile(
          join(tmp, "data", "_proactive-curator", "accepted.log"),
          "utf8",
        );
        const line = JSON.parse(acceptedLog.trim().split("\n").pop());
        if (line.kind !== "capture-insight" || line.actionKind !== "append-section") {
          fail(`e2e — accepted.log entry mismatch: ${acceptedLog}`);
        } else {
          log(`InsightProposer end-to-end OK (adapter -> evaluate -> accept -> file written -> accepted.log appended)`);
        }
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
