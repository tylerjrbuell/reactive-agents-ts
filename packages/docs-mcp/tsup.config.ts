import { defineConfig } from "tsup";

// Entries: the library (`createDocsServer`, search), the `reactive-agents-docs-mcp` bin, and the
// content bundle. `bun scripts/build-content.ts` writes `generated/content.json` first; tsup turns it
// into `dist/content.js` (default export), which `loadBundledContent()` imports at run time. Keeping
// it a separate entry means the library and bin stay small and the content loads once.
export default defineConfig({
  entry: { index: "src/index.ts", cli: "src/cli.ts", content: "generated/content.json" },
  format: ["esm"],
  dts: { entry: { index: "src/index.ts" } },
  clean: process.env.CLEAN === "true",
  splitting: false,
  // Off: the content entry's map would add 3 MB of nothing to the tarball.
  sourcemap: false,
  external: [/^@modelcontextprotocol\//],
});
