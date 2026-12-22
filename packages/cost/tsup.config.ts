import { defineConfig } from "tsup";
import baseConfig from "../../tsup.config.base.js";

// Two entries: the package API and the `./testing` subpath (the reusable
// BudgetStore contract suite; uses bun:test, so never part of the main entry).
export default defineConfig({
  ...baseConfig,
  external: [...(baseConfig.external ?? []), "bun:test"],
  entry: {
    index: "src/index.ts",
    "testing/index": "src/testing/index.ts",
  },
});
