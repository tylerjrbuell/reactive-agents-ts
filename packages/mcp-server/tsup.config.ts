import { defineConfig } from "tsup";

// The SDK stays external: consumers resolve their own copy (it carries the zod peer).
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: process.env.CLEAN === "true",
  splitting: false,
  sourcemap: true,
  external: [/^@modelcontextprotocol\//, /^@reactive-agents\//],
});
