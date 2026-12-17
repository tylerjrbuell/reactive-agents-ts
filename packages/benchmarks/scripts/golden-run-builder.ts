/**
 * Single source of truth for the golden-run agent configuration.
 *
 * Each step pairs the code line shown on the docs home page with the call that
 * actually runs, so the displayed snippet cannot drift from the captured run.
 * `capture-golden-run.ts` applies the steps; the docs generator imports
 * `goldenBuilderLines()` for display.
 */
import { Effect } from "effect";
import type { ReactiveAgentBuilder } from "@reactive-agents/runtime";
import { ToolExecutionError } from "@reactive-agents/tools";

export const GOLDEN_PROVIDER = "ollama";
/** Default reproduces the 2026-11-17 capture; override with GOLDEN_MODEL=<ollama model>. */
export const GOLDEN_MODEL = process.env.GOLDEN_MODEL ?? "gemma4:e4b";
/** Ollama context window for the capture (the value scratch.ts asks for). */
export const GOLDEN_NUM_CTX = 8000;
export const GOLDEN_TASK = `Compare the moon counts of Jupiter, Saturn, and Mars. Write a markdown report to ./report.md and the raw data as a JSON array to ./data.json.`;

/** Context a lifecycle hook handler may receive. Kernel per-turn hooks carry `iteration`; engine hooks may carry `metadata.stepsCount`. */
export type GoldenHookCtx = { iteration?: number; metadata?: { stepsCount?: number } };

/** One captured hook firing. `source` says which emitter fired it; `iteration` is the kernel turn, `stepsCount` the engine's step total. */
export type GoldenHookEntry = {
  phase: string;
  timing: "before" | "after";
  t: number;
  source: "engine" | "kernel";
  iteration?: number;
  stepsCount?: number;
};

/** Build a hook-log entry. Kernel hooks (think/act/observe per turn) have a numeric `iteration`; everything else is an engine hook. */
export const toHookEntry = (
  phase: string,
  timing: "before" | "after",
  t: number,
  ctx: GoldenHookCtx | undefined,
): GoldenHookEntry => {
  const iteration = ctx?.iteration;
  const stepsCount = ctx?.metadata?.stepsCount;
  return {
    phase,
    timing,
    t,
    source: typeof iteration === "number" ? "kernel" : "engine",
    ...(typeof iteration === "number" ? { iteration } : {}),
    ...(typeof stepsCount === "number" ? { stepsCount } : {}),
  };
};

/** Receipt-signing option. The private key is supplied at capture time only. */
export interface GoldenBuildOptions {
  readonly privateKeyJwk: JsonWebKey;
  /**
   * Failed-run variant: swap `web-search` for `moon-data-api`, a tool that always
   * errors on purpose (see `failingMoonDataTool`). Omitted for the success capture.
   */
  readonly failingTool?: boolean;
}

/** Name of the deliberately failing tool used by the failed variant. */
export const FAILING_TOOL_NAME = "moon-data-api";
/** Error text the failing tool returns on every call (the page quotes it from the capture, not from here). */
export const FAILING_TOOL_ERROR = "moon-data-api is unavailable: upstream service returned HTTP 503.";

/**
 * The failed variant's data source. It always errors, by design: the capture is a
 * real run in which the agent's only data tool fails, so the failure is honest but
 * not natural. The docs page says so.
 */
const failingMoonDataTool = {
  definition: {
    name: FAILING_TOOL_NAME,
    description: "Look up the number of known moons for a planet from the moon data service.",
    parameters: [{ name: "planet", type: "string" as const, description: "Planet name", required: true }],
    riskLevel: "low" as const,
    timeoutMs: 10_000,
    requiresApproval: false,
    source: "function" as const,
  },
  handler: () => Effect.fail(new ToolExecutionError({ message: FAILING_TOOL_ERROR, toolName: FAILING_TOOL_NAME })),
};

interface BuilderStep {
  /** Line shown in docs (no leading indent, no trailing newline). */
  readonly line: string;
  readonly apply: (b: ReactiveAgentBuilder, o: GoldenBuildOptions) => ReactiveAgentBuilder;
}

const STEPS: readonly BuilderStep[] = [
  { line: `.withProvider("${GOLDEN_PROVIDER}")`, apply: (b) => b.withProvider(GOLDEN_PROVIDER) },
  // Object form: `.withModel("id", { numCtx })` is not an overload, so a second
  // argument would be dropped at runtime. Pins Ollama `num_ctx` to 8,000.
  {
    line: `.withModel({ model: "${GOLDEN_MODEL}", numCtx: ${GOLDEN_NUM_CTX} })`,
    apply: (b) => b.withModel({ model: GOLDEN_MODEL, numCtx: GOLDEN_NUM_CTX }),
  },
  { line: `.withReasoning()`, apply: (b) => b.withReasoning() },
  // Only the tools the task needs. `builtins: true` attaches every capability
  // tool's schema to every turn; the lean set is what scratch.ts uses.
  {
    line: `.withTools({ builtins: ["file-write", "web-search"] })`,
    apply: (b, o) =>
      o.failingTool
        ? b.withTools({ tools: [failingMoonDataTool] })
        : b.withTools({ builtins: ["file-write", "web-search"] }),
  },
  { line: `.withObservability()`, apply: (b) => b.withObservability() },
  // Native thinking off, as in scratch.ts: about 2-3 s and 500-1,600 output
  // tokens faster. Thought steps carry only the model's visible text, so turns
  // that go straight to a tool call (always turn 0 here) have none.
  { line: `.withThinking(false)`, apply: (b) => b.withThinking(false) },
  // Debrief without the memory stack. `.withMemory()` gave the same debrief on
  // this local-tier run but added a ~0.9 s memory-extraction call on the
  // critical path (golden-run-2026-11-19b README).
  { line: `.withDebrief()`, apply: (b) => b.withDebrief() },
  {
    line: `.withReceiptSigning({ privateKeyJwk })`,
    apply: (b, o) => b.withReceiptSigning({ privateKeyJwk: o.privateKeyJwk }),
  },
];

/** Lines of the displayed builder chain, in order, with the `create()` opener and `build()` closer. */
export const goldenBuilderLines = (): readonly string[] => [
  `const agent = await ReactiveAgents.create()`,
  ...STEPS.map((s) => `  ${s.line}`),
  `  .build();`,
];

/** Apply every step (the failed variant swaps in the always-erroring tool) to a fresh builder. */
export const applyGoldenBuilder = (
  start: ReactiveAgentBuilder,
  options: GoldenBuildOptions,
): ReactiveAgentBuilder => {
  return STEPS.reduce((acc, s) => s.apply(acc, options), start);
};
