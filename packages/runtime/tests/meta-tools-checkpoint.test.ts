// Run: bun run repo test packages/runtime/tests/meta-tools-checkpoint.test.ts
//
// Pin: `.withMetaTools({ checkpoint: true })` reaches the kernel's meta-tools
// config. Before this, the kernel schema had `checkpoint` but the builder's
// MetaToolsConfig had no field and runtime-construction never forwarded it.
// Unset stays unset (opt-in, no default change).
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { asBuilderState } from "../src/builder/withers/_state.js";
import { buildBaseRuntimeAndEngine } from "../src/builder/build-effect/runtime-construction.js";
import { MetaToolsConfigSchema } from "../src/agent-config.js";
import { Schema } from "effect";

const kernelMetaToolsOf = async (
  configure: (b: ReturnType<typeof ReactiveAgents.create>) => unknown,
) => {
  const builder = ReactiveAgents.create().withProvider("test").withTools();
  configure(builder);
  const { kernelMetaTools } = await Effect.runPromise(
    buildBaseRuntimeAndEngine({
      agentId: "checkpoint-pin",
      composedSystemPrompt: undefined,
      state: { ...asBuilderState(builder), _approvalPolicy: undefined },
    }),
  );
  return kernelMetaTools;
};

describe("withMetaTools({ checkpoint }) reaches the kernel config", () => {
  it("forwards checkpoint: true", async () => {
    const mt = await kernelMetaToolsOf((b) => b.withMetaTools({ checkpoint: true, recall: true }));
    expect(mt?.checkpoint).toBe(true);
  });

  it("leaves checkpoint unset when not configured", async () => {
    const mt = await kernelMetaToolsOf(() => undefined);
    expect(mt?.checkpoint).toBeUndefined();
    const explicit = await kernelMetaToolsOf((b) => b.withMetaTools({ recall: true }));
    expect(explicit?.checkpoint).toBeUndefined();
  });

  it("agent-config schema keeps the checkpoint field", () => {
    const decoded = Schema.decodeUnknownSync(MetaToolsConfigSchema)({ checkpoint: true });
    expect(decoded.checkpoint).toBe(true);
  });
});
