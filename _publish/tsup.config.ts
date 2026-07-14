import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["index.ts"],
  format: ["esm"],
  // Explicit Node target so esbuild PRESERVES the `node:` import prefix.
  // Without it the default (older-node) target strips `node:` — shipped
  // 0.18.28 with `import("sqlite")` instead of `import("node:sqlite")`,
  // breaking source-map on every runtime while the repo-side plugin dist
  // (what the verify suite exercises) stayed correct.
  target: "node18",
  dts: {
    resolve: true,
  },
  sourcemap: true,
  outDir: "dist",
  // Inline the genuine framework workspaces that make up base — but NOT the
  // optional `memory-extended` add-on. The negative lookahead excludes it so
  // esbuild does not inline it (in tsup/esbuild, `noExternal` wins over
  // `external` when both match the same id, so the add-on must be left OUT of
  // `noExternal` rather than only added to `external`).
  noExternal: [/^@vortex-os\/(?!memory-extended)/],
  // Never inline the optional add-on or its heavy native deps. Base only
  // references the add-on through lazy `await import(...)` touchpoints in
  // `session-rituals`, which resolve at runtime ONLY when a user has installed
  // the add-on alongside base. Keeping these external leaves base's bundle with
  // a bare `import("@vortex-os/memory-extended")` and keeps the tarball small
  // and free of the sqlite/level/transformers code (and any stale add-on content).
  external: [
    "@vortex-os/memory-extended",
    "classic-level",
    "better-sqlite3",
    "@huggingface/transformers",
    "@modelcontextprotocol/sdk",
  ],
  clean: true,
  tsconfig: "tsconfig.json",
});
