import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["index.ts"],
  format: ["esm"],
  dts: {
    resolve: true,
  },
  sourcemap: true,
  outDir: "dist",
  noExternal: [/^@vortex-os\//],
  clean: true,
  tsconfig: "tsconfig.json",
});
