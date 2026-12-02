// Run: bun test src/lib/font-token.test.ts --timeout 15000
//
// The machine-value font token is `--cortex-font-data`. `--cortex-font-mono` was never defined,
// so a `var(--cortex-font-mono)` fell back to the inherited UI font.
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(svelte|css|ts)$/.test(name) && !name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

describe("Cortex font tokens", () => {
  it("defines --cortex-font-data", () => {
    expect(readFileSync(join(SRC, "app.css"), "utf8")).toContain("--cortex-font-data:");
  });

  it("no source references the undefined --cortex-font-mono", () => {
    const offenders = sourceFiles(SRC).filter((f) => readFileSync(f, "utf8").includes("--cortex-font-mono"));
    expect(offenders).toEqual([]);
  });
});
