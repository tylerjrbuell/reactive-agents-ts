/**
 * runtime-policy-layer.ts — runtime composition boundary for per-tool policy,
 * budget, identity authorization, and approval escalation (Arc 2 Slice 3).
 *
 * Opt-in: when `options` is `undefined`, returns `Layer.empty` with zero
 * overhead and zero change to unconfigured agents. When configured, builds a
 * fail-closed `ToolPolicyGate` (wrapping `makeToolPolicyGate`, optional
 * `IdentityService.authorize`, and optional `CostService.checkBudget`) and,
 * when `onApprove` is supplied, merges a fail-closed `ToolApprovalGate`.
 */
import { Cause, Effect, Either, Layer, Option } from "effect";
import {
  ToolApprovalGate,
  ToolPolicyGate,
  makeToolPolicyGate,
  matchToolPolicyPattern,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolPolicyConfig,
  type ToolPolicyDecision,
  type ToolPolicyRequest,
  type ToolPolicyRule,
} from "@reactive-agents/tools";
import { IdentityService } from "@reactive-agents/identity";
import { CostService } from "@reactive-agents/cost";
import {
  BotLifecycleHooks,
  invokeOnEscalateHook,
  type EscalationContext,
  type OnEscalateHook,
} from "./services/bot-lifecycle-hooks.js";

/**
 * Identity authorization options for {@link RuntimeToolPolicyOptions.identity}.
 *
 * When enabled, `ToolPolicyGate.evaluate` consults `IdentityService.authorize`
 * before incrementing any per-tool call or cost budget.
 */
export interface ToolPolicyIdentityOptions {
  /** Enable or disable identity authorization checks. Default: `true` when object is provided. */
  readonly enabled?: boolean;
  /** Identity action checked against the resolved resource. Default: `"execute"`. */
  readonly action?: "read" | "write" | "execute" | "delete" | "admin";
  /** Map a tool name to an identity resource identifier. Default: `(toolName) => \`tools/${toolName}\``. */
  readonly resourceForTool?: (toolName: string) => string;
}

/**
 * Cost budget options for {@link RuntimeToolPolicyOptions.cost}.
 *
 * When enabled, `ToolPolicyGate.evaluate` consults `CostService.checkBudget`
 * using the matched rule's `costPerCall` (or `defaultEstimatedCost`, default `0`)
 * before incrementing any per-tool call or cost budget.
 */
export interface ToolPolicyCostOptions {
  /** Enable or disable `CostService.checkBudget` enforcement. Default: `true` when object is provided. */
  readonly enabled?: boolean;
  /** Fallback estimated cost when the matched rule omits `costPerCall`. Default: `0`. */
  readonly defaultEstimatedCost?: number;
}

/**
 * Runtime-level tool policy configuration extending {@link ToolPolicyConfig}
 * with optional `IdentityService` authorization, `CostService` budget checks,
 * and an inline approval callback backing `ToolApprovalGate`.
 */
export interface RuntimeToolPolicyOptions extends ToolPolicyConfig {
  /**
   * Integrate `IdentityService.authorize()` into tool policy evaluation.
   * - `true` or `{ enabled?: true }`: require `IdentityService` (fail-closed if absent).
   * - `false` or `{ enabled: false }`: skip identity checks even if `IdentityService` is present.
   * - `undefined`: consult `IdentityService` automatically when present in the runtime context.
   */
  readonly identity?: boolean | ToolPolicyIdentityOptions;
  /**
   * Integrate `CostService.checkBudget()` into tool policy evaluation.
   * - `true` or `{ enabled?: true }`: require `CostService` (fail-closed if absent).
   * - `false` or `{ enabled: false }`: skip cost checks even if `CostService` is present.
   * - `undefined`: consult `CostService` automatically when present in the runtime context.
   */
  readonly cost?: boolean | ToolPolicyCostOptions;
  /**
   * Optional approval callback backing `ToolApprovalGate` for tools requiring
   * approval (either via tool definition or a `"require-approval"` policy rule).
   * Accepts a plain decision, Promise, or Effect; throws/rejections fail closed.
   */
  readonly onApprove?: (
    req: ToolApprovalRequest,
  ) =>
    | Effect.Effect<ToolApprovalDecision, never>
    | Promise<ToolApprovalDecision>
    | ToolApprovalDecision;
  /**
   * Optional escalation callback invoked whenever tool policy evaluation denies
   * a call (policy denial, identity denial, cost/call budget exceeded) or when
   * tool approval is denied. Failures are caught so fail-closed enforcement is
   * never disrupted.
   */
  readonly onEscalate?: OnEscalateHook;
}

/**
 * Top-level policy options accepted by `ReactiveAgentBuilder.withPolicy()`.
 */
export interface PolicyOptions {
  /** Per-tool policy, budget, identity, cost, and approval configuration. */
  readonly tools?: RuntimeToolPolicyOptions;
}

interface MatchedPolicyRule {
  readonly pattern: string;
  readonly rule: ToolPolicyRule;
}

/**
 * Resolve the highest-precedence rule for `toolName` using the same precedence
 * as `makeToolPolicyGate`: exact match > wildcard with longest non-`*` literal
 * length > longest pattern > lexicographical order.
 */
function resolvePolicyRule(
  rules: Readonly<Record<string, ToolPolicyRule>> | undefined,
  toolName: string,
): MatchedPolicyRule | undefined {
  if (!rules) return undefined;
  if (Object.prototype.hasOwnProperty.call(rules, toolName)) {
    const exact = rules[toolName];
    if (exact !== undefined) {
      return { pattern: toolName, rule: exact };
    }
  }

  let best: MatchedPolicyRule | undefined;
  let bestLiteralLen = -1;

  for (const [pattern, rule] of Object.entries(rules)) {
    if (!pattern.includes("*")) continue;
    if (!matchToolPolicyPattern(pattern, toolName)) continue;

    const literalLen = pattern.replace(/\*/g, "").length;
    if (
      best === undefined ||
      literalLen > bestLiteralLen ||
      (literalLen === bestLiteralLen && pattern.length > best.pattern.length) ||
      (literalLen === bestLiteralLen &&
        pattern.length === best.pattern.length &&
        pattern < best.pattern)
    ) {
      best = { pattern, rule };
      bestLiteralLen = literalLen;
    }
  }

  return best;
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

function normalizeApprovalDecision(
  raw: unknown,
  toolName: string,
): ToolApprovalDecision {
  if (typeof raw !== "object" || raw === null) {
    return {
      approved: false,
      reason: `Tool approval callback returned invalid decision for "${toolName}" — denied (fail-closed).`,
    };
  }
  const candidate = raw as { readonly approved?: unknown; readonly reason?: unknown };
  if (typeof candidate.approved !== "boolean") {
    return {
      approved: false,
      reason: `Tool approval callback returned non-boolean approval for "${toolName}" — denied (fail-closed).`,
    };
  }
  const reason = typeof candidate.reason === "string" ? candidate.reason : undefined;
  if (candidate.approved) {
    return reason !== undefined ? { approved: true, reason } : { approved: true };
  }
  return {
    approved: false,
    reason: reason ?? `Approval denied for tool "${toolName}".`,
  };
}

function extractBudgetExceededMessage(cause: Cause.Cause<unknown>): string | undefined {
  const failure = Cause.failureOption(cause);
  if (Option.isNone(failure)) return undefined;
  const err = failure.value;
  if (typeof err !== "object" || err === null) return undefined;
  const record = err as { readonly _tag?: unknown; readonly message?: unknown };
  if (record._tag !== "BudgetExceededError") return undefined;
  return typeof record.message === "string" && record.message.length > 0
    ? record.message
    : "Cost budget exceeded.";
}

function notifyEscalation(
  onEscalate: OnEscalateHook | undefined,
  ctx: EscalationContext,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (onEscalate !== undefined) {
      yield* invokeOnEscalateHook(onEscalate, ctx);
    }
    const hooksOpt = yield* Effect.serviceOption(BotLifecycleHooks);
    if (Option.isSome(hooksOpt)) {
      yield* hooksOpt.value.runOnEscalate(ctx);
    }
  });
}

function invokeOnApprove(
  onApprove: NonNullable<RuntimeToolPolicyOptions["onApprove"]>,
  req: ToolApprovalRequest,
): Effect.Effect<ToolApprovalDecision, never> {
  return Effect.suspend(() => {
    const result = onApprove(req);
    if (Effect.isEffect(result)) {
      return result as Effect.Effect<unknown, unknown, never>;
    }
    if (isPromiseLike(result)) {
      return Effect.tryPromise(() => result);
    }
    return Effect.succeed<unknown>(result);
  }).pipe(
    Effect.map((raw) => normalizeApprovalDecision(raw, req.toolName)),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed<ToolApprovalDecision>({
            approved: false,
            reason: `Tool approval callback failed (${Cause.pretty(cause)}) — denied (fail-closed).`,
          }),
    ),
  );
}

/**
 * Build the optional runtime layer providing {@link ToolPolicyGate} (and
 * {@link ToolApprovalGate} when `options.onApprove` is configured).
 *
 * When `options` is `undefined`, returns `Layer.empty` so unconfigured agents
 * incur zero overhead and preserve existing behavior.
 *
 * @param options - Optional runtime tool policy configuration
 * @returns Effect Layer providing `ToolPolicyGate` (and optionally `ToolApprovalGate`), or `Layer.empty`
 */
export function buildToolPolicyLayer(
  options?: RuntimeToolPolicyOptions,
):
  | Layer.Layer<ToolPolicyGate | ToolApprovalGate>
  | Layer.Layer<ToolPolicyGate>
  | Layer.Layer<never> {
  if (options === undefined) {
    return Layer.empty;
  }

  const identityDisabled =
    options.identity === false ||
    (typeof options.identity === "object" && options.identity.enabled === false);
  const identityRequired =
    options.identity === true ||
    (typeof options.identity === "object" && options.identity.enabled !== false);
  const identityAction =
    typeof options.identity === "object" && options.identity.action !== undefined
      ? options.identity.action
      : "execute";
  const resourceForTool =
    typeof options.identity === "object" && options.identity.resourceForTool !== undefined
      ? options.identity.resourceForTool
      : (toolName: string) => `tools/${toolName}`;

  const costDisabled =
    options.cost === false ||
    (typeof options.cost === "object" && options.cost.enabled === false);
  const costRequired =
    options.cost === true ||
    (typeof options.cost === "object" && options.cost.enabled !== false);
  const defaultEstimatedCost =
    typeof options.cost === "object" && options.cost.defaultEstimatedCost !== undefined
      ? options.cost.defaultEstimatedCost
      : 0;

  const policyLayer = Layer.effect(
    ToolPolicyGate,
    Effect.gen(function* () {
      const baseGate = yield* makeToolPolicyGate(options);

      const evaluateRaw = (
        req: ToolPolicyRequest,
      ): Effect.Effect<ToolPolicyDecision, never> =>
        Effect.gen(function* () {
          // 1. Identity authorization check (before base gate increments budget)
          if (!identityDisabled) {
            const identityOpt = yield* Effect.serviceOption(IdentityService);
            if (Option.isNone(identityOpt)) {
              if (identityRequired) {
                return {
                  decision: "deny",
                  kind: "policy-denied",
                  reason:
                    "Identity authorization enabled by tool policy, but IdentityService is not provided — denied (fail-closed).",
                };
              }
            } else {
              const resourceResult = yield* Effect.try(() =>
                resourceForTool(req.toolName),
              ).pipe(Effect.either);
              if (Either.isLeft(resourceResult)) {
                return {
                  decision: "deny",
                  kind: "policy-denied",
                  reason: `Tool policy resourceForTool mapper failed for "${req.toolName}" — denied (fail-closed).`,
                };
              }
              const resource = resourceResult.right;
              if (typeof resource !== "string" || resource.length === 0) {
                return {
                  decision: "deny",
                  kind: "policy-denied",
                  reason: `Tool policy resourceForTool returned an invalid resource for "${req.toolName}" — denied (fail-closed).`,
                };
              }
              const authzDenial = yield* Effect.suspend(() =>
                identityOpt.value.authorize(req.agentId, resource, identityAction),
              ).pipe(
                Effect.map((decision): ToolPolicyDecision | null =>
                  decision && typeof decision === "object" && decision.allowed === true
                    ? null
                    : {
                        decision: "deny",
                        kind: "policy-denied",
                        reason:
                          (decision &&
                          typeof decision === "object" &&
                          typeof decision.reason === "string"
                            ? decision.reason
                            : undefined) ??
                          `Identity authorization denied for agent "${req.agentId}" on "${resource}" (${identityAction}).`,
                      },
                ),
                Effect.catchAllCause((cause) =>
                  Cause.isInterruptedOnly(cause)
                    ? Effect.failCause(cause as Cause.Cause<never>)
                    : Effect.succeed<ToolPolicyDecision>({
                        decision: "deny",
                        kind: "policy-denied",
                        reason: `Identity authorization failed (${Cause.pretty(cause)}) — denied (fail-closed).`,
                      }),
                ),
              );
              if (authzDenial !== null) {
                return authzDenial;
              }
            }
          }

          // 2. Cost budget check (before base gate increments budget)
          if (!costDisabled) {
            const costOpt = yield* Effect.serviceOption(CostService);
            if (Option.isNone(costOpt)) {
              if (costRequired) {
                return {
                  decision: "deny",
                  kind: "policy-denied",
                  reason:
                    "Cost budget check enabled by tool policy, but CostService is not provided — denied (fail-closed).",
                };
              }
            } else {
              const matched = resolvePolicyRule(options.rules, req.toolName);
              const estimatedCost = matched?.rule.costPerCall ?? defaultEstimatedCost;
              if (!Number.isFinite(estimatedCost) || estimatedCost < 0) {
                return {
                  decision: "deny",
                  kind: "policy-denied",
                  reason: `Tool "${req.toolName}" has an invalid estimated cost (${String(estimatedCost)}) — denied (fail-closed).`,
                };
              }
              const costDenial = yield* Effect.suspend(() =>
                costOpt.value.checkBudget(estimatedCost, req.agentId, req.sessionId),
              ).pipe(
                Effect.as<ToolPolicyDecision | null>(null),
                Effect.catchAllCause((cause) => {
                  if (Cause.isInterruptedOnly(cause)) {
                    return Effect.failCause(cause as Cause.Cause<never>);
                  }
                  const budgetMsg = extractBudgetExceededMessage(cause);
                  if (budgetMsg !== undefined) {
                    return Effect.succeed<ToolPolicyDecision>({
                      decision: "deny",
                      kind: "budget-exceeded",
                      reason: budgetMsg,
                    });
                  }
                  return Effect.succeed<ToolPolicyDecision>({
                    decision: "deny",
                    kind: "policy-denied",
                    reason: `Cost budget check failed (${Cause.pretty(cause)}) — denied (fail-closed).`,
                  });
                }),
              );
              if (costDenial !== null) {
                return costDenial;
              }
            }
          }

          // 3. Base per-tool policy rules and atomic call/cost budgets
          return yield* baseGate.evaluate(req);
        });

      const evaluate = (
        req: ToolPolicyRequest,
      ): Effect.Effect<ToolPolicyDecision, never> =>
        evaluateRaw(req).pipe(
          Effect.tap((decision) => {
            if (decision.decision !== "deny") return Effect.void;
            const source =
              decision.kind === "budget-exceeded"
                ? "tool-budget-exceeded"
                : "tool-policy-denied";
            return notifyEscalation(options.onEscalate, {
              agentId: req.agentId,
              ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
              source,
              toolName: req.toolName,
              reason: decision.reason ?? `Tool "${req.toolName}" denied by policy.`,
              decisionKind: decision.kind,
              timestamp: Date.now(),
            });
          }),
        );

      return {
        evaluate,
        rollback: baseGate.rollback,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      };
    }),
  );

  if (options.onApprove === undefined) {
    return policyLayer;
  }

  const onApprove = options.onApprove;
  const approvalLayer = Layer.succeed(ToolApprovalGate, {
    authorize: (req: ToolApprovalRequest) =>
      invokeOnApprove(onApprove, req).pipe(
        Effect.tap((decision) =>
          decision.approved
            ? Effect.void
            : notifyEscalation(options.onEscalate, {
                agentId: req.agentId,
                ...(req.sessionId !== undefined
                  ? { sessionId: req.sessionId }
                  : {}),
                source: "tool-approval-denied",
                toolName: req.toolName,
                reason:
                  decision.reason ??
                  `Approval denied for tool "${req.toolName}".`,
                decisionKind: "approval-denied",
                timestamp: Date.now(),
              }),
        ),
      ),
  });

  return Layer.merge(policyLayer, approvalLayer);
}
