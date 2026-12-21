/**
 * LLM Gateway — the single mediated path for every direct model call in the
 * reasoning/runtime layers (Adaptive Harness Overhaul Phase 1, pillar 2,
 * 2026-07-07).
 *
 * Call sites state INTENT (purpose + budget class); the gateway decides the
 * output-token budget. Before this module, twelve call sites hardcoded flat
 * `maxTokens` literals (4096 / THINKING_SAFE_MIN_TOKENS / ad-hoc math) — the
 * root cause behind the qwen3:14b empty-turn starvation fixed tactically by
 * B2/P1 in the 2026-07-07 fix waves. The tier table + thinking allowance that
 * lived inline in `reason/think.ts` now live here as the one budget authority.
 *
 * Division of labor with the provider layer:
 *  - Gateway (here): resolves the ANSWER budget the caller intends
 *    (tier-adaptive for loop turns, class-based for aux calls).
 *  - Provider (llm-provider): owns the thinking reserve of cloud thinking APIs
 *    (`reserveThinkingBudget`) and capability clamping (`maxOutputTokens`).
 *    The local (Ollama) provider widens `num_predict` for thinking
 *    (`widenNumPredictForThinking`) on `complete()`, and on structured
 *    output only when thinking is explicitly opted in (structured calls
 *    default `think: false`, af8653981). Its `stream()` caps output at the
 *    requested `maxTokens`, thinking included (77a526dd4).
 *  The kernel-side `thinkingAllowance` for `purpose: "think"` (B2,
 *  bench-validated at re-runs #2/#3) is therefore the ONLY thinking headroom
 *  on the local think stream. Shrinking it is a behavior change that must go
 *  through the bench, not a refactor.
 *
 * Observability is unchanged: calls still flow through the observable-llm
 * wrapper below this module (it wraps LLMService itself), so every gateway
 * call emits `LLMExchangeEmitted` exactly as before.
 *
 * Enforcement: `scripts/check-llm-gateway.sh` greps for raw `.complete({` /
 * `.stream({` outside this module; new call sites must route through
 * `gatewayComplete` / `gatewayStream`.
 */

import { Effect, FiberRef, type Stream } from "effect";
import { HOSTED_PROVIDERS } from "@reactive-agents/llm-provider";
import type {
  CompletionRequest,
  CompletionResponse,
  LlmCallPurpose,
  LLMService,
  LLMErrors,
  StreamEvent,
} from "@reactive-agents/llm-provider";
import { THINKING_SAFE_MIN_TOKENS } from "./utils/stream-parser.js";
import type { PaceBand } from "./assessment/assess.js";
import { gateDirectCall } from "./direct-call-strict-gate.js";
import { resolveRoutedModel, type ModelRoutingPool } from "./policy/purpose-routing.js";

/**
 * What the call is FOR — drives the default budget class, purpose→tier routing,
 * and (below the gateway) the agent/harness channel split in the deterministic
 * test provider.
 *
 * An ALIAS, not a second declaration: the union lives at the provider boundary
 * because the wire request carries it, and a hand-copied union here would be one
 * more cross-cutting field to drop.
 *
 *  - `think`      main-loop reasoning turn (tier-adaptive budget)
 *  - `plan`       decompose a goal into steps
 *  - `synthesize` combine evidence into a final answer
 *  - `extract`    pull structured data out of text
 *  - `classify`   small routing/labelling decision
 *  - `verify`     critique / grounding check
 */
export type LlmPurpose = LlmCallPurpose;

/**
 * How much room the answer needs.
 *  - terse:    one-liners, labels, verdicts (THINKING_SAFE_MIN_TOKENS = 2048)
 *  - standard: prose answers, plans, synthesis (4096)
 *  - generous: long-form multi-section output (8192)
 *  - provider-default: omit maxTokens entirely — the provider's
 *    defaultMaxTokens applies. Exists so legacy sites that never set a budget
 *    migrate behavior-identically; new call sites should state a real class.
 */
export type BudgetClass = "terse" | "standard" | "generous" | "provider-default";

export interface LlmCallIntent {
  readonly purpose: LlmPurpose;
  /** Override the purpose's default budget class. */
  readonly budgetClass?: BudgetClass;
  /**
   * Explicit token budget — wins over class resolution. The escape hatch for
   * genuinely computed budgets (ToT breadth math, kernel pressure overrides,
   * caller-supplied structured-output budgets). Use sparingly; every use is a
   * budget decision made outside the gateway.
   */
  readonly budgetTokens?: number;
  /** Context-profile tier ("local" | "mid" | "large" | "frontier") — enables tier-adaptive think budgets. */
  readonly tier?: string;
  /** Whether the resolved model runs a thinking mode (profile.thinkingModel). */
  readonly thinkingModel?: boolean;
  /**
   * E3 economize actuator — the run's pace band, populated ONLY by call sites
   * under the long-horizon profile (`downshiftBudgetBand`). When present and NOT
   * `green`, and the purpose is NOT synthesis, the resolved output budget is
   * downshifted (capped at the `standard` class) so gathering/thinking calls
   * conserve budget while the run is burning fast — synthesis (the deliverable
   * render) is NEVER downshifted. Absent (the default) → resolution is
   * byte-identical to today.
   */
  readonly paceBand?: PaceBand;
}

/**
 * E3 economize cap: under a non-`green` pace band, NON-synthesis output budgets
 * are capped at the `standard` class. Chosen as a MONOTONE cap (via `Math.min`):
 * it can only lower a budget, never raise one — so a small tier-think budget
 * stays put while the expensive thinking-model allowance (up to +6000) and the
 * `generous` class (8192) are trimmed. That is where the spend actually is.
 */
const ECONOMIZE_MAX_BUDGET = 4096; // === CLASS_BUDGET.standard

/**
 * Tier-adaptive budget for main-loop think turns — moved verbatim from
 * `reason/think.ts` (B2). Frontier models get more room for sophisticated
 * reasoning; local models are capped to avoid wasted tokens.
 */
const TIER_THINK_BUDGET: Record<string, number> = {
  local: 1200,
  mid: 2000,
  large: 3000,
  frontier: 4000,
};
const TIER_THINK_FALLBACK = 1500;

/**
 * B2: thinking models spend their num_predict budget inside <think> before any
 * visible content — a flat tier cap yields empty max_tokens turns that thrash
 * Stage-1 escalation (bench: two 2000-token empty turns = ~148s of a 420s
 * budget). Give them room for think + answer.
 */
const THINK_MODEL_ALLOWANCE = 6000;

/**
 * First-party hosted APIs (a LiteLLM proxy often fronts a local model, so it
 * is not one). On these, `max_tokens` is a ceiling, not an allocation or a
 * latency cost, and a model can emit thinking blocks by default even where its
 * capability row says `supportsThinkingMode: false` (claude-haiku-5-5 on 5 runs
 * of GH #357: thinking ate the 2000-token `mid` budget, no visible answer).
 */
const HOSTED_API_PROVIDERS: ReadonlySet<string> = new Set([...HOSTED_PROVIDERS].filter((p) => p !== "litellm"));

/**
 * Whether a think turn's budget must leave room for thinking before the
 * answer: the profile says the model thinks (`profile.thinkingModel`), or the
 * provider is a hosted API (see {@link HOSTED_API_PROVIDERS}). Only ever adds
 * headroom. Local providers (Ollama) are unchanged.
 */
export function reservesThinkingHeadroom(thinkingModel: boolean | undefined, providerName: string | undefined): boolean {
  return thinkingModel === true || (providerName !== undefined && HOSTED_API_PROVIDERS.has(providerName));
}

const CLASS_BUDGET: Record<Exclude<BudgetClass, "provider-default">, number> = {
  terse: THINKING_SAFE_MIN_TOKENS,
  standard: 4096,
  generous: 8192,
};

/** Default budget class per purpose when the intent names neither class nor tokens. */
const PURPOSE_DEFAULT_CLASS: Record<LlmPurpose, BudgetClass> = {
  think: "standard", // only used when tier is absent; tier-adaptive path preferred
  plan: "standard",
  synthesize: "standard",
  extract: "standard",
  classify: "terse",
  verify: "terse",
};

/**
 * Resolve the output-token budget for an intent. Returns `undefined` only for
 * `budgetClass: "provider-default"` (omit maxTokens on the wire).
 *
 * Precedence: explicit budgetTokens → tier-adaptive (purpose "think" with a
 * tier) → budgetClass → purpose default class.
 */
export function resolveOutputBudget(intent: LlmCallIntent): number | undefined {
  const base = resolveBaseBudget(intent);
  return applyEconomizeDownshift(base, intent);
}

/**
 * How much a think budget may grow on its one Stage-1 escalation after a
 * `max_tokens` stop: the cap that truncated times this factor.
 */
export const MAX_TOKENS_ESCALATION_FACTOR = 4;

/** Absolute ceiling of an escalated budget (the pre-N4 flat escalation value). */
export const MAX_TOKENS_ESCALATION_CEILING = 64_000;

/**
 * The output budget for the follow-up call after a `max_tokens` stop (N4,
 * coding spike 2026-11-30): {@link MAX_TOKENS_ESCALATION_FACTOR} x the cap that
 * truncated, at most {@link MAX_TOKENS_ESCALATION_CEILING}. The flat 64_000 it
 * replaces was clamped only by the room left in the context window, so one
 * 1200-token truncation bought a 32,090-token follow-up that a looping model
 * filled with repetition. A cap that is unknown (<= 0) falls back to the
 * ceiling. The head-truncation guard still clamps the result to the window.
 */
export function escalatedOutputBudget(truncatedAt: number): number {
  if (!(truncatedAt > 0)) return MAX_TOKENS_ESCALATION_CEILING;
  return Math.min(MAX_TOKENS_ESCALATION_CEILING, Math.ceil(truncatedAt) * MAX_TOKENS_ESCALATION_FACTOR);
}

/** The pre-economize budget resolution — the original precedence chain. */
function resolveBaseBudget(intent: LlmCallIntent): number | undefined {
  if (intent.budgetTokens !== undefined) return intent.budgetTokens;
  if (intent.budgetClass === "provider-default") return undefined;
  if (intent.purpose === "think" && intent.budgetClass === undefined && intent.tier !== undefined) {
    const base = TIER_THINK_BUDGET[intent.tier] ?? TIER_THINK_FALLBACK;
    return base + (intent.thinkingModel ? THINK_MODEL_ALLOWANCE : 0);
  }
  const cls = intent.budgetClass ?? PURPOSE_DEFAULT_CLASS[intent.purpose];
  return cls === "provider-default" ? undefined : CLASS_BUDGET[cls];
}

/**
 * E3 economize actuator. When the intent carries a non-`green` pace band (set
 * only under the long-horizon profile) AND the purpose is NOT synthesis, cap the
 * output budget at the `standard` class — a monotone reduction that trims the
 * expensive thinking-model allowance / `generous` class without ever raising a
 * budget. Synthesis (the deliverable render) is exempt. Absent band → the base
 * budget is returned unchanged (byte-identical).
 */
function applyEconomizeDownshift(
  base: number | undefined,
  intent: LlmCallIntent,
): number | undefined {
  if (intent.paceBand === undefined || intent.paceBand === "green") return base;
  if (intent.purpose === "synthesize") return base;
  // provider-default (base === undefined, an UNBOUNDED budget) becomes bounded
  // under economize — the one case where the cap adds a limit rather than
  // lowering one; still a conservation, never an increase.
  return base === undefined ? ECONOMIZE_MAX_BUDGET : Math.min(base, ECONOMIZE_MAX_BUDGET);
}

// ─── G2: purpose→tier model routing ──────────────────────────────────────────

/**
 * Ambient per-run model pool (meta-loop Phase 6 / task G2). Set ONCE at the
 * reasoning-service boundary via `Effect.locally`, gated on the adaptive plan +
 * a configured multi-model pool + a routable provider (see reasoning-service).
 * Default `undefined` → the gateway performs NO tier selection and every request
 * uses the configured model exactly as today (byte-identical).
 *
 * Read at request-BUILD time (synchronously inside the gateway Effect, before
 * any streaming) — so it is immune to the fiber-hop FiberRef inheritance hazard
 * that pushed trace correlation onto the request field: the value is captured
 * into `request.model` before `llm.stream`/`llm.complete` runs.
 */
export const CurrentModelRouting = FiberRef.unsafeMake<ModelRoutingPool | undefined>(
  undefined,
);

/**
 * Apply a compiled `HarnessPlan` budget class to a gateway call intent ONLY
 * when the caller did not specify an explicit `budgetClass` or `budgetTokens`.
 */
export function applyPlanBudgetClass(
  intent: LlmCallIntent,
  planBudgetClass: BudgetClass | undefined,
): LlmCallIntent {
  if (planBudgetClass === undefined) return intent;
  if (intent.budgetClass !== undefined || intent.budgetTokens !== undefined) return intent;
  return { ...intent, budgetClass: planBudgetClass };
}

/**
 * Apply purpose→tier routing to a request. When no pool is active → returns the
 * request UNCHANGED (byte-identical). When a pool is active, the tier's model is
 * set ONLY if the caller did not already pin `request.model` — an explicit
 * per-call model wins over the plan (mirrors G1's wither-override philosophy).
 */
export function applyModelRouting(
  request: GatewayRequest,
  purpose: LlmPurpose,
  pool: ModelRoutingPool | undefined,
): GatewayRequest {
  if (pool === undefined) return request;
  if (request.model !== undefined) return request;
  return { ...request, model: resolveRoutedModel(pool, purpose) };
}

/**
 * A CompletionRequest whose budget the gateway owns. `purpose` is owned here
 * too — call sites state it as intent, the gateway is what puts it on the wire.
 */
export type GatewayRequest = Omit<CompletionRequest, "maxTokens" | "purpose">;

type LLMServiceShape = LLMService["Type"];

/**
 * Finalize the wire request: apply the gateway-owned budget and stamp the
 * purpose the call site declared, so everything below the gateway can tell an
 * agent-visible turn from a harness-internal call.
 */
function finalize(
  request: GatewayRequest,
  budget: number | undefined,
  purpose: LlmPurpose,
): CompletionRequest {
  return {
    ...request,
    purpose,
    ...(budget === undefined ? {} : { maxTokens: budget }),
  };
}

/**
 * Mediated `complete()` — resolves the budget from intent, delegates to the
 * provided LLMService. Identical error/response types to `llm.complete`.
 */
export function gatewayComplete(
  llm: LLMServiceShape,
  intent: LlmCallIntent,
  request: GatewayRequest,
): Effect.Effect<CompletionResponse, LLMErrors> {
  const budget = resolveOutputBudget(intent);
  return FiberRef.get(CurrentModelRouting).pipe(
    Effect.flatMap((pool) =>
      // Strict cost ceiling: every direct call is priced on the final wire
      // request (after routing), like the kernel think call. No strict ceiling
      // armed: `gateDirectCall` returns the request as-is.
      gateDirectCall(llm, finalize(applyModelRouting(request, intent.purpose, pool), budget, intent.purpose)),
    ),
    Effect.flatMap((wire) => llm.complete(wire)),
  );
}

/**
 * Mediated `stream()` — same contract as {@link gatewayComplete} for the
 * streaming path (kernel think turns).
 */
export function gatewayStream(
  llm: LLMServiceShape,
  intent: LlmCallIntent,
  request: GatewayRequest,
): Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors> {
  const budget = resolveOutputBudget(intent);
  return FiberRef.get(CurrentModelRouting).pipe(
    Effect.flatMap((pool) =>
      llm.stream(
        finalize(applyModelRouting(request, intent.purpose, pool), budget, intent.purpose),
      ),
    ),
  );
}
