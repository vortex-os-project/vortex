// Verify @vortex-os/core:
//   - safe-fs: validateDataRelativePath rejection rules (traversal / absolute /
//     drive-qualified / control chars / system-meta + _* dirs) and acceptance
//     of legitimate data-relative paths;
//   - safe-fs: exclusiveCreateFile writes a new file and refuses to overwrite.
//
// Pure/offline — no model download, no network. Uses os.tmpdir() so nothing
// touches real data.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/core
// Or directly:
//   node core/scripts/verify.mjs

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, exclusiveCreateFile, validateDataRelativePath, makeContext, loadVortexConfig } from "@vortex-os/core";

let failed = false;
const log = (...a) => console.log("[verify-core]", ...a);
const fail = (...a) => {
  console.error("[verify-core] FAIL —", ...a);
  failed = true;
};

// ---------- 1) validateDataRelativePath — rejections ----------
{
  const dataDir = resolve("/instance/data");
  const rejects = [
    ["", "empty string"],
    [".", "dot"],
    ["..", "parent ref"],
    ["../escape.md", "leading traversal"],
    ["topic/../../escape.md", "embedded traversal"],
    ["a/b/../../../escape.md", "deep traversal escaping root"],
    ["/etc/passwd", "absolute posix"],
    ["C:/Windows/system32/x.md", "drive-qualified windows"],
    ["c:relative.md", "drive-qualified relative"],
    ["/leading-sep.md", "leading separator"],
    ["foo\u0000bar.md", "NUL control char"],
    ["foo\u0007bell.md", "BEL control char"],
    ["worklog/2026-05-31.md", "system-meta dir worklog"],
    ["decision-log/x.md", "system-meta dir decision-log"],
    ["runbooks/x.md", "system-meta dir runbooks"],
    ["hubs/_HUB-x.md", "system-meta dir hubs"],
    ["_memory/x.md", "system-meta dir _memory"],
    ["_templates/x.md", "system-meta dir _templates"],
    ["_proactive-curator/declined.json", "system-meta dir _proactive-curator"],
    [".vortex/ownership.json", "framework-metadata carve-out .vortex"],
    [".vortex/backups/x.md", "framework-metadata carve-out .vortex (nested)"],
    ["_anything/x.md", "leading-underscore reserved dir"],
    ["topic//double.md", "empty segment (double slash)"],
    ["topic/./x.md", "dot segment mid-path"],
    ["onlyafolder/", "trailing separator → empty filename"],
  ];
  let allRejected = true;
  for (const [rel, why] of rejects) {
    let threw = false;
    try {
      validateDataRelativePath(dataDir, rel);
    } catch {
      threw = true;
    }
    if (!threw) {
      fail(`validateDataRelativePath should REJECT (${why}): ${JSON.stringify(rel)}`);
      allRejected = false;
    }
  }
  if (allRejected) {
    log(`validateDataRelativePath rejects traversal/absolute/drive/control/system-meta/_* (${rejects.length} cases) OK`);
  }

  // Backslash form of traversal is normalized then rejected too.
  let bsThrew = false;
  try {
    validateDataRelativePath(dataDir, "topic\\..\\..\\escape.md");
  } catch {
    bsThrew = true;
  }
  if (!bsThrew) fail(`validateDataRelativePath should REJECT backslash traversal`);
  else log(`validateDataRelativePath rejects backslash-normalized traversal OK`);

  // A sibling-prefix path must NOT be accepted as "inside" data/.
  // resolve("/instance/data", "../data-evil/x.md") → /instance/data-evil/x.md
  // — but that needs a leading traversal, already rejected. Assert the
  // path.relative containment by constructing a case that only string-prefix
  // would miss: there is no non-traversal way to land in data-evil, so the
  // traversal rejection above is the guard. (Documented; nothing to assert.)
}

// ---------- 2) validateDataRelativePath — acceptances ----------
{
  const dataDir = resolve("/instance/data");
  const accepts = [
    "note.md",
    "projects/vortex/design.md",
    "Notes/Topics/vortex-framework/proposer-design.md",
    "topic/sub/deep/file.md",
    "with spaces/in path.md",
    "한글경로/문서.md",
  ];
  let allOk = true;
  for (const rel of accepts) {
    try {
      const abs = validateDataRelativePath(dataDir, rel);
      const expected = resolve(dataDir, rel.replace(/\\/g, "/"));
      if (abs !== expected) {
        fail(`validateDataRelativePath returned ${abs}, expected ${expected} for ${rel}`);
        allOk = false;
      }
    } catch (e) {
      fail(`validateDataRelativePath should ACCEPT ${JSON.stringify(rel)}, threw: ${e.message}`);
      allOk = false;
    }
  }
  // Backslash input normalizes to the same absolute path as the slash form.
  const bs = validateDataRelativePath(dataDir, "projects\\vortex\\design.md");
  const fwd = validateDataRelativePath(dataDir, "projects/vortex/design.md");
  if (bs !== fwd) {
    fail(`validateDataRelativePath backslash/slash normalization mismatch: ${bs} vs ${fwd}`);
    allOk = false;
  }
  if (allOk) log(`validateDataRelativePath accepts legitimate data-relative paths (incl. backslash normalize) OK`);
}

// ---------- 3) exclusiveCreateFile — create + refuse overwrite ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "vortex-core-safefs-"));
  try {
    const dataDir = join(tmp, "data");
    // validateDataRelativePath resolves under a real dir; create the dir tree.
    const abs = validateDataRelativePath(dataDir, "topic/new-doc.md");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dataDir, "topic"), { recursive: true });

    await exclusiveCreateFile(abs, "first body\n");
    if (!existsSync(abs)) {
      fail(`exclusiveCreateFile did not write the file at ${abs}`);
    } else {
      const body = await readFile(abs, "utf8");
      if (body !== "first body\n") fail(`exclusiveCreateFile wrong content: ${JSON.stringify(body)}`);
      else log(`exclusiveCreateFile creates a new file OK`);
    }

    // Second create on the same path must throw "refusing to overwrite"
    // and must NOT change the existing content.
    let threw = false;
    let message = "";
    try {
      await exclusiveCreateFile(abs, "SHOULD NOT LAND\n");
    } catch (e) {
      threw = true;
      message = e.message;
    }
    const after = await readFile(abs, "utf8");
    if (!threw) {
      fail(`exclusiveCreateFile should THROW on existing file (refusing to overwrite)`);
    } else if (!/refus/i.test(message)) {
      fail(`exclusiveCreateFile overwrite error should mention "refusing", got: ${message}`);
    } else if (after !== "first body\n") {
      fail(`exclusiveCreateFile overwrote existing content (data loss): ${JSON.stringify(after)}`);
    } else {
      log(`exclusiveCreateFile refuses to overwrite (existing content preserved) OK`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 4) atomicWriteFile — create, overwrite, no temp left behind ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "vortex-core-atomic-"));
  try {
    const { readdir } = await import("node:fs/promises");
    const target = join(tmp, "atomic.txt");
    await atomicWriteFile(target, "first\n");
    const first = await readFile(target, "utf8");
    await atomicWriteFile(target, "second (overwrites)\n");
    const second = await readFile(target, "utf8");
    const leftovers = (await readdir(tmp)).filter((n) => n.includes(".tmp-"));
    if (first !== "first\n") fail(`atomicWriteFile first write wrong content: ${JSON.stringify(first)}`);
    else if (second !== "second (overwrites)\n") fail(`atomicWriteFile overwrite wrong content: ${JSON.stringify(second)}`);
    else if (leftovers.length !== 0) fail(`atomicWriteFile left temp file(s) behind: ${leftovers.join(", ")}`);
    else log(`atomicWriteFile creates, overwrites in place, leaves no temp file OK`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 5) loadVortexConfig — updates.check merge + validation ----------
{
  const tmp = await mkdtemp(join(tmpdir(), "vortex-core-config-"));
  try {
    const ctx = makeContext(tmp);
    const agentDir = join(tmp, ".agent");
    await mkdir(agentDir, { recursive: true });
    const cfgPath = join(agentDir, "vortex.json");

    if (loadVortexConfig(ctx).updates.check !== "session") {
      fail("loadVortexConfig: default (no file) updates.check should be 'session'");
    }
    await writeFile(cfgPath, JSON.stringify({ updates: { check: "off" } }), "utf8");
    if (loadVortexConfig(ctx).updates.check !== "off") fail("loadVortexConfig: 'off' should disable");
    await writeFile(cfgPath, JSON.stringify({ updates: { check: " OFF " } }), "utf8");
    if (loadVortexConfig(ctx).updates.check !== "off") fail("loadVortexConfig: ' OFF ' (case/whitespace) should normalize to disabled");
    await writeFile(cfgPath, JSON.stringify({ updates: { check: "session" } }), "utf8");
    if (loadVortexConfig(ctx).updates.check !== "session") fail("loadVortexConfig: explicit 'session' should stay on");
    // FAIL CLOSED: an explicit but unrecognized value disables (never silently keep phoning home).
    await writeFile(cfgPath, JSON.stringify({ updates: { check: "banana" } }), "utf8");
    if (loadVortexConfig(ctx).updates.check !== "off") fail("loadVortexConfig: unrecognized explicit check should FAIL CLOSED to 'off'");
    await writeFile(cfgPath, JSON.stringify({ updates: { check: 123 } }), "utf8");
    if (loadVortexConfig(ctx).updates.check !== "off") fail("loadVortexConfig: non-string explicit check should FAIL CLOSED to 'off'");
    // A malformed `updates` SHAPE (not an object) is not an opt-out → default on.
    await writeFile(cfgPath, JSON.stringify({ updates: "nope" }), "utf8");
    if (loadVortexConfig(ctx).updates.check !== "session") fail("loadVortexConfig: non-object updates should default to 'session'");
    // An unrelated field still merges alongside the updates default.
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { worklog: false } }), "utf8");
    const c = loadVortexConfig(ctx);
    if (c.autoRecord.worklog !== false || c.updates.check !== "session") {
      fail("loadVortexConfig: autoRecord merge + updates default should coexist");
    } else {
      log("loadVortexConfig updates.check OK (default session; off/normalized honored; explicit-unknown → fail-closed off; non-object → session)");
    }

    // ---- archive sync options (0.13.0) ----
    // Defaults (no file → already covered above; empty file):
    await writeFile(cfgPath, JSON.stringify({}), "utf8");
    {
      const d = loadVortexConfig(ctx);
      if (d.autoRecord.archiveCommit !== true) fail("archiveCommit default should be true");
      if (d.autoRecord.archiveAtEnd !== true) fail("archiveAtEnd default should be true");
      if (d.autoRecord.archiveRawRetentionDays !== 30) fail("archiveRawRetentionDays default should be 30");
      if (d.sync.autoPush !== false) fail("sync.autoPush default should be false");
    }
    // Fail-closed booleans: any non-true explicit value disables.
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { archiveCommit: "yes", archiveAtEnd: 0 } }), "utf8");
    {
      const d = loadVortexConfig(ctx);
      if (d.autoRecord.archiveCommit !== false) fail("archiveCommit 'yes' should FAIL CLOSED to false");
      if (d.autoRecord.archiveAtEnd !== false) fail("archiveAtEnd 0 should FAIL CLOSED to false");
    }
    // coachMetrics (0.16.0): default on; fail-closed to off on any non-true value.
    await writeFile(cfgPath, JSON.stringify({}), "utf8");
    if (loadVortexConfig(ctx).autoRecord.coachMetrics !== true) fail("coachMetrics default should be true");
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { coachMetrics: false } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.coachMetrics !== false) fail("coachMetrics false should disable");
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { coachMetrics: "yes" } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.coachMetrics !== false) fail("coachMetrics 'yes' should FAIL CLOSED to false");
    log("coachMetrics OK (default on; false off; non-true fail-closed)");

    // Retention: number honored (floored), 0 = off, false = off (deletion is the
    // risky side — a boolean opt-out must not fall back to the deleting default),
    // junk → default.
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { archiveRawRetentionDays: 7.9 } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.archiveRawRetentionDays !== 7) fail("archiveRawRetentionDays 7.9 should floor to 7");
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { archiveRawRetentionDays: 0 } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.archiveRawRetentionDays !== 0) fail("archiveRawRetentionDays 0 should disable (stay 0)");
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { archiveRawRetentionDays: false } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.archiveRawRetentionDays !== 0) fail("archiveRawRetentionDays false should map to 0 (off), not the deleting default");
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { archiveRawRetentionDays: "soon" } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.archiveRawRetentionDays !== 30) fail("archiveRawRetentionDays junk should fall back to 30");
    await writeFile(cfgPath, JSON.stringify({ autoRecord: { archiveRawRetentionDays: -3 } }), "utf8");
    if (loadVortexConfig(ctx).autoRecord.archiveRawRetentionDays !== 30) fail("archiveRawRetentionDays negative should fall back to 30");
    // autoPush: ONLY explicit true enables; junk/strings/non-object sync stay off.
    await writeFile(cfgPath, JSON.stringify({ sync: { autoPush: true } }), "utf8");
    if (loadVortexConfig(ctx).sync.autoPush !== true) fail("sync.autoPush true should enable");
    await writeFile(cfgPath, JSON.stringify({ sync: { autoPush: "true" } }), "utf8");
    if (loadVortexConfig(ctx).sync.autoPush !== false) fail("sync.autoPush 'true' (string) should FAIL CLOSED to false");
    await writeFile(cfgPath, JSON.stringify({ sync: [] }), "utf8");
    if (loadVortexConfig(ctx).sync.autoPush !== false) fail("sync as array should FAIL CLOSED to autoPush false");
    log("loadVortexConfig archive-sync options OK (defaults on/30/push-off; fail-closed booleans; retention floor/0/false/junk; autoPush only true)");
    // secrets.trackInGit: default off; ONLY explicit true opts in.
    await writeFile(cfgPath, JSON.stringify({}), "utf8");
    if (loadVortexConfig(ctx).secrets.trackInGit !== false) fail("secrets.trackInGit should default to false");
    await writeFile(cfgPath, JSON.stringify({ secrets: { trackInGit: true } }), "utf8");
    if (loadVortexConfig(ctx).secrets.trackInGit !== true) fail("secrets.trackInGit true should opt in");
    await writeFile(cfgPath, JSON.stringify({ secrets: { trackInGit: "yes" } }), "utf8");
    if (loadVortexConfig(ctx).secrets.trackInGit !== false) fail("secrets.trackInGit 'yes' (string) should FAIL CLOSED to false");
    await writeFile(cfgPath, JSON.stringify({ secrets: [] }), "utf8");
    if (loadVortexConfig(ctx).secrets.trackInGit !== false) fail("secrets as array should FAIL CLOSED to false");
    log("loadVortexConfig secrets.trackInGit OK (default off; only explicit true)");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// ---------- 6) no stray control bytes in source — regexes/fixtures that need a
// control char MUST use \uXXXX escape notation, never a literal byte. A literal
// control byte (e.g. a NUL in a regex char class or a test fixture) makes the
// source file "binary" to git/grep/editors and recurs silently. This guard
// fails verify the moment one is introduced under core/src or core/scripts. ----
{
  const here = dirname(fileURLToPath(import.meta.url)); // core/scripts
  const roots = [join(here, "..", "src"), here];
  const offenders = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "dist") continue;
        await walk(p);
      } else if (/\.(ts|mjs|js)$/.test(e.name)) {
        const buf = await readFile(p);
        for (let i = 0; i < buf.length; i++) {
          const x = buf[i];
          if (x < 32 && x !== 9 && x !== 10 && x !== 13) {
            offenders.push(`${p} @ byte ${i}`);
            break;
          }
        }
      }
    }
  }
  for (const r of roots) await walk(r);
  if (offenders.length > 0) {
    fail(`stray control byte(s) in source — use \\uXXXX escapes, not literal control bytes: ${offenders.join("; ")}`);
  } else {
    log("no stray control bytes in core source (control chars written as \\uXXXX, not literal bytes) OK");
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
