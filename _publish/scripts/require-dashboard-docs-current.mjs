// Release gate: refuse to publish when the SHIPPED dashboard documentation has
// drifted from the code it describes.
//
// Born from a real miss found by the owner at publish time (2026-08-24): the concept
// guide had said "점(객체) 6종 / 선(관계) 11종" since ontos 0.4.0 added a 7th object
// type and three more relations — two releases shipped with a guide that contradicted
// the running system, and nothing noticed because the existing docs gate only checks
// the package README's version stamp. Seven dashboard doc files ship inside this
// package, so they are published documentation and get published-documentation rules.
//
// Two checks, deliberately different in kind:
//
//   1. VOCABULARY CONSISTENCY — mechanical, no judgement. The concept guide states
//      counts and lists every object type and relation by name; ontos exports the same
//      lists as the source of truth. A mismatch is a fact, so it is compared rather
//      than reviewed. This is the check that would have caught the real drift.
//
//   2. VERSION STAMP — forces a deliberate read of the guide each release, the same
//      reasoning as require-docs-current.mjs for the README: judging free-text prose
//      "fresh" is brittle, while a stamp is unambiguous. Only the concept guide is
//      stamped, not all seven pages — the others are pipeline diagrams that change
//      rarely, and demanding seven bumps per release would train the author to bump
//      without reading, which is the failure this gate exists to prevent.
//
// The vocabulary lists are read from ontos SOURCE, not its build output, so this gate
// never depends on a sibling package having been built first.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const guidePath = repoRoot + "dashboard/concepts.html";
const vocabPath = repoRoot + "modules/ontos/src/enrich/domain-range.ts";

const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;
const problems = [];

if (!existsSync(guidePath)) {
  console.error("[dashboard-docs-gate] dashboard/concepts.html is missing — it ships in this package.");
  process.exit(1);
}
const guide = readFileSync(guidePath, "utf8");

// ── 1. version stamp ────────────────────────────────────────────────────────
const stamp = guide.match(/<!--\s*docs-version:\s*([0-9][0-9A-Za-z.+-]*)\s*-->/);
if (!stamp) {
  problems.push(
    'concepts.html has no version stamp. Add one near the top:\n' +
      '      <!-- docs-version: ' + version + " -->",
  );
} else if (stamp[1] !== version) {
  problems.push(
    "concepts.html stamp says " + stamp[1] + " but this release is " + version +
      ".\n      Read the guide, fix what the release changed, then bump the stamp.",
  );
}

// ── 2. vocabulary consistency ───────────────────────────────────────────────
// Read the two exported arrays out of the ontos source. A missing file is a hard
// failure rather than a skip: silently skipping is how the drift returned.
if (!existsSync(vocabPath)) {
  problems.push("cannot read the vocabulary source (" + vocabPath + ") — the consistency check could not run.");
} else {
  const src = readFileSync(vocabPath, "utf8");
  const listOf = (name) => {
    const m = src.match(new RegExp("export const " + name + "\\b[^=]*=\\s*\\[([^\\]]*)\\]"));
    if (!m) return null;
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  };
  const objectTypes = listOf("OBJECT_TYPES");
  const relationTypes = listOf("RELATION_TYPES");

  if (!objectTypes || !relationTypes) {
    problems.push("could not parse OBJECT_TYPES / RELATION_TYPES out of the ontos source — the gate needs updating.");
  } else {
    // stated counts
    for (const [label, list, re] of [
      ["object", objectTypes, /점\(객체\)\s*(\d+)\s*종/],
      ["relation", relationTypes, /선\(관계\)\s*(\d+)\s*종/],
    ]) {
      const m = guide.match(re);
      if (!m) problems.push("concepts.html no longer states the " + label + " count (heading pattern changed?).");
      else if (Number(m[1]) !== list.length) {
        problems.push(
          "concepts.html says " + m[1] + " " + label + " types, the vocabulary has " + list.length + ".",
        );
      }
    }
    // every name present
    const missingObj = objectTypes.filter((t) => !guide.includes("<code>" + t + "</code>"));
    const missingRel = relationTypes.filter((t) => !guide.includes("<code>" + t + "</code>"));
    if (missingObj.length) problems.push("object types absent from concepts.html: " + missingObj.join(", "));
    if (missingRel.length) problems.push("relations absent from concepts.html: " + missingRel.join(", "));
  }
}

if (problems.length) {
  console.error("[dashboard-docs-gate] the shipped dashboard docs are out of date:");
  for (const p of problems) console.error("    - " + p);
  console.error("[dashboard-docs-gate] these files ship inside the package, so they are published docs.");
  process.exit(1);
}

console.log("[dashboard-docs-gate] concepts.html stamp matches " + version + "; vocabulary tables agree with ontos.");
