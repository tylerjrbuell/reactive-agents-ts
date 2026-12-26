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
  TrustGrantStore,
  makeTrustGrantStore,
} from "@reactive-agents/core";
import {
  ToolApprovalGate,
  ToolPolicyGate,
  currentFileRoot,
  makeToolPolicyGate,
  matchToolPolicyPattern,
  type AnswerForMeOptions,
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
  isMetadataOrLinkLocalIp,
  isPrivateOrReservedIp,
} from "@reactive-agents/runtime-shim";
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
 * Declarative network/egress policy flags for {@link PolicyOptions.egress} and
 * {@link RuntimeToolPolicyOptions.egress}.
 *
 * When omitted, no extra gate check runs beyond each tool's built-in SSRF guard.
 * When provided, `buildToolPolicyLayer` enforces these flags fail-closed at the
 * `ToolPolicyGate` boundary before call/cost budgets are incremented or any
 * handler executes.
 */
export interface NetworkEgressPolicyOptions {
  /**
   * Whether outbound network tool calls are permitted.
   * Defaults to `true` when omitted. Set to `false` to block all outbound
   * network/HTTP tool calls fail-closed.
   */
  readonly allowOutbound?: boolean;
  /**
   * Whether private, loopback, link-local, or reserved IP/host targets are
   * permitted for URL-bearing network tool calls.
   * Defaults to `false` (fail-closed; aligns with `RA_HTTP_ALLOW_PRIVATE`).
   */
  readonly allowPrivate?: boolean;
  /**
   * Optional allowlist of permitted target hostnames (exact or `*.domain`
   * wildcard, case-insensitive). When provided, any target host not matching
   * is denied fail-closed.
   */
  readonly allowedHosts?: readonly string[];
  /**
   * Optional denylist of blocked target hostnames (exact or `*.domain`
   * wildcard, case-insensitive). Checked before `allowedHosts`.
   */
  readonly deniedHosts?: readonly string[];
}

/**
 * Runtime-level tool policy configuration extending {@link ToolPolicyConfig}
 * with optional `IdentityService` authorization, `CostService` budget checks,
 * declarative network egress policy flags, and an inline approval callback
 * backing `ToolApprovalGate`.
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
   * Declarative network/egress policy flags enforced fail-closed at the
   * `ToolPolicyGate` boundary for network/HTTP tool calls.
   */
  readonly egress?: NetworkEgressPolicyOptions;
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
  /**
   * Opt-in System-1 approval judge options used when `posture === "answer-for-me"`.
   * Reuses `@reactive-agents/judgment` (`JudgmentService`); never default-on.
   */
  readonly answerForMe?: Omit<AnswerForMeOptions, "humanFallback">;
}

/**
 * Top-level policy options accepted by `ReactiveAgentBuilder.withPolicy()`.
 */
export interface PolicyOptions {
  /** Per-tool policy, budget, identity, cost, and approval configuration. */
  readonly tools?: RuntimeToolPolicyOptions;
  /** Declarative network/egress policy flags enforced fail-closed at the policy gate boundary. */
  readonly egress?: NetworkEgressPolicyOptions;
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

const NETWORK_TOOL_NAMES = new Set(["http-get", "web-search"]);

function normalizeHostname(rawHost: string): string {
  const lower = rawHost.toLowerCase();
  return lower.startsWith("[") && lower.endsWith("]")
    ? lower.slice(1, -1)
    : lower;
}

function matchHostPattern(pattern: string, hostname: string): boolean {
  const p = normalizeHostname(pattern.trim());
  const h = normalizeHostname(hostname);
  if (p.length === 0) return false;
  if (p === h) return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(2);
    return suffix.length > 0 && h.endsWith(`.${suffix}`);
  }
  return false;
}

function extractNetworkUrl(
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  const rawUrl =
    typeof args.url === "string"
      ? args.url
      : typeof args.endpoint === "string"
        ? args.endpoint
        : undefined;
  if (rawUrl === undefined) return undefined;
  if (NETWORK_TOOL_NAMES.has(toolName)) return rawUrl;
  return /^https?:\/\//i.test(rawUrl) ? rawUrl : undefined;
}

/**
 * Evaluate declarative {@link NetworkEgressPolicyOptions} against a tool
 * request. Returns a deny decision when egress is blocked, or `null` when
 * permitted (fail-closed on invalid URLs, disallowed schemes, private/reserved
 * addresses, denied hosts, or hosts outside `allowedHosts`).
 */
function evaluateNetworkEgress(
  egress: NetworkEgressPolicyOptions,
  req: ToolPolicyRequest,
): ToolPolicyDecision | null {
  const targetUrl = extractNetworkUrl(req.toolName, req.arguments);
  const isNetworkTool =
    NETWORK_TOOL_NAMES.has(req.toolName) || targetUrl !== undefined;
  if (!isNetworkTool) return null;

  if (egress.allowOutbound === false) {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Network egress denied by policy for tool "${req.toolName}" (allowOutbound is false).`,
    };
  }

  if (targetUrl === undefined) return null;

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Network egress denied for tool "${req.toolName}": invalid URL "${targetUrl}" (fail-closed).`,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Network egress denied for tool "${req.toolName}": unsupported protocol "${parsed.protocol}" (fail-closed).`,
    };
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (hostname.length === 0) {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Network egress denied for tool "${req.toolName}": empty target hostname (fail-closed).`,
    };
  }

  if (egress.allowPrivate !== true) {
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      isMetadataOrLinkLocalIp(hostname) ||
      isPrivateOrReservedIp(hostname)
    ) {
      return {
        decision: "deny",
        kind: "policy-denied",
        reason: `Network egress denied for tool "${req.toolName}": private or reserved target "${hostname}" (allowPrivate is false).`,
      };
    }
  }

  if (
    egress.deniedHosts !== undefined &&
    egress.deniedHosts.some((pattern) => matchHostPattern(pattern, hostname))
  ) {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Network egress denied for tool "${req.toolName}": host "${hostname}" is in deniedHosts.`,
    };
  }

  if (
    egress.allowedHosts !== undefined &&
    !egress.allowedHosts.some((pattern) => matchHostPattern(pattern, hostname))
  ) {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Network egress denied for tool "${req.toolName}": host "${hostname}" is not in allowedHosts.`,
    };
  }

  return null;
}

/**
 * Persist a structured grant/deny record through the existing
 * `IdentityService.audit` (`AuditLogger`) seam when `IdentityService` is
 * present in context. Absent service or audit failure is a non-fatal no-op so
 * enforcement remains uninterrupted; fiber interruption is preserved.
 */
function persistAuditEntry(entry: {
  readonly agentId: string;
  readonly sessionId: string;
  readonly action: string;
  readonly resource: string;
  readonly result: "success" | "failure" | "denied";
  readonly metadata: Record<string, unknown>;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const identityOpt = yield* Effect.serviceOption(IdentityService);
    if (Option.isNone(identityOpt)) return;
    yield* Effect.suspend(() => identityOpt.value.audit(entry)).pipe(
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.void,
      ),
    );
  });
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
  | Layer.Layer<ToolPolicyGate | ToolApprovalGate | TrustGrantStore>
  | Layer.Layer<ToolPolicyGate | ToolApprovalGate>
  | Layer.Layer<ToolPolicyGate | TrustGrantStore>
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
        budgetNeutral = false,
      ): Effect.Effect<
        { readonly decision: ToolPolicyDecision; readonly rule?: string },
        never
      > =>
        Effect.gen(function* () {
          // 1. Identity authorization check (before base gate increments budget)
          if (!identityDisabled) {
            const identityOpt = yield* Effect.serviceOption(IdentityService);
            if (Option.isNone(identityOpt)) {
              if (identityRequired) {
                return {
                  rule: "identity",
                  decision: {
                    decision: "deny",
                    kind: "policy-denied",
                    reason:
                      "Identity authorization enabled by tool policy, but IdentityService is not provided — denied (fail-closed).",
                  },
                };
              }
            } else {
              const resourceResult = yield* Effect.try(() =>
                resourceForTool(req.toolName),
              ).pipe(Effect.either);
              if (Either.isLeft(resourceResult)) {
                return {
                  rule: "identity",
                  decision: {
                    decision: "deny",
                    kind: "policy-denied",
                    reason: `Tool policy resourceForTool mapper failed for "${req.toolName}" — denied (fail-closed).`,
                  },
                };
              }
              const resource = resourceResult.right;
              if (typeof resource !== "string" || resource.length === 0) {
                return {
                  rule: "identity",
                  decision: {
                    decision: "deny",
                    kind: "policy-denied",
                    reason: `Tool policy resourceForTool returned an invalid resource for "${req.toolName}" — denied (fail-closed).`,
                  },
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
                return { rule: "identity", decision: authzDenial };
              }
            }
          }

          // 2. Cost budget check (before base gate increments budget)
          if (!costDisabled) {
            const costOpt = yield* Effect.serviceOption(CostService);
            if (Option.isNone(costOpt)) {
              if (costRequired) {
                return {
                  rule: "cost",
                  decision: {
                    decision: "deny",
                    kind: "policy-denied",
                    reason:
                      "Cost budget check enabled by tool policy, but CostService is not provided — denied (fail-closed).",
                  },
                };
              }
            } else {
              const matched = resolvePolicyRule(options.rules, req.toolName);
              const estimatedCost = matched?.rule.costPerCall ?? defaultEstimatedCost;
              if (!Number.isFinite(estimatedCost) || estimatedCost < 0) {
                return {
                  rule: "cost",
                  decision: {
                    decision: "deny",
                    kind: "policy-denied",
                    reason: `Tool "${req.toolName}" has an invalid estimated cost (${String(estimatedCost)}) — denied (fail-closed).`,
                  },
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
                return { rule: "cost", decision: costDenial };
              }
            }
          }

          // 2.5. Declarative network egress check (before base gate increments budget)
          if (options.egress !== undefined) {
            const egressDenial = evaluateNetworkEgress(options.egress, req);
            if (egressDenial !== null) {
              return { rule: "egress", decision: egressDenial };
            }
          }

          // 3. Base per-tool policy rules and atomic call/cost budgets
          const matchedRule = resolvePolicyRule(options.rules, req.toolName);
          const ambientWorkspaceRoot =
            req.workspaceRoot !== undefined
              ? req.workspaceRoot
              : yield* currentFileRoot;
          const enrichedReq: ToolPolicyRequest = {
            ...req,
            ...(ambientWorkspaceRoot !== undefined && ambientWorkspaceRoot.length > 0
              ? { workspaceRoot: ambientWorkspaceRoot }
              : {}),
            ...(req.botId === undefined ? { botId: req.agentId } : {}),
          };
          const baseDecision =
            budgetNeutral && baseGate.inspect !== undefined
              ? yield* baseGate.inspect(enrichedReq)
              : yield* baseGate.evaluate(enrichedReq);
          return {
            rule: matchedRule?.pattern ?? "default",
            decision: baseDecision,
          };
        });

      const inspect = (
        req: ToolPolicyRequest,
      ): Effect.Effect<ToolPolicyDecision, never> =>
        evaluateRaw(req, true).pipe(Effect.map(({ decision }) => decision));

      const evaluate = (
        req: ToolPolicyRequest,
      ): Effect.Effect<ToolPolicyDecision, never> =>
        evaluateRaw(req).pipe(
          Effect.tap(({ decision, rule }) =>
            persistAuditEntry({
              agentId: req.agentId,
              sessionId: req.sessionId,
              action: `tool.policy.${decision.decision}`,
              resource: `tools/${req.toolName}`,
              result: decision.decision === "deny" ? "denied" : "success",
              metadata: {
                gate: "ToolPolicyGate",
                toolName: req.toolName,
                decision: decision.decision,
                runId: req.sessionId,
                ...(rule !== undefined ? { rule } : {}),
                ...(decision.kind !== undefined ? { kind: decision.kind } : {}),
                ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
              },
            }),
          ),
          Effect.tap(({ decision }) => {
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
          Effect.map(({ decision }) => decision),
        );

      return {
        evaluate,
        inspect,
        rollback: baseGate.rollback,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      };
    }),
  );

  const trustStoreOptLayer =
    options.trustGrantStore !== undefined
      ? Layer.succeed(TrustGrantStore, options.trustGrantStore)
      : undefined;

  if (options.onApprove === undefined) {
    return trustStoreOptLayer !== undefined
      ? Layer.merge(policyLayer, trustStoreOptLayer)
      : policyLayer;
  }

  const onApprove = options.onApprove;
  const approvalLayer = Layer.succeed(ToolApprovalGate, {
    authorize: (req: ToolApprovalRequest) =>
      invokeOnApprove(onApprove, req).pipe(
        Effect.tap((decision) =>
          persistAuditEntry({
            agentId: req.agentId,
            sessionId: req.sessionId,
            action: decision.approved
              ? "tool.approval.grant"
              : "tool.approval.deny",
            resource: `tools/${req.toolName}`,
            result: decision.approved ? "success" : "denied",
            metadata: {
              gate: "ToolApprovalGate",
              toolName: req.toolName,
              decision: decision.approved ? "grant" : "deny",
              runId: req.sessionId,
              ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
            },
          }),
        ),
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

  const policyAndApproval = Layer.merge(policyLayer, approvalLayer);
  return trustStoreOptLayer !== undefined
    ? Layer.merge(policyAndApproval, trustStoreOptLayer)
    : policyAndApproval;
}

/**
 * Ensure a {@link TrustGrantStore} service is available in `base`.
 *
 * Preserves any ambient `TrustGrantStore` already provided by `base` (such as
 * `.withLayers(makeTrustGrantStoreLayer(...))` or `toolPolicy.trustGrantStore`),
 * and falls back to a fresh in-memory `makeTrustGrantStore()` for the agent
 * runtime when absent.
 */
export function ensureTrustGrantStoreLayer(
  base: Layer.Layer<unknown, unknown, unknown>,
): Layer.Layer<unknown, unknown, unknown> {
  const fallback = Layer.effect(
    TrustGrantStore,
    Effect.gen(function* () {
      const existing = yield* Effect.serviceOption(TrustGrantStore);
      return Option.isSome(existing) ? existing.value : yield* makeTrustGrantStore();
    }),
  ).pipe(Layer.provide(base));
  return Layer.merge(base, fallback);
}
