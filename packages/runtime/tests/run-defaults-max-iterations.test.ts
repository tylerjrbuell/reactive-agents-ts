// Run: bun test packages/runtime/tests/run-defaults-max-iterations.test.ts --timeout 20000
//
// The default per-run iteration cap is defined once (`src/run-defaults.ts`).
// The engine config default, durable resume (builder/build/build-effect.ts),
// the event collectors and local learning all import it; restating the literal
// lets the defaults drift apart, so this pin fails on any restated `10`.

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DEFAULT_MAX_ITERATIONS } from "../src/run-defaults.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";

const SRC = join(import.meta.dir, "..", "src");

/** Production `.ts` files under src (tests and test fixtures excluded). */
const productionFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" || entry.name === "testing" ? [] : productionFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });

describe("maxIterations default is defined once", () => {
  it("defaultReactiveAgentsConfig uses the shared constant", () => {
    expect(defaultReactiveAgentsConfig("a").maxIterations).toBe(DEFAULT_MAX_ITERATIONS);
  });

  it("no production file restates the default as a literal", () => {
    const restated = new RegExp(`maxIterations\\s*(\\?\\?|:)\\s*${DEFAULT_MAX_ITERATIONS}\\b`);
    const offenders = productionFiles(SRC)
      .filter((file) => !file.endsWith("run-defaults.ts"))
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .flatMap((line, i) =>
            restated.test(line) && !line.trimStart().startsWith("*") && !line.trimStart().startsWith("//")
              ? [`${relative(SRC, file)}:${i + 1}`]
              : [],
          ),
      );
    expect(offenders).toEqual([]);
  });

  it("durable resume in build-effect.ts resolves through the shared constant", () => {
    const source = readFileSync(join(SRC, "builder", "build", "build-effect.ts"), "utf8");
    expect(source).toContain("state._maxIterations ?? DEFAULT_MAX_ITERATIONS");
  });
});
