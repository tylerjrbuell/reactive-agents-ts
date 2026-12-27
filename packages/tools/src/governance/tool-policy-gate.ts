/**
 * governance/tool-policy-gate.ts — service-layer per-tool policy & budget choke.
 *
 * Optional Effect service (`ToolPolicyGate`) consulted inside `ToolService.execute`
 * before `ToolApprovalGate` and before tool handler execution. Resolved via
 * `Effect.serviceOption(ToolPolicyGate)` so:
 *   - unprovided → zero change to existing behavior (opt-in);
 *   - provided   → every execute path (kernel + direct) enforces per-tool
 *     allow / deny / require-approval rules and atomic call / cost budgets,
 *     failing closed on policy denial, budget exhaustion, crash, defect,
 *     timeout, or malformed decision.
 */
import { Cause, Context, Effect, Layer, Option, Ref } from "effect";
import {
  TrustGrantStore,
  type MCPToolAnnotationsLike,
  type MCPTrustMode,
  type PauseReasonKind,
  type TrustGrant,
  type TrustGrantId,
  type TrustGrantStoreService,
  type TrustScope,
} from "@reactive-agents/core";
import type { ToolEffect } from "../read-only.js";
import { resolveEffectiveMCPTrustMode } from "../mcp/read-only-classification.js";
import type { ShellCommandEffectGrants } from "../skills/shell-command-effect.js";
import {
  resolvePosturePolicyConfig,
  type ApprovalPosture,
  type PosturePolicyOptions,
} from "./approval-posture.js";
import {
  checkMcpGrantRugPull,
  checkSafeFloor,
  derivePauseReasonKind,
  formatExpiredGrantReason,
  matchTrustGrant,
} from "./trust-grant-matcher.js";

const TOOL_EFFECTS: ReadonlyArray<ToolEffect> = ["read", "write", "destructive", "unknown"];
const PAUSE_REASON_KINDS: ReadonlyArray<PauseReasonKind> = [
  "mcp-untrusted-readonly-hint",
  "mcp-unannotated",
  "mcp-annotations-changed",
  "shell-unknown-runner",
  "grant-expired",
  "write",
  "destructive",
];
const TRUST_SCOPES: ReadonlyArray<TrustScope> = ["session", "bot", "workspace", "global"];

/** Action a tool policy rule or gate evaluation can return. */
export type ToolPolicyAction = "allow" | "deny" | "require-approval";

/** Budget accounting scope for a tool policy rule. */
export type ToolPolicyScope = "session" | "agent" | "global";

/** Request passed to {@link ToolPolicyGate.evaluate} and {@link ToolPolicyGate.rollback}. */
export interface ToolPolicyRequest {
  readonly toolName: string;
  readonly riskLevel: string | undefined;
  readonly requiresApproval: boolean;
  readonly arguments: Record<string, unknown>;
  readonly agentId: string;
  readonly sessionId: string;
  /**
   * Effect of THIS call (`resolveToolEffect`), resolved by `ToolService.execute`.
   * Consulted by {@link ToolPolicyConfig.effects}.
   */
  readonly effect?: ToolEffect;
  /** Active workspace root for workspace-scoped grants and Safe Floor confinement. */
  readonly workspaceRoot?: string;
  /** Bot/agent identifier for `bot`-scoped TrustGrants (defaults to `agentId`). */
  readonly botId?: string;
  /** Originating MCP server name when evaluating an MCP tool call. */
  readonly mcpServer?: string;
  /** Server-supplied MCP tool annotations for Safe Floor and rug-pull checks. */
  readonly annotations?: MCPToolAnnotationsLike;
  /** Deterministic SHA-256 digest of MCP annotations + static effect. */
  readonly annotationsHash?: string;
  /** Deterministic SHA-256 digest over MCP name, description, inputSchema, and annotations. */
  readonly definitionsHash?: string;
  /** Optional MCP tool description for rug-pull verification when `definitionsHash` is omitted. */
  readonly toolDescription?: string;
  /** Optional MCP tool inputSchema for rug-pull verification when `definitionsHash` is omitted. */
  readonly toolInputSchema?: unknown;
  /** Explicit MCP trustMode declared on the originating server (absent when unset). */
  readonly mcpTrustMode?: MCPTrustMode;
  /** True when the originating MCP server was explicitly installed by the user (not repo-local). */
  readonly mcpUserInstalled?: boolean;
  /** Additional shell command effect grants (workspace roots, cortex ops, etc.). */
  readonly shellGrants?: ShellCommandEffectGrants;
  /** Optional per-call cost charged against a matching TrustGrant's `maxCost`. */
  readonly estimatedCost?: number;
  /** Optional clock override (epoch ms) for deterministic TTL checks in tests. */
  readonly now?: number;
}

/** Decision returned by {@link ToolPolicyGate.evaluate}. */
export interface ToolPolicyDecision {
  readonly decision: ToolPolicyAction;
  /**
   * The call's effect, echoed when the gate has `effects` rules configured and
   * the request carried one. Absent otherwise.
   */
  readonly effect?: ToolEffect;
  /**
   * `true` only when the decision is `allow` AND an exact, glob, `effects`
   * rule, or active `TrustGrant` matched. Absent for a bare `defaultAction`
   * fallthrough and for every non-allow decision. An explicit allow lifts the
   * static `ToolDefinition.requiresApproval` flag (see `combineApprovalVerdict`).
   */
  readonly explicit?: boolean;
  /** Structured denial kind surfaced as `ToolAuthorizationError.reason`. */
  readonly kind?: "policy-denied" | "budget-exceeded";
  /** Human-readable explanation surfaced in `ToolAuthorizationError.message`. */
  readonly reason?: string;
  /** Structured reason why a call paused for approval. */
  readonly pauseReasonKind?: PauseReasonKind;
  /** Identifier of the active TrustGrant that authorized the call. */
  readonly matchedGrantId?: TrustGrantId;
  /** Scope of the active TrustGrant that authorized the call. */
  readonly matchedGrantScope?: TrustScope;
  /** Canonical target string of the active TrustGrant that authorized the call. */
  readonly matchedGrantTarget?: string;
  /** Snapshot of an expired or exhausted TrustGrant when `pauseReasonKind === "grant-expired"`. */
  readonly expiredGrant?: TrustGrant;
  /** `true` when the non-overridable Safe Floor guard triggered. */
  readonly safeFloor?: boolean;
}

/** Per-tool policy and budget rule configuration. */
export interface ToolPolicyRule {
  /** Action taken when this rule matches. Defaults to `"allow"`. */
  readonly action?: ToolPolicyAction;
  /** Optional denial message when `action === "deny"`. */
  readonly reason?: string;
  /** Maximum permitted invocations within `scope` (must be finite and >= 0). */
  readonly maxCalls?: number;
  /** Maximum permitted cumulative cost within `scope` (must be finite and >= 0). */
  readonly maxCost?: number;
  /**
   * Cost charged per invocation (must be finite and >= 0).
   * Defaults to `1` when `maxCost` is configured and `costPerCall` is omitted;
   * otherwise defaults to `0`.
   */
  readonly costPerCall?: number;
  /** Accounting scope for `maxCalls` and `maxCost`. Defaults to `"session"`. */
  readonly scope?: ToolPolicyScope;
}

/** Configuration for {@link makeToolPolicyGate} and {@link makeToolPolicyGateLayer}. */
export interface ToolPolicyConfig {
  /**
   * Per-tool rules keyed by exact tool name or wildcard glob pattern (supporting `*`).
   * Exact matches take precedence over wildcard matches; among wildcards, the
   * most specific pattern (longest non-wildcard literal length, then longest
   * pattern length) wins deterministically.
   */
  readonly rules?: Readonly<Record<string, ToolPolicyRule>>;
  /**
   * Rules keyed by the call's {@link ToolEffect}. Precedence: exact name rule >
   * most specific glob rule > `effects[effect]` > `defaultAction`. Budgets on an
   * effect rule are counted per tool name, like any rule.
   */
  readonly effects?: Partial<Readonly<Record<ToolEffect, ToolPolicyRule>>>;
  /** Action when no rule matches a tool name or effect. Defaults to `"allow"`. */
  readonly defaultAction?: "allow" | "deny";
  /**
   * Approval posture preset (see {@link resolvePosturePolicyConfig}). Explicit
   * `rules`, `effects` and `defaultAction` here override the preset.
   */
  readonly posture?: ApprovalPosture;
  /** Options refining {@link ToolPolicyConfig.posture}. */
  readonly postureOptions?: PosturePolicyOptions;
  /** Optional denial reason used when `defaultAction === "deny"`. */
  readonly defaultReason?: string;
  /** Default budget accounting scope for rules omitting `scope`. Defaults to `"session"`. */
  readonly defaultScope?: ToolPolicyScope;
  /** Optional timeout in milliseconds for `evaluate`. Exceeding it fails closed. */
  readonly timeoutMs?: number;
  /**
   * Optional scoped TrustGrant store consulted inside `evaluate` and `inspect`.
   * When omitted, `ToolPolicyGate` also auto-consults `Effect.serviceOption(TrustGrantStore)`.
   */
  readonly trustGrantStore?: TrustGrantStoreService;
}

/** Recorded usage counters for a single tool budget bucket. */
export interface ToolUsageRecord {
  readonly calls: number;
  readonly cost: number;
}

/** Lookup key for {@link ToolPolicyGateHandle.getUsage}. */
export interface ToolUsageKey {
  readonly toolName: string;
  readonly agentId: string;
  readonly sessionId: string;
  /** Effect of the calls being inspected; selects the same `effects` rule `evaluate` used. */
  readonly effect?: ToolEffect;
}

/** Filter for {@link ToolPolicyGateHandle.reset}. Omit all fields to reset all usage. */
export interface ToolPolicyResetFilter {
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly toolName?: string;
}

/**
 * Optional per-tool policy and budget enforcement service.
 *
 * When provided to the `ToolService` layer, `ToolService.execute` consults it
 * before `ToolApprovalGate` and before handler execution, failing closed with
 * `ToolAuthorizationError` on deny, budget exhaustion, crash, defect, timeout,
 * or invalid decision shape.
 */
export class ToolPolicyGate extends Context.Tag("ToolPolicyGate")<
  ToolPolicyGate,
  {
    readonly evaluate: (
      req: ToolPolicyRequest,
    ) => Effect.Effect<ToolPolicyDecision, never>;
    /**
     * Optional side-effect-free decision. Resolves rules and `effects` exactly
     * like `evaluate` but never consumes or reads budgets, so the kernel
     * approval gate can ask for a decision without double-counting. A rule with
     * budgets and action `allow` inspects as `allow`; budgets bind at execute.
     */
    readonly inspect?: (
      req: ToolPolicyRequest,
    ) => Effect.Effect<ToolPolicyDecision, never>;
    /**
     * Optional rollback hook invoked by `ToolService.execute` when a policy
     * allowed or escalated a call (`"allow"` / `"require-approval"`), reserving
     * budget, and `ToolApprovalGate` subsequently denied or was absent.
     */
    readonly rollback?: (req: ToolPolicyRequest) => Effect.Effect<void, never>;
    /**
     * Optional timeout in milliseconds for `evaluate`. When exceeded,
     * `evaluateToolPolicyGate` denies execution (fail-closed).
     */
    readonly timeoutMs?: number;
  }
>() {}

/**
 * Concrete handle returned by {@link makeToolPolicyGate}, extending the
 * {@link ToolPolicyGate} service shape with usage inspection and reset controls.
 */
export interface ToolPolicyGateHandle
  extends Context.Tag.Service<typeof ToolPolicyGate> {
  readonly rollback: (req: ToolPolicyRequest) => Effect.Effect<void, never>;
  /** Reset recorded usage counters matching the optional filter (or all counters if omitted). */
  readonly reset: (filter?: ToolPolicyResetFilter) => Effect.Effect<void, never>;
  /** Inspect recorded usage counters for a given `(toolName, agentId, sessionId)` key. */
  readonly getUsage: (key: ToolUsageKey) => Effect.Effect<ToolUsageRecord, never>;
}

/**
 * Match a tool name against a policy pattern supporting `*` wildcard segments.
 *
 * @param pattern - Exact tool name or glob pattern containing `*`
 * @param toolName - Concrete tool name to test
 * @returns `true` if `toolName` matches `pattern`
 */
export function matchToolPolicyPattern(
  pattern: string,
  toolName: string,
): boolean {
  if (pattern === toolName) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
  return regex.test(toolName);
}

interface MatchedRule {
  readonly pattern: string;
  readonly rule: ToolPolicyRule;
}

/**
 * Resolve the highest-precedence rule for `toolName`:
 * exact match > wildcard with most non-`*` characters > longest pattern > lexicographical order.
 */
function resolvePolicyRule(
  rules: Readonly<Record<string, ToolPolicyRule>> | undefined,
  toolName: string,
): MatchedRule | undefined {
  if (!rules) return undefined;
  if (Object.prototype.hasOwnProperty.call(rules, toolName)) {
    const exact = rules[toolName];
    if (exact !== undefined) {
      return { pattern: toolName, rule: exact };
    }
  }

  let best: MatchedRule | undefined;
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

/**
 * Name rules first (exact > glob), then the `effects` rule for the call's
 * effect. The synthetic pattern `effect:<effect>` names it in denial reasons.
 */
function resolveEffectiveRule(
  config: ToolPolicyConfig,
  toolName: string,
  effect: ToolEffect | undefined,
): MatchedRule | undefined {
  const byName = resolvePolicyRule(config.rules, toolName);
  if (byName !== undefined || effect === undefined) return byName;
  const rule = config.effects?.[effect];
  return rule === undefined ? undefined : { pattern: `effect:${effect}`, rule };
}

/** Validate and normalize a raw policy decision at runtime (fail-closed on malformed shape). */
function normalizePolicyDecision(raw: unknown): ToolPolicyDecision {
  if (typeof raw !== "object" || raw === null) {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: "Tool policy gate returned invalid decision — denied (fail-closed)",
    };
  }
  const decisionVal = (raw as { decision?: unknown }).decision;
  if (
    decisionVal !== "allow" &&
    decisionVal !== "deny" &&
    decisionVal !== "require-approval"
  ) {
    return {
      decision: "deny",
      kind: "policy-denied",
      reason: `Tool policy gate returned invalid decision "${String(decisionVal)}" — denied (fail-closed)`,
    };
  }
  const rawKind = (raw as { kind?: unknown }).kind;
  const kind: "policy-denied" | "budget-exceeded" | undefined =
    rawKind === "policy-denied" || rawKind === "budget-exceeded"
      ? rawKind
      : undefined;
  const rawReason = (raw as { reason?: unknown }).reason;
  const reason = typeof rawReason === "string" ? rawReason : undefined;

  const rawEffect = (raw as { effect?: unknown }).effect;
  const effect = TOOL_EFFECTS.find((e) => e === rawEffect);

  const explicit =
    decisionVal === "allow" && (raw as { explicit?: unknown }).explicit === true;

  const rawPauseKind = (raw as { pauseReasonKind?: unknown }).pauseReasonKind;
  const pauseReasonKind = PAUSE_REASON_KINDS.find((k) => k === rawPauseKind);

  const rawGrantId = (raw as { matchedGrantId?: unknown }).matchedGrantId;
  const matchedGrantId =
    typeof rawGrantId === "string" ? (rawGrantId as TrustGrantId) : undefined;

  const rawGrantScope = (raw as { matchedGrantScope?: unknown }).matchedGrantScope;
  const matchedGrantScope = TRUST_SCOPES.find((s) => s === rawGrantScope);

  const rawGrantTarget = (raw as { matchedGrantTarget?: unknown }).matchedGrantTarget;
  const matchedGrantTarget = typeof rawGrantTarget === "string" ? rawGrantTarget : undefined;

  const rawExpired = (raw as { expiredGrant?: unknown }).expiredGrant;
  const expiredGrant =
    typeof rawExpired === "object" &&
    rawExpired !== null &&
    typeof (rawExpired as { id?: unknown }).id === "string" &&
    typeof (rawExpired as { target?: unknown }).target === "string"
      ? (rawExpired as TrustGrant)
      : undefined;

  const safeFloor = (raw as { safeFloor?: unknown }).safeFloor === true;

  return {
    decision: decisionVal,
    ...(effect !== undefined ? { effect } : {}),
    ...(explicit ? { explicit: true } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(pauseReasonKind !== undefined ? { pauseReasonKind } : {}),
    ...(matchedGrantId !== undefined ? { matchedGrantId } : {}),
    ...(matchedGrantScope !== undefined ? { matchedGrantScope } : {}),
    ...(matchedGrantTarget !== undefined ? { matchedGrantTarget } : {}),
    ...(expiredGrant !== undefined ? { expiredGrant } : {}),
    ...(safeFloor ? { safeFloor: true } : {}),
  };
}

/**
 * Evaluate a {@link ToolPolicyGate} with fail-closed semantics:
 * a synchronous throw, defect, failure, `timeoutMs` expiry, or malformed
 * decision always resolves to `{ decision: "deny", kind: "policy-denied", reason }`
 * rather than crashing or allowing execution. Fiber interruption is preserved.
 *
 * @param gate - The resolved ToolPolicyGate service implementation
 * @param req - The tool policy request to evaluate
 * @returns Effect yielding a validated ToolPolicyDecision (never fails)
 */
export function evaluateToolPolicyGate(
  gate: Context.Tag.Service<typeof ToolPolicyGate>,
  req: ToolPolicyRequest,
): Effect.Effect<ToolPolicyDecision, never> {
  const base = Effect.suspend(() => gate.evaluate(req));
  const bounded =
    gate.timeoutMs !== undefined &&
    Number.isFinite(gate.timeoutMs) &&
    gate.timeoutMs > 0
      ? base.pipe(
          Effect.timeoutTo({
            duration: gate.timeoutMs,
            onSuccess: (decision) => decision,
            onTimeout: (): ToolPolicyDecision => ({
              decision: "deny",
              kind: "policy-denied",
              reason: `Tool policy gate timed out after ${gate.timeoutMs}ms — denied (fail-closed)`,
            }),
          }),
        )
      : base;

  return bounded.pipe(
    Effect.map(normalizePolicyDecision),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed<ToolPolicyDecision>({
            decision: "deny",
            kind: "policy-denied",
            reason: `Tool policy gate failed (${Cause.pretty(cause)}) — denied (fail-closed)`,
          }),
    ),
  );
}

/**
 * Ask a {@link ToolPolicyGate} for a budget-neutral decision, fail-closed like
 * {@link evaluateToolPolicyGate}: throw, defect, failure, `timeoutMs` expiry or
 * malformed decision resolves to `deny` / `policy-denied`. Interruption is
 * preserved.
 *
 * @param gate - The resolved ToolPolicyGate service implementation
 * @param req - The tool policy request to inspect
 * @returns the decision, or `undefined` when the gate has no `inspect`
 */
export function inspectToolPolicyGate(
  gate: Context.Tag.Service<typeof ToolPolicyGate>,
  req: ToolPolicyRequest,
): Effect.Effect<ToolPolicyDecision | undefined, never> {
  const inspectFn = gate.inspect;
  if (inspectFn === undefined) return Effect.succeed(undefined);
  return evaluateToolPolicyGate({ ...gate, evaluate: inspectFn }, req);
}

/**
 * Merge a `posture` preset under the caller's explicit settings: caller
 * `rules` keys, per-effect `effects` and `defaultAction` win over the preset.
 */
function applyPosture(config: ToolPolicyConfig): ToolPolicyConfig {
  if (config.posture === undefined) return config;
  const preset = resolvePosturePolicyConfig(config.posture, config.postureOptions);
  return {
    ...config,
    rules: { ...preset.rules, ...config.rules },
    effects: { ...preset.effects, ...config.effects },
    defaultAction: config.defaultAction ?? preset.defaultAction,
  };
}

/** Round accumulated cost to 12 significant digits to avoid IEEE-754 drift (e.g. 0.1 + 0.2 > 0.3). */
function normalizeCost(value: number): number {
  if (value === 0) return 0;
  return Number(value.toPrecision(12));
}

function isInvalidNonNegativeLimit(value: number | undefined): boolean {
  return value !== undefined && (!Number.isFinite(value) || value < 0);
}

interface StoredUsageEntry {
  readonly scope: ToolPolicyScope;
  readonly agentId: string | undefined;
  readonly sessionId: string | undefined;
  readonly toolName: string;
  readonly calls: number;
  readonly cost: number;
}

function makeBucketKey(
  scope: ToolPolicyScope,
  agentId: string,
  sessionId: string,
  toolName: string,
): string {
  switch (scope) {
    case "global":
      return `global\0\0\0${toolName}`;
    case "agent":
      return `agent\0${agentId}\0\0${toolName}`;
    case "session":
      return `session\0${agentId}\0${sessionId}\0${toolName}`;
  }
}

function effectiveCostPerCall(rule: ToolPolicyRule | undefined): number {
  if (rule?.costPerCall !== undefined) return rule.costPerCall;
  if (rule?.maxCost !== undefined) return 1;
  return 0;
}

/**
 * Create a `Ref`-backed atomic {@link ToolPolicyGateHandle} enforcing per-tool
 * allow/deny/require-approval rules and call/cost budgets across `session`,
 * `agent`, or `global` scopes.
 *
 * Budget checks and reservations execute atomically inside `Ref.modify` so
 * concurrent tool invocations cannot race past `maxCalls` or `maxCost`.
 * Invalid numeric limits (`NaN`, `Infinity`, negative values) fail closed.
 *
 * @param config - Per-tool rules, defaults, and optional timeout
 * @returns Effect producing a {@link ToolPolicyGateHandle}
 */
export function makeToolPolicyGate(
  rawConfig: ToolPolicyConfig = {},
): Effect.Effect<ToolPolicyGateHandle, never> {
  const config = applyPosture(rawConfig);
  return Effect.gen(function* () {
    const usageRef = yield* Ref.make(new Map<string, StoredUsageEntry>());
    const layerStoreOpt = yield* Effect.serviceOption(TrustGrantStore);
    const layerStore = Option.isSome(layerStoreOpt) ? layerStoreOpt.value : undefined;
    const defaultAction = config.defaultAction ?? "allow";
    const defaultScope: ToolPolicyScope = config.defaultScope ?? "session";

    const resolveStore = (): Effect.Effect<TrustGrantStoreService | undefined, never> =>
      config.trustGrantStore !== undefined
        ? Effect.succeed(config.trustGrantStore)
        : Effect.map(Effect.serviceOption(TrustGrantStore), (opt) =>
            Option.isSome(opt) ? opt.value : layerStore,
          );

    const attachEffect = (
      req: ToolPolicyRequest,
      d: ToolPolicyDecision,
    ): ToolPolicyDecision =>
      config.effects !== undefined && req.effect !== undefined
        ? { ...d, effect: req.effect }
        : d;

    const evaluateWithLattice = (
      req: ToolPolicyRequest,
      isInspect: boolean,
    ): Effect.Effect<ToolPolicyDecision, never> =>
      Effect.gen(function* () {
        const store = yield* resolveStore();
        const latticeActive = rawConfig.posture !== undefined || store !== undefined;

        if (!latticeActive) {
          const base = isInspect ? yield* inspectLegacy(req) : yield* evaluateRule(req);
          return attachEffect(req, base);
        }

        const now = req.now ?? Date.now();
        const nameRule = resolvePolicyRule(config.rules, req.toolName);
        const effectRule = req.effect !== undefined ? config.effects?.[req.effect] : undefined;
        const postureDenies =
          nameRule?.rule.action === "deny" ||
          (nameRule === undefined &&
            (effectRule?.action === "deny" ||
              (effectRule === undefined && defaultAction === "deny")));

        // Step 1a: MCP annotationsHash rug-pull check (ahead of Safe Floor so user
        // sees `mcp-annotations-changed` + server/tool message while still pausing/denying).
        if (store !== undefined) {
          const allGrants = yield* store.list({
            includeExpired: true,
            includeRevoked: false,
            now,
          });
          const rugPull = checkMcpGrantRugPull(allGrants, req, now);
          if (rugPull !== undefined) {
            const sf = checkSafeFloor(req);
            return attachEffect(req, {
              decision: postureDenies ? "deny" : "require-approval",
              ...(postureDenies ? { kind: "policy-denied" as const } : {}),
              pauseReasonKind: rugPull.pauseReasonKind,
              reason: rugPull.reason,
              ...(sf.hit ? { safeFloor: true } : {}),
            });
          }
        }

        // Step 1b: Safe Floor (non-overridable by any TrustGrant or posture default).
        const safeFloor = checkSafeFloor(req);
        if (safeFloor.hit) {
          if (nameRule?.rule.action === "deny") {
            return attachEffect(req, {
              decision: "deny",
              kind: "policy-denied",
              safeFloor: true,
              pauseReasonKind: safeFloor.pauseReasonKind,
              reason:
                nameRule.rule.reason ??
                `Tool "${req.toolName}" denied by policy rule "${nameRule.pattern}".`,
            });
          }
          if (
            rawConfig.posture === "read-only" ||
            (nameRule === undefined && effectRule?.action === "deny") ||
            (nameRule === undefined && effectRule === undefined && defaultAction === "deny")
          ) {
            return attachEffect(req, {
              decision: "deny",
              kind: "policy-denied",
              safeFloor: true,
              pauseReasonKind: safeFloor.pauseReasonKind,
              reason: effectRule?.reason ?? config.defaultReason ?? safeFloor.reason,
            });
          }
          return attachEffect(req, {
            decision: "require-approval",
            safeFloor: true,
            pauseReasonKind: safeFloor.pauseReasonKind,
            reason: safeFloor.reason,
          });
        }

        // Step 2 & Step 3: Explicit Deny / Explicit Ask name rules beat Active Allow TrustGrant.
        if (nameRule !== undefined) {
          const ruleAction: ToolPolicyAction = nameRule.rule.action ?? "allow";
          if (ruleAction === "deny") {
            return attachEffect(req, {
              decision: "deny",
              kind: "policy-denied",
              reason:
                nameRule.rule.reason ??
                `Tool "${req.toolName}" denied by policy rule "${nameRule.pattern}".`,
            });
          }
          if (ruleAction === "require-approval") {
            const base = isInspect ? yield* inspectLegacy(req) : yield* evaluateRule(req);
            return attachEffect(
              req,
              base.decision === "require-approval"
                ? { ...base, pauseReasonKind: derivePauseReasonKind(req, base.pauseReasonKind) }
                : base,
            );
          }
          // Static explicit allow rule in config.rules (e.g. exact name rule or posture preset rule).
          const base = isInspect ? yield* inspectLegacy(req) : yield* evaluateRule(req);
          return attachEffect(req, base);
        }

        // Step 4: Active Allow (scoped TrustGrant from TrustGrantStore).
        if (store !== undefined) {
          const match = yield* matchTrustGrant(store, req, now);
          if (match.kind === "rug-pull") {
            return attachEffect(req, {
              decision: postureDenies ? "deny" : "require-approval",
              ...(postureDenies ? { kind: "policy-denied" as const } : {}),
              pauseReasonKind: match.pauseReasonKind,
              reason: match.reason,
            });
          }
          if (match.kind === "matched") {
            if (isInspect) {
              return attachEffect(req, {
                decision: "allow",
                explicit: true,
                matchedGrantId: match.grant.id,
                matchedGrantScope: match.grant.scope,
                matchedGrantTarget: match.grant.target,
              });
            }
            const costDelta =
              req.estimatedCost !== undefined &&
              Number.isFinite(req.estimatedCost) &&
              req.estimatedCost > 0
                ? req.estimatedCost
                : 0;
            const usage = yield* store.recordUsage(match.grant.id, costDelta, now);
            if (usage.ok) {
              return attachEffect(req, {
                decision: "allow",
                explicit: true,
                matchedGrantId: usage.grant.id,
                matchedGrantScope: usage.grant.scope,
                matchedGrantTarget: usage.grant.target,
              });
            }
            const expired = usage.grant ?? match.grant;
            return attachEffect(req, {
              decision: postureDenies ? "deny" : "require-approval",
              ...(postureDenies ? { kind: "policy-denied" as const } : {}),
              pauseReasonKind: "grant-expired",
              reason: formatExpiredGrantReason(expired, usage.reason, now),
              expiredGrant: expired,
            });
          }
          if (match.kind === "expired" && !postureDenies) {
            return attachEffect(req, {
              decision: "require-approval",
              pauseReasonKind: "grant-expired",
              reason: match.reason,
              expiredGrant: match.grant,
            });
          }
        }

        // Step 5: Posture Default (effects[effect] / defaultAction).
        // User-installed MCP servers in `auto` / `answer-for-me` default to `trust-hints`
        // when `mcpTrustMode` is unset (auto-allowing readOnlyHint: true lookups including
        // openWorld reads), while explicit MCP writes remain gated unless granted.
        if (
          req.mcpServer !== undefined &&
          (rawConfig.posture === "auto" || rawConfig.posture === "answer-for-me")
        ) {
          const effMode = resolveEffectiveMCPTrustMode(
            { ...(req.mcpTrustMode !== undefined ? { trustMode: req.mcpTrustMode } : {}) },
            { posture: rawConfig.posture, userInstalled: req.mcpUserInstalled === true },
          );
          if (
            effMode === "trust-hints" &&
            req.annotations?.readOnlyHint === true &&
            req.annotations?.destructiveHint !== true
          ) {
            return attachEffect(req, { decision: "allow", explicit: true, effect: "read" });
          }
          if (req.effect === "write" || req.annotations?.readOnlyHint === false) {
            return attachEffect(req, {
              decision: "require-approval",
              pauseReasonKind: "write",
              reason: `MCP tool "${req.toolName}" declares a write effect and requires approval.`,
            });
          }
        }
        const base = isInspect ? yield* inspectLegacy(req) : yield* evaluateRule(req);
        return attachEffect(
          req,
          base.decision === "require-approval"
            ? { ...base, pauseReasonKind: derivePauseReasonKind(req, base.pauseReasonKind) }
            : base,
        );
      });

    const evaluate = (
      req: ToolPolicyRequest,
    ): Effect.Effect<ToolPolicyDecision, never> => evaluateWithLattice(req, false);

    /**
     * Budget-free rule resolution shared by `evaluate` and `inspect`: a terminal
     * deny, or the matched rule and its action when budgets still need checking.
     */
    const resolveRuleAction = (
      req: ToolPolicyRequest,
    ):
      | { readonly terminal: ToolPolicyDecision }
      | {
          readonly terminal?: undefined;
          readonly rule: ToolPolicyRule | undefined;
          readonly action: ToolPolicyAction;
          /** A name or effect rule matched (not a bare `defaultAction`). */
          readonly matched: boolean;
        } => {
      const matched = resolveEffectiveRule(config, req.toolName, req.effect);
      const rule = matched?.rule;
      const action: ToolPolicyAction = rule?.action ?? (matched ? "allow" : defaultAction);

      if (action === "deny") {
        const reason =
          rule?.reason ??
          (matched
            ? `Tool "${req.toolName}" denied by policy rule "${matched.pattern}".`
            : config.defaultReason ??
              `Tool "${req.toolName}" denied by default tool policy.`);
        return { terminal: { decision: "deny", kind: "policy-denied", reason } };
      }

      if (
        isInvalidNonNegativeLimit(rule?.maxCalls) ||
        isInvalidNonNegativeLimit(rule?.maxCost) ||
        isInvalidNonNegativeLimit(rule?.costPerCall)
      ) {
        return {
          terminal: {
            decision: "deny",
            kind: "policy-denied",
            reason: `Tool "${req.toolName}" has an invalid policy budget limit — denied (fail-closed).`,
          },
        };
      }
      return { rule, action, matched: matched !== undefined };
    };

    const inspectLegacy = (
      req: ToolPolicyRequest,
    ): Effect.Effect<ToolPolicyDecision, never> =>
      Effect.sync((): ToolPolicyDecision => {
        const resolved = resolveRuleAction(req);
        return resolved.terminal !== undefined
          ? resolved.terminal
          : {
              decision: resolved.action,
              ...(resolved.action === "allow" && resolved.matched ? { explicit: true } : {}),
              ...(resolved.rule?.reason !== undefined ? { reason: resolved.rule.reason } : {}),
            };
      });

    /**
     * Side-effect-free decision: same rule + TrustGrant lattice resolution as
     * `evaluate`, but never mutates usage counters or calls `recordUsage`.
     */
    const inspect = (
      req: ToolPolicyRequest,
    ): Effect.Effect<ToolPolicyDecision, never> => evaluateWithLattice(req, true);

    const evaluateRule = (
      req: ToolPolicyRequest,
    ): Effect.Effect<ToolPolicyDecision, never> => {
      const resolved = resolveRuleAction(req);
      if (resolved.terminal !== undefined) return Effect.succeed(resolved.terminal);
      const { rule, action, matched } = resolved;

      const scope: ToolPolicyScope = rule?.scope ?? defaultScope;
      const key = makeBucketKey(scope, req.agentId, req.sessionId, req.toolName);
      const costStep = effectiveCostPerCall(rule);

      return Ref.modify(usageRef, (currentMap): [ToolPolicyDecision, Map<string, StoredUsageEntry>] => {
        const existing = currentMap.get(key);
        const currentCalls = existing?.calls ?? 0;
        const currentCost = existing?.cost ?? 0;
        const nextCalls = currentCalls + 1;
        const nextCost = normalizeCost(currentCost + costStep);

        if (rule?.maxCalls !== undefined && nextCalls > rule.maxCalls) {
          return [
            {
              decision: "deny",
              kind: "budget-exceeded",
              reason: `Tool "${req.toolName}" exceeded maxCalls budget (${rule.maxCalls}) for ${scope} scope.`,
            },
            currentMap,
          ];
        }

        if (rule?.maxCost !== undefined && nextCost > rule.maxCost) {
          return [
            {
              decision: "deny",
              kind: "budget-exceeded",
              reason: `Tool "${req.toolName}" exceeded maxCost budget (${rule.maxCost}) for ${scope} scope.`,
            },
            currentMap,
          ];
        }

        const nextMap = new Map(currentMap);
        nextMap.set(key, {
          scope,
          agentId: scope === "global" ? undefined : req.agentId,
          sessionId: scope === "session" ? req.sessionId : undefined,
          toolName: req.toolName,
          calls: nextCalls,
          cost: nextCost,
        });

        return [
          {
            decision: action,
            ...(action === "allow" && matched ? { explicit: true } : {}),
            ...(rule?.reason !== undefined ? { reason: rule.reason } : {}),
          },
          nextMap,
        ];
      });
    };

    const rollback = (req: ToolPolicyRequest): Effect.Effect<void, never> => {
      const matched = resolveEffectiveRule(config, req.toolName, req.effect);
      const rule = matched?.rule;
      const scope: ToolPolicyScope = rule?.scope ?? defaultScope;
      const key = makeBucketKey(scope, req.agentId, req.sessionId, req.toolName);
      const costStep = effectiveCostPerCall(rule);

      return Ref.update(usageRef, (currentMap) => {
        const existing = currentMap.get(key);
        if (!existing) return currentMap;
        const nextCalls = Math.max(0, existing.calls - 1);
        const nextCost = normalizeCost(Math.max(0, existing.cost - costStep));
        const nextMap = new Map(currentMap);
        if (nextCalls === 0 && nextCost === 0) {
          nextMap.delete(key);
        } else {
          nextMap.set(key, {
            ...existing,
            calls: nextCalls,
            cost: nextCost,
          });
        }
        return nextMap;
      });
    };

    const reset = (
      filter?: ToolPolicyResetFilter,
    ): Effect.Effect<void, never> =>
      Ref.update(usageRef, (currentMap) => {
        if (
          !filter ||
          (filter.agentId === undefined &&
            filter.sessionId === undefined &&
            filter.toolName === undefined)
        ) {
          return new Map<string, StoredUsageEntry>();
        }
        const nextMap = new Map<string, StoredUsageEntry>();
        for (const [k, entry] of currentMap.entries()) {
          const matchesTool =
            filter.toolName === undefined || entry.toolName === filter.toolName;
          const matchesAgent =
            filter.agentId === undefined || entry.agentId === filter.agentId;
          const matchesSession =
            filter.sessionId === undefined || entry.sessionId === filter.sessionId;
          if (!(matchesTool && matchesAgent && matchesSession)) {
            nextMap.set(k, entry);
          }
        }
        return nextMap;
      });

    const getUsage = (
      usageKey: ToolUsageKey,
    ): Effect.Effect<ToolUsageRecord, never> => {
      const matched = resolveEffectiveRule(config, usageKey.toolName, usageKey.effect);
      const scope: ToolPolicyScope = matched?.rule.scope ?? defaultScope;
      const key = makeBucketKey(
        scope,
        usageKey.agentId,
        usageKey.sessionId,
        usageKey.toolName,
      );
      return Ref.get(usageRef).pipe(
        Effect.map((m) => {
          const entry = m.get(key);
          return entry
            ? { calls: entry.calls, cost: entry.cost }
            : { calls: 0, cost: 0 };
        }),
      );
    };

    return {
      evaluate,
      inspect,
      rollback,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      reset,
      getUsage,
    };
  });
}

/**
 * Build an Effect Layer providing {@link ToolPolicyGate} backed by
 * {@link makeToolPolicyGate}.
 *
 * @param config - Per-tool rules, defaults, and optional timeout
 * @returns Layer providing `ToolPolicyGate`
 */
export function makeToolPolicyGateLayer(
  config: ToolPolicyConfig = {},
): Layer.Layer<ToolPolicyGate> {
  return Layer.effect(ToolPolicyGate, makeToolPolicyGate(config));
}
