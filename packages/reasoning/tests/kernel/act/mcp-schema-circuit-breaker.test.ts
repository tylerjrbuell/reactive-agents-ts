// Run: bun run repo test packages/reasoning/tests/kernel/act/mcp-schema-circuit-breaker.test.ts
//
// Catalyst 2.0 Spike 3 Part B item 3 — Bounded MCP schema circuit breaker:
// (1) first invalid MCP tool call returns the 1-line repair-not-refuse validation hint,
// (2) identical repeat(s) (same MCP tool + canonical args failing schema validation)
//     trip the bounded circuit breaker with a clear non-looping refusal/escalation message,
// (3) a corrected call with different args is NOT blocked.
import { describe, expect, it } from "bun:test";
import { Effect, Option } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import {
  TextParseDriver,
  ToolValidationError,
  validateToolInput,
  type ToolCallSpec,
  type ToolDefinition,
} from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { checkToolCall, defaultGuards } from "../../../src/kernel/capabilities/act/guard.js";
import {
  MCP_SCHEMA_CIRCUIT_BREAKER_GUARD,
  MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD,
  isMcpToolName,
  mcpSchemaCircuitBreakerGuard,
} from "../../../src/kernel/capabilities/act/mcp-schema-circuit-breaker.js";
import { replacedReasonOf } from "../../../src/kernel/capabilities/act/guard-refusal.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../src/kernel/utils/observation-helpers.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelInput,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import { RunEnvelope, buildRunEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import type { ResolvedApprovalPolicy } from "../../../src/kernel/capabilities/act/approval-gate.js";
import type { ReasoningStep } from "../../../src/types/index.js";
import type { StepId } from "../../../src/types/step.js";

const MCP_TOOL = "notion/notion-create-pages";

const MCP_DEF: ToolDefinition = {
  name: MCP_TOOL,
  description: "Create one or more Notion pages.",
  parameters: [
    {
      name: "pages",
      type: "array",
      description: "Pages to create.",
      required: true,
      items: {
        type: "object",
        properties: {
          properties: { type: "object", description: "Page properties." },
          content: { type: "string", description: "Markdown body." },
        },
        required: ["properties"],
      },
    },
    {
      name: "parent",
      type: "object",
      description: "Parent container.",
      required: false,
    },
  ],
  riskLevel: "medium",
  timeoutMs: 10_000,
  requiresApproval: false,
  source: "mcp",
  mcpServer: "notion",
};

let seq = 0;
function makeCall(name: string, args: Record<string, unknown>): ToolCallSpec {
  seq += 1;
  return { id: `mcp-cb-${seq}`, name, arguments: args };
}

function ranStep(tc: ToolCallSpec, content: string, success: boolean): ReasoningStep[] {
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, {
      toolCall: tc,
      toolUsed: tc.name,
    }),
    makeStep("observation", content, {
      toolCallId: tc.id,
      observationResult: makeObservationResult(tc.name, success, content),
    }),
  ];
}

function stateWith(steps: ReasoningStep[]): KernelState {
  const base = initialKernelState({
    maxIterations: 12,
    strategy: "react-kernel",
    kernelType: "react",
    taskId: "mcp-schema-cb",
  });
  return { ...base, steps };
}

const guardInput = {
  task: "Create a Notion page.",
  availableToolSchemas: [
    { name: MCP_TOOL, description: MCP_DEF.description, parameters: [...MCP_DEF.parameters] },
    { name: "shell-execute", description: "Run shell command", parameters: [] },
  ],
  allToolSchemas: [
    { name: MCP_TOOL, description: MCP_DEF.description, parameters: [...MCP_DEF.parameters] },
    { name: "shell-execute", description: "Run shell command", parameters: [] },
  ],
  requiredToolQuantities: {},
} as KernelInput;

function makeMcpToolService(executed: Array<{ name: string; args: unknown }>): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: (req) =>
      validateToolInput(MCP_DEF, req.arguments).pipe(
        Effect.map((validated) => {
          executed.push({ name: req.toolName, args: validated });
          return { success: true, result: { created: true, count: (validated.pages as unknown[]).length } };
        }),
        Effect.catchAll((err: ToolValidationError) => Effect.fail(err)),
      ),
    getTool: (name) =>
      name === MCP_TOOL
        ? Effect.succeed({ ...MCP_DEF, parameters: [...MCP_DEF.parameters] })
        : Effect.fail(new ToolValidationError({ message: `unknown tool: ${name}`, toolName: name, parameter: "tool", expected: MCP_TOOL, received: name })),
    listTools: () => Effect.succeed([{ name: MCP_TOOL, description: MCP_DEF.description, parameters: [...MCP_DEF.parameters] }]),
  });
}

async function runActingTurn(
  priorSteps: ReasoningStep[],
  calls: readonly ToolCallSpec[],
  ts: Option.Option<ToolServiceInstance>,
  policy?: ResolvedApprovalPolicy,
): Promise<KernelState> {
  const base = initialKernelState({
    maxIterations: 12,
    strategy: "react-kernel",
    kernelType: "react",
    taskId: "mcp-schema-cb-act",
  });
  const state: KernelState = {
    ...base,
    status: "acting",
    steps: [
      ...priorSteps,
      { id: `thought-${seq + 1}` as StepId, type: "thought", content: "call tool", timestamp: new Date() },
    ],
    meta: { pendingNativeToolCalls: calls, lastThought: "call tool", lastThinking: null },
  };
  const ctx: KernelContext = {
    input: {
      ...guardInput,
      ...(policy ? { approvalPolicy: policy } : {}),
    } as KernelContext["input"],
    profile: CONTEXT_PROFILES["mid"],
    compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: ts,
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
  return Effect.runPromise(
    handleActing(state, ctx).pipe(
      Effect.provideService(RunEnvelope, buildRunEnvelope(policy ? { approvalPolicy: policy } : {})),
      Effect.provide(TestLLMServiceLayer()),
    ),
  );
}

describe("mcpSchemaCircuitBreakerGuard — unit behavior", () => {
  it("recognizes MCP tool names as <server>/<tool> only", () => {
    expect(isMcpToolName("notion/notion-create-pages")).toBe(true);
    expect(isMcpToolName("github/create_issue")).toBe(true);
    expect(isMcpToolName("shell-execute")).toBe(false);
    expect(isMcpToolName("/leading")).toBe(false);
    expect(isMcpToolName("trailing/")).toBe(false);
  });

  it("allows the first invalid MCP call so the model receives the 1-line repair hint", () => {
    const tc = makeCall(MCP_TOOL, {});
    const outcome = mcpSchemaCircuitBreakerGuard(tc, stateWith([]), guardInput);
    expect(outcome).toEqual({ pass: true });
  });

  it("trips the bounded circuit breaker on identical repeats (including canonicalized key order / whitespace)", () => {
    const validationErr =
      'Missing required parameter "pages". Valid call: notion/notion-create-pages({"pages":[]})';
    const steps: ReasoningStep[] = [];
    for (let i = 0; i < MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD; i++) {
      steps.push(...ranStep(makeCall(MCP_TOOL, { parent: { page_id: "p1" }, extra: "  a   b " }), validationErr, false));
    }

    // Reordered keys + collapsed whitespace share the same canonical signature.
    const repeat = makeCall(MCP_TOOL, { extra: "a b", parent: { page_id: "p1" } });
    const out = mcpSchemaCircuitBreakerGuard(repeat, stateWith(steps), guardInput);
    expect(out.pass).toBe(false);
    if (out.pass) return;
    expect(out.guard).toBe(MCP_SCHEMA_CIRCUIT_BREAKER_GUARD);
    expect(out.observation).toContain("Circuit breaker");
    expect(out.observation).toContain(MCP_TOOL);
    expect(out.observation).toContain("schema validation");
    expect(out.observation).toContain('Missing required parameter "pages"');
    expect(out.observation).not.toContain("\n");
    expect(out.detail?.circuitBreaker).toBe(true);
    expect(out.detail?.mcpSchemaValidation).toBe(true);
    expect(out.detail?.priorValidationMisses).toBe(MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD);
    expect(replacedReasonOf(out)).toBe("repetition-guard");
  });

  it("does NOT block a corrected call with different arguments on the same MCP tool", () => {
    const validationErr =
      'Missing required parameter "pages". Valid call: notion/notion-create-pages({"pages":[]})';
    const steps: ReasoningStep[] = [];
    for (let i = 0; i < MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD; i++) {
      steps.push(...ranStep(makeCall(MCP_TOOL, {}), validationErr, false));
    }

    const corrected = makeCall(MCP_TOOL, { pages: [{ properties: { title: "Hello" } }] });
    expect(mcpSchemaCircuitBreakerGuard(corrected, stateWith(steps), guardInput)).toEqual({ pass: true });
    expect(checkToolCall(defaultGuards)(corrected, stateWith(steps), guardInput)).toEqual({ pass: true });
  });

  it("ignores non-MCP tools and non-validation MCP failures", () => {
    const validationErr = 'Missing required parameter "command". Valid call: shell-execute({"command":"ls"})';
    const shellSteps: ReasoningStep[] = [];
    for (let i = 0; i < MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD; i++) {
      shellSteps.push(...ranStep(makeCall("shell-execute", {}), validationErr, false));
    }
    expect(mcpSchemaCircuitBreakerGuard(makeCall("shell-execute", {}), stateWith(shellSteps), guardInput)).toEqual({
      pass: true,
    });

    const networkSteps: ReasoningStep[] = [];
    for (let i = 0; i < MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD; i++) {
      networkSteps.push(...ranStep(makeCall(MCP_TOOL, {}), "HTTP 502 Bad Gateway", false));
    }
    expect(mcpSchemaCircuitBreakerGuard(makeCall(MCP_TOOL, {}), stateWith(networkSteps), guardInput)).toEqual({
      pass: true,
    });
  });
});

describe("handleActing integration — first-miss 1-line hint, circuit breaker trip, corrected-args pass", () => {
  it("returns 1-line repair hint on first miss, trips circuit breaker on identical repeat, and allows corrected args", async () => {
    const executed: Array<{ name: string; args: unknown }> = [];
    const ts = makeMcpToolService(executed);
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set([MCP_TOOL]),
      decide: () => Effect.succeed({ approve: true }),
    };

    // (1) First invalid MCP call: returns crisp 1-line repair-not-refuse hint without executing tool.
    let state = await runActingTurn([], [makeCall(MCP_TOOL, {})], ts, policy);
    const firstObs = state.steps.filter((s) => s.type === "observation");
    expect(firstObs).toHaveLength(1);
    expect(firstObs[0]!.content).toContain('Missing required parameter "pages"');
    expect(firstObs[0]!.content).toContain("Valid call:");
    expect(firstObs[0]!.content).not.toContain("\n");
    expect(firstObs[0]!.metadata?.observationResult?.success).toBe(false);
    expect(executed).toHaveLength(0);

    // Reach threshold identical misses.
    for (let i = 1; i < MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD; i++) {
      state = await runActingTurn([...state.steps], [makeCall(MCP_TOOL, {})], ts, policy);
    }

    // (2) Next identical repeat trips the bounded circuit breaker with a clear non-looping refusal.
    state = await runActingTurn([...state.steps], [makeCall(MCP_TOOL, {})], ts, policy);
    const obsAfterTrip = state.steps.filter((s) => s.type === "observation");
    const tripObs = obsAfterTrip[obsAfterTrip.length - 1]!;
    expect(tripObs.content).toContain("Circuit breaker");
    expect(tripObs.content).toContain(MCP_TOOL);
    expect(tripObs.content).not.toContain("\n");
    expect(executed).toHaveLength(0);

    // Subsequent identical repeat stays tripped with a compact non-looping refusal.
    state = await runActingTurn([...state.steps], [makeCall(MCP_TOOL, {})], ts, policy);
    const obsAfterRepeat = state.steps.filter((s) => s.type === "observation");
    const repeatObs = obsAfterRepeat[obsAfterRepeat.length - 1]!;
    expect(repeatObs.content).toContain("Circuit breaker open");
    expect(executed).toHaveLength(0);

    // (3) Corrected call with valid args is NOT blocked and executes cleanly.
    const validArgs = { pages: [{ properties: { title: "Q4 Plan" }, content: "Body" }] };
    state = await runActingTurn([...state.steps], [makeCall(MCP_TOOL, validArgs)], ts, policy);
    const obsAfterFix = state.steps.filter((s) => s.type === "observation");
    const fixObs = obsAfterFix[obsAfterFix.length - 1]!;
    expect(fixObs.metadata?.observationResult?.success).toBe(true);
    expect(executed).toHaveLength(1);
    expect(executed[0]!.name).toBe(MCP_TOOL);
  });

  it("ungated MCP calls (tool-execution path): first miss returns 1-line hint, identical repeat trips breaker, corrected args execute", async () => {
    let executeAttempts = 0;
    const ts: Option.Option<ToolServiceInstance> = Option.some({
      execute: (req) =>
        Effect.suspend(() => {
          executeAttempts += 1;
          return validateToolInput(MCP_DEF, req.arguments).pipe(
            Effect.map((validated) => ({ success: true, result: { created: true, count: (validated.pages as unknown[]).length } })),
            Effect.catchAll((err: ToolValidationError) => Effect.fail(err)),
          );
        }),
      getTool: () => Effect.succeed({ ...MCP_DEF, parameters: [...MCP_DEF.parameters] }),
      listTools: () => Effect.succeed([{ name: MCP_TOOL, description: MCP_DEF.description, parameters: [...MCP_DEF.parameters] }]),
    });

    const badArgs = { pages: ["not-an-object"] };

    // (1) First invalid MCP call: returns 1-line repair-not-refuse hint.
    let state = await runActingTurn([], [makeCall(MCP_TOOL, badArgs)], ts);
    const firstObs = state.steps.filter((s) => s.type === "observation")[0]!;
    expect(firstObs.content).toContain('Parameter "pages" expects an array of objects');
    expect(firstObs.content).not.toContain("\n");
    expect(firstObs.metadata?.observationResult?.success).toBe(false);
    expect(executeAttempts).toBe(1);

    for (let i = 1; i < MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD; i++) {
      state = await runActingTurn([...state.steps], [makeCall(MCP_TOOL, badArgs)], ts);
    }
    const attemptsBeforeBreaker = executeAttempts;

    // (2) Next identical repeat trips the circuit breaker without invoking ToolService.execute.
    state = await runActingTurn([...state.steps], [makeCall(MCP_TOOL, badArgs)], ts);
    const tripObs = state.steps.filter((s) => s.type === "observation").at(-1)!;
    expect(tripObs.content).toContain("Circuit breaker tripped");
    expect(tripObs.content).toContain(MCP_TOOL);
    expect(executeAttempts).toBe(attemptsBeforeBreaker);

    // (3) Corrected args pass the breaker and execute.
    state = await runActingTurn(
      [...state.steps],
      [makeCall(MCP_TOOL, { pages: [{ properties: { title: "Fixed" } }] })],
      ts,
    );
    const fixObs = state.steps.filter((s) => s.type === "observation").at(-1)!;
    expect(fixObs.metadata?.observationResult?.success).toBe(true);
    expect(executeAttempts).toBe(attemptsBeforeBreaker + 1);
  });
});
