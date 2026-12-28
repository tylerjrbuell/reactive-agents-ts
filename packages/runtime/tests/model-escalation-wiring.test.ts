// Run: bun test packages/runtime/tests/model-escalation-wiring.test.ts --timeout 30000
//
// Opt-in model escalation, runtime half: `.withReasoning({ modelEscalation })`
// reaches the kernel through the run envelope rail, and an escalated run's
// TrustReceipt carries the mapped `modelEscalation` fact. Every run-level case
// asserts the model on the ACTUAL LLM request (a capturing LLMService), not only
// the ledger or the receipt.
//
// RED-ON-CUT: drop `modelEscalation` from `buildRunEnvelopeFromConfig` and the
// trigger cases fail on request models; drop the receipt mapping in
// `deriveTaskOutcome` and the receipt cases fail.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/builder.js";
import { ModelOptionError } from "../src/errors.js";
import { buildRunEnvelopeFromConfig } from "../src/engine/run-envelope-config.js";
import { deriveTaskOutcome } from "../src/engine/finalize/derive-outcome.js";
import { modelEscalationFactOf } from "../src/engine/finalize/model-escalation-fact.js";
import { agentConfigToBuilderCalls } from "../src/builder/config-calls.js";
import { makeTaskResult } from "../src/testing/index.js";
import { defaultReactiveAgentsConfig, type ReactiveAgentsConfig } from "../src/types.js";

type Req = import("@reactive-agents/llm-provider").CompletionRequest;

const LOCAL = "local-m";
const STRONG = "strong-m";

const modelOf = (r: Req): string | undefined =>
  typeof r.model === "string" ? r.model : (r.model as { model?: string } | undefined)?.model;

function capturingLayer(captured: Req[], scenario: TestTurn[]): Layer.Layer<LLMService> {
  const base = TestLLMService(scenario);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (r) => {
        captured.push(r);
        return base.complete(r);
      },
      stream: (r) => {
        captured.push(r);
        return base.stream(r);
      },
    }),
  );
}

const cryptoTool = {
  tools: [
    {
      definition: {
        name: "crypto-price",
        description: "Get crypto prices",
        parameters: [{ name: "coins", type: "array" as const, description: "coin symbols", required: true }],
        riskLevel: "low" as const,
        timeoutMs: 5_000,
        requiresApproval: false,
        source: "function" as const,
      },
      handler: () => Effect.succeed("BTC: 100"),
    },
  ],
};
const searchTool = {
  tools: [
    {
      definition: {
        name: "web-search",
        description: "Search the web",
        parameters: [{ name: "query", type: "string" as const, description: "query", required: true }],
        riskLevel: "low" as const,
        timeoutMs: 5_000,
        requiresApproval: false,
        source: "function" as const,
      },
      handler: () => Effect.succeed("same result"),
    },
  ],
};

const goodCall = (id: string): TestTurn => ({ toolCall: { id, name: "crypto-price", args: { coins: ["BTC"] } } });
const sameSearch = (id: string): TestTurn => ({ toolCall: { id, name: "web-search", args: { query: "same" } } });

type EscalationConfig = NonNullable<NonNullable<Parameters<ReturnType<typeof ReactiveAgents.create>["withReasoning"]>[0]>["modelEscalation"]>;

async function runAgent(opts: {
  readonly escalation?: EscalationConfig;
  readonly turns: TestTurn[];
  readonly tool?: typeof cryptoTool | typeof searchTool;
  /** Turn the entropy sensor on (the entropy trigger reads its scores). */
  readonly entropy?: boolean;
}) {
  const captured: Req[] = [];
  const base = ReactiveAgents.create()
    .withName("model-escalation")
    .withProvider("test")
    .withModel(LOCAL);
  const agent = await (opts.entropy === true ? base.withReactiveIntelligence() : base)
    .withTools({
      ...(opts.tool ?? cryptoTool),
      allowedTools: [opts.tool === undefined ? "crypto-price" : "web-search"],
      disclosure: "all",
    })
    .withReasoning({
      defaultStrategy: "reactive",
      maxIterations: 10,
      ...(opts.escalation !== undefined ? { modelEscalation: opts.escalation } : {}),
    })
    .withReplayLLM(capturingLayer(captured, opts.turns))
    .build();
  try {
    const result = await agent.run("Get the BTC price");
    const ledger = (result.metadata as { runLedger?: ReadonlyArray<{ kind: string }> }).runLedger ?? [];
    return {
      result,
      wire: captured.map(modelOf),
      escalations: ledger.filter((e) => e.kind === "model-escalation"),
    };
  } finally {
    await agent.dispose();
  }
}

describe("model escalation wiring: option unset or healthy", () => {
  it("(1) option unset: every request stays on the local model, receipt has no modelEscalation key", async () => {
    const { result, wire, escalations } = await runAgent({ turns: [goodCall("c1"), { text: "FINAL ANSWER: BTC fetched." }] });
    expect(wire.length).toBeGreaterThan(0);
    expect(wire.every((m) => m === LOCAL)).toBe(true);
    expect(escalations).toEqual([]);
    expect(result.receipt).toBeDefined();
    expect("modelEscalation" in (result.receipt ?? {})).toBe(false);
  }, 30000);

  it("(2) option set and the run is healthy: stays local, no entry, no receipt key", async () => {
    const { result, wire, escalations } = await runAgent({
      escalation: { model: STRONG },
      turns: [goodCall("c1"), { text: "FINAL ANSWER: BTC fetched." }],
    });
    expect(wire.every((m) => m === LOCAL)).toBe(true);
    expect(escalations).toEqual([]);
    expect("modelEscalation" in (result.receipt ?? {})).toBe(false);
  }, 30000);
});

describe("model escalation wiring: distress escalates and the receipt says so", () => {
  it("(5) stalled turns: the request model switches, the run completes, the receipt carries the fact", async () => {
    const { result, wire, escalations } = await runAgent({
      escalation: { model: STRONG },
      tool: searchTool,
      turns: [
        sameSearch("s1"),
        sameSearch("s2"),
        sameSearch("s3"),
        { toolCall: { id: "s4", name: "web-search", args: { query: "btc price" } } },
        { text: "FINAL ANSWER: BTC price fetched." },
      ],
    });
    const switchIdx = wire.indexOf(STRONG);
    expect(switchIdx).toBeGreaterThan(0);
    expect(wire.slice(0, switchIdx).every((m) => m === LOCAL)).toBe(true);
    expect(wire.slice(switchIdx).length).toBeGreaterThan(0);
    expect(wire.slice(switchIdx).every((m) => m === STRONG)).toBe(true);
    expect(result.success).toBe(true);
    expect(escalations).toHaveLength(1);
    expect(result.receipt?.modelEscalation).toMatchObject({ fromModel: LOCAL, toModel: STRONG, reason: "stall" });
    expect(result.receipt?.modelEscalation?.iteration).toBeGreaterThanOrEqual(1);
  }, 30000);

  it("(3) entropy distress: a reading at the threshold escalates, later requests are on the strong model", async () => {
    // threshold 0: any entropy reading counts as diverging, so the trigger is the
    // sensor reading itself (no stall, no empty arguments in this script).
    const { result, wire, escalations } = await runAgent({
      escalation: { model: STRONG, entropyThreshold: 0 },
      entropy: true,
      turns: [goodCall("c1"), goodCall("c2"), { text: "FINAL ANSWER: BTC fetched." }],
    });
    expect(escalations).toHaveLength(1);
    expect(wire[0]).toBe(LOCAL);
    expect(wire.includes(STRONG)).toBe(true);
    expect(wire.slice(wire.indexOf(STRONG)).every((m) => m === STRONG)).toBe(true);
    expect(result.receipt?.modelEscalation).toMatchObject({ fromModel: LOCAL, toModel: STRONG, reason: "entropy" });
  }, 30000);

  it("(4) a repeating run (stall): the guard exit escalates first, later requests are on the strong model", async () => {
    const { result, wire, escalations } = await runAgent({
      escalation: { model: STRONG },
      tool: searchTool,
      turns: [
        sameSearch("a1"),
        sameSearch("a2"),
        sameSearch("a3"),
        { text: "FINAL ANSWER: broke the loop on the strong model." },
      ],
    });
    expect(escalations).toHaveLength(1);
    expect(wire[0]).toBe(LOCAL);
    expect(wire.includes(STRONG)).toBe(true);
    expect(wire.slice(wire.indexOf(STRONG)).every((m) => m === STRONG)).toBe(true);
    expect(result.receipt?.modelEscalation).toMatchObject({ fromModel: LOCAL, toModel: STRONG, reason: "stall" });
  }, 30000);
});

describe("model escalation wiring: bounds", () => {
  const abort = (): TestTurn[] => [
    sameSearch("c1"),
    sameSearch("c2"),
    sameSearch("c3"),
    sameSearch("c4"),
    sameSearch("c5"),
    sameSearch("c6"),
  ];

  it("(6) cap exhausted: one switch only, never back to the local model", async () => {
    const { wire, escalations } = await runAgent({ escalation: { model: STRONG }, tool: searchTool, turns: abort() });
    expect(escalations).toHaveLength(1);
    const switchIdx = wire.indexOf(STRONG);
    expect(switchIdx).toBeGreaterThan(0);
    expect(wire.slice(0, switchIdx).every((m) => m === LOCAL)).toBe(true);
    expect(wire.slice(switchIdx).length).toBeGreaterThan(0);
    expect(wire.slice(switchIdx).every((m) => m === STRONG)).toBe(true);
  }, 30000);

  it("(6) a target equal to the configured model never escalates", async () => {
    const { result, wire, escalations } = await runAgent({ escalation: { model: LOCAL }, tool: searchTool, turns: abort() });
    expect(escalations).toEqual([]);
    expect(wire.every((m) => m === LOCAL)).toBe(true);
    expect("modelEscalation" in (result.receipt ?? {})).toBe(false);
  }, 30000);

  it("(6) a blank target is rejected at the call with a clear error", () => {
    const b = ReactiveAgents.create();
    expect(() => b.withReasoning({ modelEscalation: { model: "   " } })).toThrow(ModelOptionError);
    expect(() => b.withReasoning({ modelEscalation: { model: "" } })).toThrow(/modelEscalation/);
  });
});

describe("model escalation wiring: config seams", () => {
  const baseConfig: ReactiveAgentsConfig = { ...defaultReactiveAgentsConfig("test-agent"), defaultModel: LOCAL, provider: "test" };

  it("the run envelope rail carries the option, and is absent when unset", () => {
    const set = buildRunEnvelopeFromConfig({
      ...baseConfig,
      reasoningOptions: { modelEscalation: { model: STRONG, entropyThreshold: 0.7 } },
    });
    expect(set.rails.modelEscalation).toEqual({ model: STRONG, entropyThreshold: 0.7 });
    const unset = buildRunEnvelopeFromConfig(baseConfig);
    expect("modelEscalation" in unset.rails).toBe(false);
  });

  it("toConfig serializes the option and the config replays it through withReasoning", async () => {
    const builder = ReactiveAgents.create()
      .withProvider("test")
      .withModel(LOCAL)
      .withReasoning({ modelEscalation: { model: STRONG, stallIterations: 3 } });
    const config = builder.toConfig();
    expect(config.reasoning?.modelEscalation).toEqual({ model: STRONG, stallIterations: 3 });
    const calls = agentConfigToBuilderCalls(config);
    const replay = calls.find((c) => c.method === "withReasoning");
    expect(JSON.stringify(replay?.args)).toContain(STRONG);
  });
});

describe("model escalation wiring: receipt mapping", () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    kind: "model-escalation",
    seq: 3,
    iteration: 2,
    fromModel: LOCAL,
    toModel: STRONG,
    reason: "stall",
    signal: { stalledIterations: 2, emptyArgsTurns: 0, lowDeltaCount: 0 },
    entropyScores: 0,
    ...over,
  });

  it("maps this run's escalation entry to the core fact", () => {
    expect(modelEscalationFactOf([{ kind: "tool-result" }, entry()])).toEqual({
      fromModel: LOCAL,
      toModel: STRONG,
      reason: "stall",
      iteration: 2,
    });
  });

  it("ignores a sub-agent's merged entry, an unknown reason and malformed rows", () => {
    expect(modelEscalationFactOf([entry({ pass: "sub-agent:kid" })])).toBeUndefined();
    expect(modelEscalationFactOf([entry({ reason: "vibes" })])).toBeUndefined();
    expect(modelEscalationFactOf([entry({ toModel: 7 })])).toBeUndefined();
    expect(modelEscalationFactOf(undefined)).toBeUndefined();
    expect(modelEscalationFactOf([])).toBeUndefined();
  });

  it("deriveTaskOutcome puts the fact on the receipt, and omits the key when there is no entry", () => {
    const withEntry = makeTaskResult({
      terminatedBy: "final_answer",
      success: true,
      output: "done",
      metadata: { runLedger: [entry()] as never },
    });
    expect(deriveTaskOutcome(withEntry, { task: "t", now: 1 }).receipt.modelEscalation).toEqual({
      fromModel: LOCAL,
      toModel: STRONG,
      reason: "stall",
      iteration: 2,
    });
    const without = makeTaskResult({ terminatedBy: "final_answer", success: true, output: "done" });
    expect("modelEscalation" in deriveTaskOutcome(without, { task: "t", now: 1 }).receipt).toBe(false);
  });
});
