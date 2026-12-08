// Run: bun run repo test packages/runtime/tests/meta-tools-find-pulse-config.test.ts
//
// Pin: `.withMetaTools({ findConfig, pulseConfig })` values reach the kernel's
// meta-tools config (next to recallConfig). Before this, the kernel schema
// carried them but runtime-construction never forwarded them. The kernel
// pulseConfig is a pick of includeBehavior + includeControllerDecisions;
// useLLMRecommendation has no kernel counterpart and is dropped.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { asBuilderState } from "../src/builder/withers/_state.js";
import { buildBaseRuntimeAndEngine } from "../src/builder/build-effect/runtime-construction.js";

const kernelMetaToolsOf = async (
  configure: (b: ReturnType<typeof ReactiveAgents.create>) => unknown,
) => {
  const builder = ReactiveAgents.create().withProvider("test").withTools();
  configure(builder);
  const { kernelMetaTools } = await Effect.runPromise(
    buildBaseRuntimeAndEngine({
      agentId: "find-pulse-pin",
      composedSystemPrompt: undefined,
      state: { ...asBuilderState(builder), _approvalPolicy: undefined },
    }),
  );
  return kernelMetaTools;
};

describe("withMetaTools({ findConfig, pulseConfig }) reach the kernel config", () => {
  it("forwards non-default findConfig", async () => {
    const mt = await kernelMetaToolsOf((b) =>
      b.withMetaTools({
        find: true,
        findConfig: { autoStoreThreshold: 123, minRagScore: 0.77, webFallback: false, preferredScope: "web" },
      }),
    );
    expect(mt?.findConfig).toEqual({
      autoStoreThreshold: 123,
      minRagScore: 0.77,
      webFallback: false,
      preferredScope: "web",
    });
  });

  it("forwards pulseConfig picks and drops useLLMRecommendation", async () => {
    const mt = await kernelMetaToolsOf((b) =>
      b.withMetaTools({
        pulse: true,
        pulseConfig: { includeBehavior: false, includeControllerDecisions: false, useLLMRecommendation: true },
      }),
    );
    expect(mt?.pulseConfig).toEqual({ includeBehavior: false, includeControllerDecisions: false });
    expect(mt?.pulseConfig).not.toHaveProperty("useLLMRecommendation");
  });

  it("leaves both unset when not configured", async () => {
    const mt = await kernelMetaToolsOf((b) => b.withMetaTools({ find: true, pulse: true }));
    expect(mt?.findConfig).toBeUndefined();
    expect(mt?.pulseConfig).toBeUndefined();
  });
});
