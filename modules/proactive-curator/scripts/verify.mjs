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
  AmbientRecaller,
  ClaudeCodeLLMJudge,
  ClaudeCodeLLMJudgeError,
  ClaudeDesktopLLMJudge,
  ClaudeDesktopLLMJudgeError,
  CodexLLMJudge,
  CodexLLMJudgeError,
  GeminiLLMJudge,
  GeminiLLMJudgeError,
  HubProposer,
  InjectedLLMJudge,
  InsightProposer,
  LLMJudgeError,
  TurnBuffer,
  computeFingerprint,
  deriveQueryFromTurns,
  frameForJudge,
  loadDeclinedFingerprints,
  parseJudgeResponse,
  recordAcceptance,
  recordDecline,
  resetDeclined,
  writeDocAction,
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

// ---------- 4z) HubProposer filename-traversal guard ----------
// hubs/ is a reserved system dir, so the validateDataRelativePath gate can't
// govern the hub write; containment relies on the filename being a plain
// basename. The slug comes from the clustered frontmatter topic, so a hostile
// topic ("../../escape") would yield filename "_HUB-../../escape.md" and, before
// the guard, escape hubs/. applyHubCreate must refuse it at accept time.
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-hub-traversal-"));
  try {
    const now = new Date("2026-05-29T02:30:00Z");
    const dir = join(tmp, "data", "worklog", "2026", "05");
    await mkdir(dir, { recursive: true });
    // Three docs sharing a TRAVERSAL frontmatter topic; distinct tags so the
    // only cluster meeting weakSignalAt is the malicious topic itself.
    const evilTopic = "../../escape";
    for (const [i, tag] of [["a", "alpha"], ["b", "bravo"], ["c", "charlie"]].entries()) {
      await writeFile(
        join(dir, `2026-05-0${i + 1}-evil-${tag[0]}.md`),
        `---\ntype: worklog\ntopic: ${evilTopic}\ntags: [${tag[1]}]\n---\n\n# Evil ${tag[1]}\n`,
        "utf8",
      );
    }
    const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
    const llm = new MockLLMJudge();
    llm.enqueue({ verdict: "yes", contextParagraph: "Three docs clustered under the same (hostile) topic." });
    const result = await proposer.evaluate({}, { cwd: tmp, declinedFingerprints: new Set(), llm, now });
    if (!result) fail(`hub traversal guard — expected a proposal for the malicious cluster (test setup did not cluster)`);
    else if (!result.action.filename.includes("..")) fail(`hub traversal guard — expected a traversal-bearing filename, got "${result.action.filename}"`);
    else {
      let threw = false;
      try {
        await result.onAccept();
      } catch (e) {
        threw = true;
        if (!/unsafe filename|plain basename/.test(String(e?.message))) {
          fail(`hub traversal guard — threw, but not the basename-guard error: ${e?.message}`);
        }
      }
      if (!threw) fail(`hub traversal guard — onAccept did NOT refuse the traversal filename (escaped hubs/)`);
      // And nothing was written outside hubs/.
      else if (existsSync(join(tmp, "data", "escape.md")) || existsSync(join(tmp, "escape.md"))) {
        fail(`hub traversal guard — a file escaped to outside hubs/`);
      } else log(`hub filename-traversal guard refuses "${result.action.filename}" at accept (no escape) OK`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 4z2) HubProposer rejects ":" (NTFS alternate data stream) ----------
// A separator-free but colon-bearing topic ("C:evil") yields "_HUB-C:evil.md",
// which on Windows is an ADS reference rather than a visible file. The basename
// guard must reject ":" on all platforms.
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-hub-colon-"));
  try {
    const now = new Date("2026-05-29T02:30:00Z");
    const dir = join(tmp, "data", "worklog", "2026", "05");
    await mkdir(dir, { recursive: true });
    for (const [i, tag] of [["a", "alpha"], ["b", "bravo"], ["c", "charlie"]].entries()) {
      await writeFile(
        join(dir, `2026-05-0${i + 1}-colon-${tag[0]}.md`),
        `---\ntype: worklog\ntopic: "C:evil"\ntags: [${tag[1]}]\n---\n\n# Colon ${tag[1]}\n`,
        "utf8",
      );
    }
    const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
    const llm = new MockLLMJudge();
    llm.enqueue({ verdict: "yes", contextParagraph: "Three docs under a colon-bearing topic." });
    const result = await proposer.evaluate({}, { cwd: tmp, declinedFingerprints: new Set(), llm, now });
    if (!result) fail(`hub colon guard — expected a proposal (setup did not cluster)`);
    else if (!result.action.filename.includes(":")) fail(`hub colon guard — expected ":" in filename, got "${result.action.filename}"`);
    else {
      let threw = false;
      try { await result.onAccept(); } catch (e) { threw = true; if (!/unsafe filename|reserved characters/.test(String(e?.message))) fail(`hub colon guard — wrong error: ${e?.message}`); }
      if (!threw) fail(`hub colon guard — onAccept did NOT refuse ":" filename (ADS risk)`);
      else if (existsSync(join(tmp, "data", "hubs", "_HUB-C"))) fail(`hub colon guard — an ADS-base file "_HUB-C" was created`);
      else log(`hub filename guard refuses ":" (NTFS ADS) at accept OK`);
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

// ---------- 4z3) Hub create is EXCLUSIVE — second accept refuses to overwrite ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-hub-excl-"));
  try {
    const now = new Date("2026-05-29T02:30:00Z");
    const dir = join(tmp, "data", "worklog", "2026", "05");
    await mkdir(dir, { recursive: true });
    for (const [i, tag] of [["a", "alpha"], ["b", "bravo"], ["c", "charlie"]].entries()) {
      await writeFile(
        join(dir, `2026-05-0${i + 1}-excl-${tag[0]}.md`),
        `---\ntype: worklog\ntopic: validhub\ntags: [${tag[1]}]\n---\n\n# Excl ${tag[1]}\n`,
        "utf8",
      );
    }
    const proposer = new HubProposer({ weakSignalAt: 3, strongSignalAt: 5 });
    const llm = new MockLLMJudge();
    llm.enqueue({ verdict: "yes", contextParagraph: "Three docs under validhub." });
    const result = await proposer.evaluate({}, { cwd: tmp, declinedFingerprints: new Set(), llm, now });
    if (!result) fail(`hub exclusive — expected a proposal`);
    else {
      const acc = await result.onAccept(); // first write succeeds
      if (!existsSync(acc.writtenPath)) fail(`hub exclusive — first accept did not write`);
      else {
        let threw = false;
        try { await result.onAccept(); } catch (e) { threw = true; if (!/overwrite/i.test(String(e?.message))) fail(`hub exclusive — wrong error on 2nd accept: ${e?.message}`); }
        if (!threw) fail(`hub exclusive — 2nd accept overwrote the existing hub (not an exclusive create)`);
        else log(`hub create is exclusive — 2nd accept refuses to overwrite OK`);
      }
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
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

// ---------- 8) AmbientRecaller (ambient recall surfacing) ----------
{
  const mkHit = (id, score, name = id) => ({
    id,
    score,
    name,
    excerpt: `excerpt of ${name}`,
    source: "memory",
    type: "note",
    updated: "2026-05-20",
    tags: ["t"],
  });

  // 8a) Query below minQueryChars → engine not called, not suppressed.
  {
    let calls = 0;
    const r = new AmbientRecaller({
      recall: async () => {
        calls++;
        return { hits: [] };
      },
      minQueryChars: 12,
    });
    const res = await r.consider({ query: "short" });
    if (calls !== 0) fail(`AmbientRecaller short-query — engine should not be called, got ${calls}`);
    else if (res.suggestions.length !== 0 || res.suppressed) fail(`AmbientRecaller short-query — expected empty + not suppressed`);
    else log(`AmbientRecaller short-query gate OK (no engine call)`);
  }

  // 8b) Score threshold filters weak hits.
  {
    const r = new AmbientRecaller({
      recall: async () => ({ hits: [mkHit("a", 0.9), mkHit("b", 0.3)] }),
      minScore: 0.5,
      maxSuggestions: 5,
    });
    const res = await r.consider({ query: "a meaningful query about design" });
    if (res.suggestions.length !== 1 || res.suggestions[0].hit.id !== "a") fail(`AmbientRecaller threshold — expected only [a], got ${res.suggestions.map((s) => s.hit.id).join(",")}`);
    else if (res.belowThreshold !== 1) fail(`AmbientRecaller threshold — expected belowThreshold=1, got ${res.belowThreshold}`);
    else log(`AmbientRecaller score threshold OK (weak hit filtered)`);
  }

  // 8c) Session dedup — a surfaced hit is not re-offered.
  {
    const r = new AmbientRecaller({
      recall: async () => ({ hits: [mkHit("a", 0.9)] }),
      minScore: 0.5,
      maxSuggestions: 5,
    });
    const first = await r.consider({ query: "first meaningful query here" });
    const second = await r.consider({ query: "second meaningful query here" });
    if (first.suggestions.length !== 1) fail(`AmbientRecaller dedup — first call should surface [a]`);
    else if (second.suggestions.length !== 0 || second.deduped !== 1) fail(`AmbientRecaller dedup — second call should dedup [a], got ${second.suggestions.length} sugg / deduped=${second.deduped}`);
    else log(`AmbientRecaller session dedup OK (a surfaced once)`);
  }

  // 8d) Backpressure — 3 declines → suppressed, engine not called.
  {
    let calls = 0;
    const r = new AmbientRecaller({
      recall: async () => {
        calls++;
        return { hits: [mkHit("a", 0.9)] };
      },
      minScore: 0.5,
    });
    r.recordDecline();
    r.recordDecline();
    r.recordDecline();
    const res = await r.consider({ query: "a meaningful query about design" });
    if (!res.suppressed) fail(`AmbientRecaller backpressure — expected suppressed=true`);
    else if (calls !== 0) fail(`AmbientRecaller backpressure — engine should not be called when suppressed, got ${calls}`);
    else if (!r.suppressed) fail(`AmbientRecaller backpressure — r.suppressed getter expected true`);
    else log(`AmbientRecaller backpressure suppression OK (3 declines → silent, no engine call)`);
  }

  // 8e) deriveQueryFromTurns picks the latest user turn.
  {
    const q = deriveQueryFromTurns([
      { turnId: "t1", role: "user", content: "older user msg" },
      { turnId: "t2", role: "assistant", content: "assistant reply" },
      { turnId: "t3", role: "user", content: "latest user question" },
      { turnId: "t4", role: "assistant", content: "final assistant" },
    ]);
    if (q !== "latest user question") fail(`deriveQueryFromTurns — expected latest user turn, got "${q}"`);
    else log(`deriveQueryFromTurns latest-user OK`);
  }

  // 8f) reset clears dedup + backpressure (re-engage after /curate).
  {
    const r = new AmbientRecaller({
      recall: async () => ({ hits: [mkHit("a", 0.9)] }),
      minScore: 0.5,
    });
    await r.consider({ query: "meaningful query one here" }); // surfaces a
    r.recordDecline();
    r.recordDecline();
    r.recordDecline(); // suppress
    r.reset();
    const res = await r.consider({ query: "meaningful query two here" });
    if (res.suppressed) fail(`AmbientRecaller reset — expected not suppressed after reset`);
    else if (res.suggestions.length !== 1 || res.suggestions[0].hit.id !== "a") fail(`AmbientRecaller reset — expected [a] re-offered after dedup cleared, got ${res.suggestions.map((s) => s.hit.id).join(",")}`);
    else log(`AmbientRecaller reset clears dedup + backpressure OK`);
  }

  // 8g) turns-derived query path end-to-end (query reaches the engine).
  {
    const r = new AmbientRecaller({
      recall: async (query) => ({ hits: query.includes("vector") ? [mkHit("v", 0.8, "vector-doc")] : [] }),
      minScore: 0.5,
    });
    const res = await r.consider({
      turns: [{ turnId: "t1", role: "user", content: "how did we tune the vector recall threshold" }],
    });
    if (res.suggestions.length !== 1 || res.suggestions[0].hit.id !== "v") fail(`AmbientRecaller turns-path — expected [v], got ${res.suggestions.map((s) => s.hit.id).join(",")}`);
    else if (res.query !== "how did we tune the vector recall threshold") fail(`AmbientRecaller turns-path — query mismatch: ${res.query}`);
    else log(`AmbientRecaller turns-derived query path OK`);
  }
}

// ---------- 9) Host LLMJudge adapters (Codex / Gemini / Claude Desktop + shared base) ----------
{
  // 9a) Each first-party adapter reports the sessionArchive-convention host id.
  const hostCases = [
    [new CodexLLMJudge(async () => "{}"), "codex", CodexLLMJudgeError],
    [new GeminiLLMJudge(async () => "{}"), "gemini", GeminiLLMJudgeError],
    [new ClaudeDesktopLLMJudge(async () => "{}"), "claude-desktop", ClaudeDesktopLLMJudgeError],
  ];
  for (const [judge, expectedHost] of hostCases) {
    if (judge.host !== expectedHost) fail(`adapter host id — expected "${expectedHost}", got "${judge.host}"`);
  }
  log(`host id convention OK (codex / gemini / claude-desktop)`);

  // 9b) JSON round-trip through the shared parse path (one host stands in for all — logic is shared).
  {
    const judge = new CodexLLMJudge(async ({ prompt }) => {
      if (!prompt.includes("Return ONLY")) fail(`codex framing missing "Return ONLY"`);
      return '```json\n{"verdict":"yes","topic":"shared-path"}\n```';
    });
    const out = await judge.ask("decide", { shape: "json", schema: {} });
    if (!out || out.verdict !== "yes" || out.topic !== "shared-path") fail(`codex JSON round-trip — got ${JSON.stringify(out)}`);
    else log(`Codex adapter JSON (fenced) parse via shared base OK`);
  }

  // 9c) String shape trims (Gemini stands in).
  {
    const judge = new GeminiLLMJudge(async () => "  network-incident  \n");
    const out = await judge.ask("slug?", { shape: "string" });
    if (out !== "network-incident") fail(`gemini string-shape — expected "network-incident", got ${JSON.stringify(out)}`);
    else log(`Gemini adapter string-shape trim OK`);
  }

  // 9d) Typed error per host AND family-catchable via LLMJudgeError.
  {
    const judge = new ClaudeDesktopLLMJudge(async () => "not json");
    let caught = null;
    try {
      await judge.ask("decide", { shape: "json", schema: {} });
    } catch (e) {
      caught = e;
    }
    if (!(caught instanceof ClaudeDesktopLLMJudgeError)) fail(`claude-desktop error — expected ClaudeDesktopLLMJudgeError, got ${caught?.constructor?.name}`);
    else if (!(caught instanceof LLMJudgeError)) fail(`claude-desktop error — should also be instanceof LLMJudgeError (family)`);
    else log(`Claude Desktop adapter typed error + LLMJudgeError family OK`);
  }

  // 9e) ClaudeCode error still in the family after the base refactor (regression guard).
  {
    const judge = new ClaudeCodeLLMJudge(async () => "still not json");
    let caught = null;
    try {
      await judge.ask("decide", { shape: "json", schema: {} });
    } catch (e) {
      caught = e;
    }
    if (!(caught instanceof ClaudeCodeLLMJudgeError)) fail(`claude-code error — expected ClaudeCodeLLMJudgeError, got ${caught?.constructor?.name}`);
    else if (!(caught instanceof LLMJudgeError)) fail(`claude-code error — should also be instanceof LLMJudgeError after refactor`);
    else log(`ClaudeCode error in LLMJudgeError family OK (refactor preserved)`);
  }

  // 9f) Shared helpers usable standalone (third-party host path) + generic InjectedLLMJudge.
  {
    const framedJson = frameForJudge("base prompt", { shape: "json", schema: {} });
    if (!framedJson.includes("Return ONLY the JSON")) fail(`frameForJudge JSON tail missing`);
    const framedStr = frameForJudge("base prompt", { shape: "string" });
    if (!framedStr.includes("Return ONLY the answer string")) fail(`frameForJudge string tail missing`);
    const parsed = parseJudgeResponse('{"ok":true}', { shape: "json", schema: {} }, (m) => new Error(m));
    if (!parsed || parsed.ok !== true) fail(`parseJudgeResponse standalone — got ${JSON.stringify(parsed)}`);

    // A third-party host subclasses InjectedLLMJudge with its own id.
    class CustomJudge extends InjectedLLMJudge {
      get host() {
        return "custom-host";
      }
    }
    const custom = new CustomJudge(async () => '{"verdict":"no"}');
    const out = await custom.ask("decide", { shape: "json", schema: {} });
    if (custom.host !== "custom-host" || out.verdict !== "no") fail(`custom InjectedLLMJudge — host=${custom.host}, out=${JSON.stringify(out)}`);
    else log(`shared frameForJudge/parseJudgeResponse + custom InjectedLLMJudge OK`);
  }
}

// ---------- 10) writeDocAction (hardened shared write helper) ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "proactive-curator-docwriter-"));
  try {
    // 10a) create-file writes a new doc.
    const created = await writeDocAction(tmp, {
      kind: "create-file",
      targetRelPath: "topic/new-note.md",
      body: "---\ntype: note\n---\n\n# New note\n",
    });
    if (!existsSync(created.writtenPath)) {
      fail(`writeDocAction create-file did not write at ${created.writtenPath}`);
    } else {
      const body = await readFile(created.writtenPath, "utf8");
      if (!body.includes("# New note")) fail(`writeDocAction create-file wrong body`);
      else log(`writeDocAction create-file OK`);
    }

    // 10b) create-file REFUSES to overwrite an existing file.
    let refused = false;
    try {
      await writeDocAction(tmp, {
        kind: "create-file",
        targetRelPath: "topic/new-note.md",
        body: "SHOULD NOT LAND\n",
      });
    } catch (e) {
      refused = /refus/i.test(e.message);
    }
    const afterBody = await readFile(created.writtenPath, "utf8");
    if (!refused) fail(`writeDocAction create-file should refuse to overwrite existing file`);
    else if (afterBody.includes("SHOULD NOT LAND")) fail(`writeDocAction create-file overwrote (data loss)`);
    else log(`writeDocAction create-file refuses overwrite OK`);

    // 10c) append-section only appends to an EXISTING file.
    const appended = await writeDocAction(tmp, {
      kind: "append-section",
      targetRelPath: "topic/new-note.md",
      sectionHeader: "Follow-up",
      body: "more content\n",
    });
    const appendedBody = await readFile(appended.writtenPath, "utf8");
    if (!appendedBody.includes("## Follow-up")) fail(`writeDocAction append-section did not append header`);
    else if (!appendedBody.includes("# New note")) fail(`writeDocAction append-section clobbered prior content`);
    else log(`writeDocAction append-section appends to existing file OK`);

    // 10d) append-section to a NON-existent file throws (never creates).
    let appendThrew = false;
    try {
      await writeDocAction(tmp, {
        kind: "append-section",
        targetRelPath: "topic/does-not-exist.md",
        sectionHeader: "X",
        body: "y\n",
      });
    } catch {
      appendThrew = true;
    }
    if (!appendThrew) fail(`writeDocAction append-section should throw when target file is absent`);
    else if (existsSync(join(tmp, "data", "topic", "does-not-exist.md"))) fail(`writeDocAction append-section created a file (should not)`);
    else log(`writeDocAction append-section refuses non-existent target OK`);

    // 10e) path validation gates BOTH actions (traversal + system-meta).
    let traversalThrew = false;
    try {
      await writeDocAction(tmp, { kind: "create-file", targetRelPath: "../escape.md", body: "x" });
    } catch {
      traversalThrew = true;
    }
    let metaThrew = false;
    try {
      await writeDocAction(tmp, { kind: "create-file", targetRelPath: "worklog/2026-05-31.md", body: "x" });
    } catch {
      metaThrew = true;
    }
    if (!traversalThrew) fail(`writeDocAction should reject traversal path`);
    else if (!metaThrew) fail(`writeDocAction should reject system-meta path (worklog/)`);
    else log(`writeDocAction path validation gates create-file (traversal + system-meta) OK`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
