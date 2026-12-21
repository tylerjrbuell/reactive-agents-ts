// Run: bun run repo test packages/testing/tests/gate/registry.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverScenarios } from "../../src/gate/registry.js";

describe("gate scenario registry", () => {
  let tempDir: string | undefined;
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("discovers repo scenarios anchored to REPO_ROOT, sorted by id", async () => {
    const scenarios = await discoverScenarios();
    expect(scenarios.length).toBeGreaterThan(0);
    const ids = scenarios.map((s) => s.id);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
  }, 15000);

  it("discovers scenarios from an explicit directory without polluting the default cache", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "gate-registry-"));
    writeFileSync(
      join(tempDir, "cf-test-custom.ts"),
      `export const scenario = {
  id: "cf-test-custom",
  targetedWeakness: "test",
  closingCommit: "0000000",
  description: "custom test scenario",
  config: { name: "cf-test-custom", task: "hi", testTurns: [{ text: "ok" }] },
};
`,
    );

    const custom = await discoverScenarios(tempDir);
    expect(custom.map((s) => s.id)).toEqual(["cf-test-custom"]);

    const repoScenarios = await discoverScenarios();
    expect(repoScenarios.some((s) => s.id === "cf-test-custom")).toBe(false);
    expect(repoScenarios.length).toBeGreaterThan(0);
  }, 15000);
});
