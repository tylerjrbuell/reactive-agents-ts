// Run: bun run repo test packages/runtime/tests/optional-observe-peer.test.ts
import { describe, it, expect, afterEach } from "bun:test";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ReactiveAgents } from "../src/index.js";
import { _setObserveLoaderForTesting } from "../src/builder/withers/model-reliability.js";

const makeMissingObserveError = (): Error => {
  const err = new Error("Cannot find package '@reactive-agents/observe'");
  (err as Error & { code?: string }).code = "ERR_MODULE_NOT_FOUND";
  return err;
};

describe("optional @reactive-agents/observe peer boundary", () => {
  afterEach(() => {
    _setObserveLoaderForTesting(null);
  });

  it("surfaces an actionable install message when .withOpenInference() is used without @reactive-agents/observe", async () => {
    _setObserveLoaderForTesting(() => Promise.reject(makeMissingObserveError()));

    const err = await ReactiveAgents.create()
      .withName("missing-observe")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withOpenInference()
      .buildEffect()
      .pipe(Effect.flip, Effect.runPromise);

    expect(err.message).toContain("Install @reactive-agents/observe");
    expect(err.message).toContain(".withOpenInference()");
  }, 15000);

  it("loads @reactive-agents/observe cleanly when installed", async () => {
    const agent = await ReactiveAgents.create()
      .withName("present-observe")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withOpenInference()
      .build();
    try {
      const result = await agent.run("hello");
      expect(result.success).toBe(true);
    } finally {
      await agent.dispose();
    }
  }, 15000);

  it("runtime and umbrella manifests keep @reactive-agents/observe as optional peer, never a required dependency", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    for (const rel of ["packages/runtime/package.json", "packages/reactive-agents/package.json"]) {
      const pkg = JSON.parse(readFileSync(resolve(repoRoot, rel), "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
        devDependencies?: Record<string, string>;
      };

      expect(pkg.dependencies?.["@reactive-agents/observe"]).toBeUndefined();
      expect(pkg.optionalDependencies?.["@reactive-agents/observe"]).toBeUndefined();
      expect(pkg.peerDependencies?.["@reactive-agents/observe"]).toBeDefined();
      expect(pkg.peerDependenciesMeta?.["@reactive-agents/observe"]?.optional).toBe(true);
      expect(pkg.devDependencies?.["@reactive-agents/observe"]).toBeDefined();

      // Neither runtime nor umbrella should directly pull OTel or provider SDKs
      for (const dep of Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) })) {
        expect(dep.startsWith("@opentelemetry/")).toBe(false);
        expect(["@anthropic-ai/sdk", "openai", "@google/genai", "ollama"]).not.toContain(dep);
      }
    }
  }, 15000);
});
