// Extra docs/diagram pages the dashboard can serve from an INSTANCE folder (--pages-dir).
// Single source of truth — consumed by:
//   server.mjs  → /pages/<slug> routes + availability injected into /menu.js
//   menu.js     → drawer labels/icons (via the injected window.__vxPages, so the browser
//                 only ever sees pages that actually exist)
//   launch.mjs  → page-script syntax self-check list
// The pipeline docs (dev:true + any file present in dashboard/pages/) SHIP with the package
// as snapshots — every install sees the internal-structure pages (2026-08-13). An
// instance-authored copy in --pages-dir overrides the packaged snapshot per file (the
// author's live originals win). A page missing from BOTH places (e.g. release notes, an
// instance-authored document) is simply omitted and the menu hides the entry — nothing breaks.
export const EXTRA_PAGES = [
  { slug: "vortex-release-notes", file: "vortex-release-notes.html", icon: "📝", label: "릴리스 노트", dev: false },
  { slug: "vortex-session-lifecycle", file: "vortex-session-lifecycle.html", icon: "🔄", label: "세션 생애주기", dev: true },
  { slug: "vortex-transcript-flow", file: "vortex-transcript-flow.html", icon: "🧵", label: "대화 세션 처리 흐름", dev: true },
  { slug: "vortex-overall-flow", file: "vortex-overall-flow.html", icon: "🗺", label: "전체 구조 흐름", dev: true },
  { slug: "vortex-ontos-extraction-flow", file: "vortex-ontos-extraction-flow.html", icon: "⚙", label: "온톨로지 추출 흐름", dev: true },
  { slug: "vortex-ontos-extraction-tiers", file: "vortex-ontos-extraction-tiers.html", icon: "🪜", label: "추출 3단계 구조", dev: true },
  { slug: "vortex-coach-flow", file: "vortex-coach-flow.html", icon: "🎯", label: "첫걸음 코치 흐름", dev: true },
];
