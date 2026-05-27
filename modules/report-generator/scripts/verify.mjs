// Verify report-generator: render a markdown source at each privacy target,
// assert document-level visibility, section stripping, template application.

import { renderHtml, DEFAULT_TEMPLATE } from "@vortex-os/report-generator";

let failed = false;
const log = (...a) => console.log("[verify-report-generator]", ...a);
const fail = (...a) => {
  console.error("[verify-report-generator] FAIL —", ...a);
  failed = true;
};

// a) Internal document — visible at internal + personal, hidden at public.
// Section markers use the framework's vortex:privacy syntax (filter.ts).
const internalDoc =
  "---\ntitle: Sample\nprivacy: internal\n---\n\n# Hello\n\nPublic line.\n\n<!-- vortex:privacy personal -->\nPersonal section.\n<!-- /vortex:privacy -->\n\nMore public content.\n";

const atPublic = await renderHtml(internalDoc, { targetPrivacy: "public" });
const atInternal = await renderHtml(internalDoc, { targetPrivacy: "internal" });
const atPersonal = await renderHtml(internalDoc, { targetPrivacy: "personal" });

if (atPublic.visible !== false) {
  fail(`internal doc should NOT be visible at public, got visible=${atPublic.visible}`);
} else if (atPublic.html !== "") {
  fail(`internal doc at public should return empty html, got len=${atPublic.html.length}`);
} else if (!atPublic.warnings.some((w) => w.kind === "document-not-visible")) {
  fail(`internal doc at public should warn document-not-visible, got ${JSON.stringify(atPublic.warnings)}`);
} else {
  log(`internal-at-public OK (not visible + warning emitted)`);
}

if (!atInternal.visible || !atInternal.html.includes("Hello")) {
  fail(`internal doc at internal expected visible + body, got html len=${atInternal.html.length}`);
} else if (atInternal.html.includes("Personal section")) {
  fail(`internal doc at internal should strip personal-only section, but Personal section leaked`);
} else {
  log(`internal-at-internal OK (visible, personal section stripped)`);
}

if (!atPersonal.visible || !atPersonal.html.includes("Personal section")) {
  fail(`internal doc at personal expected visible + personal section kept, got ${JSON.stringify({visible: atPersonal.visible, has: atPersonal.html.includes("Personal section")})}`);
} else {
  log(`internal-at-personal OK (visible, personal section retained)`);
}

// b) Title injection — template title comes from option > frontmatter > "".
const titledHtml = (
  await renderHtml("---\ntitle: FromFrontmatter\nprivacy: public\n---\n# Body\n", {
    targetPrivacy: "public",
  })
).html;
if (!titledHtml.includes("FromFrontmatter")) {
  fail(`frontmatter title should appear in HTML, got: ${titledHtml.slice(0, 120)}`);
} else {
  log(`title-from-frontmatter OK`);
}

const overrideHtml = (
  await renderHtml("---\ntitle: FromFrontmatter\nprivacy: public\n---\n# Body\n", {
    targetPrivacy: "public",
    title: "OptionWins",
  })
).html;
if (!overrideHtml.includes("OptionWins") || overrideHtml.includes("FromFrontmatter")) {
  fail(`option title should override frontmatter, got: ${overrideHtml.slice(0, 120)}`);
} else {
  log(`title-option-override OK`);
}

// c) Default template applied when no template option passed.
if (!DEFAULT_TEMPLATE.includes("{{title}}") || !DEFAULT_TEMPLATE.includes("{{content}}")) {
  fail(`DEFAULT_TEMPLATE missing placeholders`);
} else {
  log(`DEFAULT_TEMPLATE OK (has {{title}} + {{content}})`);
}

if (failed) {
  console.error("[verify-report-generator] FAILED");
  process.exit(1);
}
log("ALL CHECKS PASSED");
