import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { TestLLMService } from "@reactive-agents/llm-provider";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import {
  compactHistoryStage,
  DEFAULT_COMPACTION_TRIGGER_RATIO,
  messageLimitChars,
  MIN_COMPACTION_TRIGGER_RATIO,
  MIN_MESSAGE_CHARS,
} from "../../src/assembly/stages/compact-history.js";
import type { AssemblyCtx } from "../../src/assembly/assembly-ctx.js";
import { classifyTask } from "../../src/kernel/capabilities/comprehend/task-classification.js";
import {
  applyPlanBudgetClass,
  gatewayComplete,
  resolveOutputBudget,
  type BudgetClass,
} from "../../src/kernel/llm-gateway.js";
import {
  compileHarnessPlan,
  MAX_SCAFFOLDING,
  resolveScaffoldingPolicy,
  toGatewayBudgetClass,
  type HarnessPlan,
  type PlanBudgetClass,
} from "../../src/kernel/policy/harness-plan.js";
import { resolveTierProfile } from "../../src/kernel/policy/tier-profiles.js";

function makeCompactionCtx(overrides: {
  window?: number;
  outputBudget?: number;
  systemPrompt?: string;
  compactionTriggerRatio?: number;
  exchanges?: number;
  payloadChars?: number;
}): AssemblyCtx {
  const window = overrides.window ?? 2000;
  const outputBudget = overrides.outputBudget ?? 500;
  const payloadChars = overrides.payloadChars ?? 700;
  const exchanges = overrides.exchanges ?? 6;
  const systemPrompt = overrides.systemPrompt ?? "sys";

  const store = new ResultStore();
  let log = new EventLog().append({ kind: "goal", text: "Summarize findings." });
  const messages: AssemblyCtx["messages"] = [{ role: "user", content: "Summarize findings." }];

  for (let i = 0; i < exchanges; i++) {
    const callId = `call_${i}`;
    const text = `evidence-${i}-` + "x".repeat(payloadChars);
    const ref = store.put("search", text);
    log = log
      .append({ kind: "tool_called", tool: "search", callId, args: { i } })
      .append({ kind: "tool_result", callId, ref, shape: "result" });
    messages.push(
      { role: "assistant", content: `calling ${i}`, toolCalls: [{ id: callId, name: "search", arguments: { i } }] },
      { role: "tool_result", toolCallId: callId, toolName: "search", content: text },
    );
  }

  return {
    log,
    capability: resolveCapability({
      window,
      outputBudget,
      dialect: "native-fc",
      tier: "mid",
    }),
    store,
    persona: { system: systemPrompt },
    tools: { schemas: [] },
    ...(overrides.compactionTriggerRatio !== undefined
      ? { compactionTriggerRatio: overrides.compactionTriggerRatio }
      : {}),
    systemPrompt,
    messages,
    toolSchemas: [],
    trace: { stages: [], warnings: [] },
  };
}

describe("strategy policy actuation — compactionTriggerRatio", () => {
  it("keeps messageLimitChars and compactHistoryStage output identical at default 0.85 and honors explicit 1.0", () => {
    const ctxOmitted = makeCompactionCtx({});
    const ctxDefault = makeCompactionCtx({ compactionTriggerRatio: DEFAULT_COMPACTION_TRIGGER_RATIO });
    const ctxOne = makeCompactionCtx({ compactionTriggerRatio: 1.0 });

    expect(messageLimitChars(ctxDefault)).toBe(messageLimitChars(ctxOmitted));
    expect(messageLimitChars(ctxOne)).toBeGreaterThan(messageLimitChars(ctxOmitted));
    const resOmitted = compactHistoryStage(ctxOmitted);
    const resDefault = compactHistoryStage(ctxDefault);
    expect(resDefault.messages).toEqual(resOmitted.messages);
    expect(resDefault.trace.compaction).toEqual(resOmitted.trace.compaction);
  });

  it("triggers earlier compaction cleanly when compactionTriggerRatio = 0.6", () => {
    // rawLimit = (2000 - 500) * 4 - 3 = 5997 chars
    // default limit = floor(5997 * 0.85) = 5097 chars
    // thread size = ~6 * (10 + 711) = ~4326 chars (under 5097, over floor(5997 * 0.6) = 3598)
    const ctxDefault = makeCompactionCtx({ window: 2000, outputBudget: 500, exchanges: 6, payloadChars: 700 });
    const ctxEarly = makeCompactionCtx({
      window: 2000,
      outputBudget: 500,
      exchanges: 6,
      payloadChars: 700,
      compactionTriggerRatio: 0.6,
    });

    const rawLimit = (2000 - 500) * 4 - 3;
    expect(messageLimitChars(ctxDefault)).toBe(Math.floor(rawLimit * DEFAULT_COMPACTION_TRIGGER_RATIO));
    expect(messageLimitChars(ctxEarly)).toBe(Math.max(MIN_MESSAGE_CHARS, Math.floor(rawLimit * 0.6)));

    const defaultResult = compactHistoryStage(ctxDefault);
    const earlyResult = compactHistoryStage(ctxEarly);

    expect(defaultResult.trace.compaction).toBeUndefined();
    expect(earlyResult.trace.compaction).toBeDefined();
    expect(earlyResult.trace.compaction!.shrank).toBe(true);
    expect(earlyResult.trace.compaction!.droppedBlocks).toBeGreaterThan(0);
    expect(earlyResult.messages.length).toBeLessThan(defaultResult.messages.length);
  });

  it("clamps compactionTriggerRatio cleanly into [MIN_COMPACTION_TRIGGER_RATIO, 1.0]", () => {
    const rawLimit = (4000 - 500) * 4 - 3;
    const defaultLimit = Math.floor(rawLimit * DEFAULT_COMPACTION_TRIGGER_RATIO);
    expect(messageLimitChars(makeCompactionCtx({ window: 4000, outputBudget: 500, compactionTriggerRatio: 0.05 }))).toBe(
      Math.max(MIN_MESSAGE_CHARS, Math.floor(rawLimit * MIN_COMPACTION_TRIGGER_RATIO)),
    );
    expect(messageLimitChars(makeCompactionCtx({ window: 4000, outputBudget: 500, compactionTriggerRatio: 1.8 }))).toBe(
      rawLimit,
    );
    expect(messageLimitChars(makeCompactionCtx({ window: 4000, outputBudget: 500, compactionTriggerRatio: 0 }))).toBe(
      defaultLimit,
    );
    expect(messageLimitChars(makeCompactionCtx({ window: 4000, outputBudget: 500, compactionTriggerRatio: -0.5 }))).toBe(
      defaultLimit,
    );
    expect(
      messageLimitChars(makeCompactionCtx({ window: 4000, outputBudget: 500, compactionTriggerRatio: Number.NaN })),
    ).toBe(defaultLimit);

    const resolvedLow = resolveTierProfile("mid", { compactionTriggerRatio: 0.1 });
    expect(resolvedLow.contextEconomy.compactionTriggerRatio).toBe(MIN_COMPACTION_TRIGGER_RATIO);
  });
});

describe("strategy policy actuation — PlanBudgetClass -> BudgetClass bridge", () => {
  it("exhaustively maps lean -> terse, standard -> standard, generous -> generous", () => {
    const cases: readonly (readonly [PlanBudgetClass, BudgetClass])[] = [
      ["lean", "terse"],
      ["standard", "standard"],
      ["generous", "generous"],
    ];
    for (const [planClass, expected] of cases) {
      expect(toGatewayBudgetClass(planClass)).toBe(expected);
    }
  });

  it("applyPlanBudgetClass applies only when no explicit budgetClass or budgetTokens override exists", () => {
    const base = { purpose: "think" as const, tier: "mid" };
    expect(applyPlanBudgetClass(base, undefined)).toBe(base);
    expect(applyPlanBudgetClass(base, "terse").budgetClass).toBe("terse");

    const explicitClass = { purpose: "think" as const, tier: "mid", budgetClass: "generous" as const };
    expect(applyPlanBudgetClass(explicitClass, "terse")).toBe(explicitClass);

    const explicitTokens = { purpose: "think" as const, tier: "mid", budgetTokens: 1234 };
    expect(applyPlanBudgetClass(explicitTokens, "terse")).toBe(explicitTokens);
  });

  it("gatewayComplete forwards the mapped budgetClass from applyPlanBudgetClass", async () => {
    const seenMaxTokens: (number | undefined)[] = [];
    const baseLlm = TestLLMService([{ text: "ok" }, { text: "ok" }, { text: "ok" }]);
    const spyLlm: typeof baseLlm = {
      ...baseLlm,
      complete: (req) => {
        seenMaxTokens.push(req.maxTokens);
        return baseLlm.complete(req);
      },
    };

    const planLean = compileHarnessPlan({
      capability: { tier: "frontier" },
      horizon: "short",
      classification: classifyTask("What is 2 + 2?"),
    });
    expect(planLean.budget.budgetClass).toBe("lean");

    await Effect.runPromise(gatewayComplete(spyLlm, { purpose: "plan" }, { messages: [] }));
    await Effect.runPromise(
      gatewayComplete(
        spyLlm,
        applyPlanBudgetClass({ purpose: "plan" }, toGatewayBudgetClass(planLean.budget.budgetClass)),
        { messages: [] },
      ),
    );
    await Effect.runPromise(
      gatewayComplete(
        spyLlm,
        applyPlanBudgetClass(
          { purpose: "plan", budgetClass: "generous" },
          toGatewayBudgetClass(planLean.budget.budgetClass),
        ),
        { messages: [] },
      ),
    );

    expect(seenMaxTokens[0]).toBe(resolveOutputBudget({ purpose: "plan" }));
    expect(seenMaxTokens[1]).toBe(resolveOutputBudget({ purpose: "plan", budgetClass: "terse" }));
    expect(seenMaxTokens[2]).toBe(resolveOutputBudget({ purpose: "plan", budgetClass: "generous" }));
  });
});

describe("strategy policy actuation — resolveScaffoldingPolicy", () => {
  const makePlan = (scaffoldingLevel: number): HarnessPlan => ({
    ...compileHarnessPlan({
      capability: { tier: "mid" },
      horizon: "short",
      classification: classifyTask("Summarize the given text."),
    }),
    guard: { scaffoldingLevel },
  });

  it("maps scaffoldingLevel 0/1/2+ deterministically to minimal/standard/full", () => {
    const minimal = resolveScaffoldingPolicy(makePlan(0));
    expect(minimal.tier).toBe("minimal");
    expect(minimal.level).toBe(0);
    expect(minimal.extraGuidance).toBe(false);
    expect(minimal.strictLoopGuard).toBe(false);
    expect(Object.isFrozen(minimal)).toBe(true);

    const standard = resolveScaffoldingPolicy(makePlan(1));
    expect(standard.tier).toBe("standard");
    expect(standard.level).toBe(1);
    expect(standard.extraGuidance).toBe(true);
    expect(standard.strictLoopGuard).toBe(false);

    const full2 = resolveScaffoldingPolicy(makePlan(2));
    expect(full2.tier).toBe("full");
    expect(full2.level).toBe(2);
    expect(full2.extraGuidance).toBe(true);
    expect(full2.strictLoopGuard).toBe(true);

    const fullClamped = resolveScaffoldingPolicy(makePlan(99));
    expect(fullClamped.tier).toBe("full");
    expect(fullClamped.level).toBe(MAX_SCAFFOLDING);

    const minClamped = resolveScaffoldingPolicy(makePlan(-3));
    expect(minClamped.tier).toBe("minimal");
    expect(minClamped.level).toBe(0);
  });
});
