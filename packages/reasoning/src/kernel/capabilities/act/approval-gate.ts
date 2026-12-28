/**
 * Block-mode approval gate — the in-process half of Durable HITL (Phase D).
 *
 * `.withApprovalPolicy()` has two modes:
 *
 *   - `mode: "detach"` — pause the whole run at the first gated call, persist a
 *     checkpoint, hand control back to the caller (`awaiting-approval`), resume
 *     from ANY process on `approveRun`/`denyRun`. Handled in the runner/act
 *     pause path + the strategy pre-checks; requires `.withDurableRuns()`.
 *
 *   - `mode: "block"` — decide each gated call IN PROCESS, synchronously, without
 *     pausing the run. This module. It is the default when durable runs are off.
 *
 * The load-bearing rule here is DENY-BY-DEFAULT. `mode: "block"` used to be an
 * inert no-op: every gate site keyed on `mode === "detach"`, nothing read
 * `"block"`, so a `requiresApproval` tool executed with no human decision — and
 * `"block"` is the mode you get from `.withApprovalPolicy(...)` without durable
 * runs, i.e. the common one (DEBT-REGISTER §3, empirically confirmed
 * 2026-07-23). A safety switch that silently does nothing is worse than none.
 * So a gated call with no configured decider is now REFUSED, never executed.
 *
 * `resolveBlockApproval` is the ONE decision every block-mode execution path
 * delegates to — the canonical `executeToolAndObserve` primitive (kernel single
 * path + plan-execute + blueprint), and the kernel's parallel-batch loop, which
 * bypasses the primitive. Sandbox strategies that run tools past the gate
 * (code-action) cannot honour per-call approval and refuse the run outright.
 */
import { Cause, Effect, Option } from "effect";
import {
  TrustGrantStore,
  type MCPToolAnnotationsLike,
  type PauseReasonKind,
  type TrustGrant,
  type TrustGrantApprovalPayload,
  type TrustGrantId,
  type TrustScope,
} from "@reactive-agents/core";
import {
  ToolPolicyGate,
  combineApprovalVerdict,
  currentFileRoot,
  inspectToolPolicyGate,
  preflightToolCall,
  resolveToolEffect,
  validateToolInput,
  type AnswerForMeOptions,
  type ApprovalJudgedFact,
  type ApprovalVerdict,
  type ToolDefinition,
  type ToolEffect,
} from "@reactive-agents/tools";
import { shouldGate, type ApprovalGateConfig } from "../decide/tool-gating.js";
import type { ToolServiceInstance } from "../../state/kernel-state.js";

/** A human's or System-1 decider's decision on one gated call. `reason` is surfaced in the deny observation. */
export interface ApprovalDecision {
  readonly approve: boolean;
  readonly reason?: string;
  /** Optional typed audit fact produced by `answer-for-me` (System-1 or red-line floor). */
  readonly judgment?: ApprovalJudgedFact;
  /** Optional scoped TrustGrant to persist alongside an approval. */
  readonly grant?: TrustGrantApprovalPayload;
}

/**
 * The resolved, Effect-wrapped block-mode decider. The public builder surface
 * accepts a plain callback (sync, or Promise-returning); `wrapApprovalDecider`
 * lifts it into this shape at config→envelope time so the pure kernel only ever
 * sees an Effect. Never fails — a throwing/rejecting callback denies (safe
 * direction), so the `never` error channel of the act phase is preserved.
 */
export type BlockApprovalDecider = (pending: PendingApproval) => Effect.Effect<ApprovalDecision, never>;

/**
 * The detach-mode pre-pause judge's answer for one gated call. `escalate` (and
 * any defect or timeout, folded to `escalate` by the kernel) pauses the run for
 * the human card; `approve`/`deny` settle the call without a pause. `judgment`
 * is the typed audit fact recorded on the call's observation.
 */
export interface PreJudgeVerdict {
  readonly verdict: "approve" | "deny" | "escalate";
  readonly reason?: string;
  readonly judgment?: ApprovalJudgedFact;
}

/**
 * Asks the `answer-for-me` judge about one gated call BEFORE a detach-mode
 * pause. Never fails: the kernel treats a defect or a `timeoutMs` overrun as
 * `escalate` (fail-closed to the human card, never an auto-approve).
 */
export type PreJudge = (pending: PendingApproval) => Effect.Effect<PreJudgeVerdict, never>;

/** One gated call awaiting a decision, as the block-mode decider receives it. */
export interface PendingApproval {
  readonly toolName: string;
  readonly args: unknown;
  readonly iteration: number;
  /** Resolved {@link ToolEffect} from `ToolPolicyGate` / `resolveToolEffect`, when known. */
  readonly effect?: ToolEffect;
  /** Policy or tool-input reason that paused this call for approval, when known. */
  readonly reason?: string;
  /**
   * How long the decider should wait for a human, in ms, from the policy's
   * `timeoutMs`. Absent ⇒ the decider's own default. The kernel does not
   * enforce it; the decider does (and should deny on expiry).
   */
  readonly timeoutMs?: number;
  /** Structured pause reason kind from `ToolPolicyGate`, when known. */
  readonly pauseReasonKind?: PauseReasonKind;
  /** Matched TrustGrant id, when known. */
  readonly matchedGrantId?: TrustGrantId;
  /** Matched TrustGrant scope, when known. */
  readonly matchedGrantScope?: TrustScope;
  /** Matched TrustGrant canonical target, when known. */
  readonly matchedGrantTarget?: string;
  /** Expired or exhausted TrustGrant that triggered re-approval, when applicable. */
  readonly expiredGrant?: TrustGrant;
  /** True when the non-overridable Safe Floor guard triggered. */
  readonly safeFloor?: boolean;
}

// ── The approval policy, one shape per pipeline stage ─────────────────────────
//
// An approval policy crosses three boundaries on its way to the gate:
//
//   authored  .withApprovalPolicy({ ... })          — every field optional
//   configured  ReactiveAgentsConfig/RuntimeOptions — mode resolved, tools an
//               array (serialization-friendly), decider still a plain callback
//   resolved  KernelInput / RunEnvelope.rails       — tools a Set, decider lifted
//               into an Effect; what the pure kernel actually reads
//
// These differ only where they MUST: the tool container and the decider's
// representation. Everything else (`mode`, `requireFor`) exists once, here, and
// the two earlier stages are derived from the resolved shape — so a new field
// reaches all three by construction. This file is the sole declaration site;
// four hand-written copies of this shape had already drifted apart once
// (DEBT-REGISTER §3), which is what `scripts/check-cross-cutting.sh` Check 6
// now prevents by pinning the `"detach" | "block"` union to this file alone.

/** Which half of Durable HITL a gated call goes through. */
export type ApprovalMode = "detach" | "block";

/** Serializable `answer-for-me` System-1 approval judge options carried on `ResolvedApprovalPolicy` and `ConfiguredApprovalPolicy`. */
export type ConfiguredAnswerForMe = Omit<AnswerForMeOptions, "humanFallback"> & {
  /** Opt-in switch (defaults to `true` when object is present). */
  readonly enabled?: boolean;
};

/**
 * The resolved, kernel-facing approval policy — the CANONICAL shape. Both
 * `KernelInput.approvalPolicy` and `RunEnvelope.rails.approvalPolicy` are typed
 * as this, and the earlier stages below are derived from it.
 */
export interface ResolvedApprovalPolicy extends ApprovalGateConfig {
  readonly mode: ApprovalMode;
  /**
   * Block-mode in-process decider, lifted from the public `onApprove` callback
   * by `wrapApprovalDecider` at config→envelope time. Absent ⇒ deny-by-default.
   */
  readonly decide?: BlockApprovalDecider;
  /**
   * How long a block-mode decider waits for a human, in ms. Passed to the
   * decider as `timeoutMs`; absent ⇒ unchanged behaviour (the decider's own
   * default). Ignored in detach mode, where the run is paused, not waiting.
   */
  readonly timeoutMs?: number;
  /**
   * Opt-in `answer-for-me` 3-tier System-1 approval judge configuration.
   * Activates ONLY when `posture === "answer-for-me"` or explicitly configured.
   */
  readonly answerForMe?: ConfiguredAnswerForMe;
  /**
   * Detach mode only: judge each gated call before the pause. `approve` runs the
   * call this iteration with no pause, `deny` refuses it with the judge's reason,
   * `escalate` (or a defect, or `timeoutMs` overrun) pauses for the human card.
   * Absent ⇒ the first gated call pauses, as before. The runtime builds it
   * at config→envelope time.
   */
  readonly preJudge?: PreJudge;
}

/**
 * Config stage: `tools` as a plain array and the decider in its unlifted public
 * callback form, both so an agent config stays structurally serializable.
 * `buildRunEnvelopeFromConfig` is the one seam that converts this to
 * {@link ResolvedApprovalPolicy}.
 */
export type ConfiguredApprovalPolicy = Omit<ResolvedApprovalPolicy, "tools" | "decide"> & {
  readonly tools: readonly string[];
  /**
   * In-process approval callback from `.withApprovalPolicy({ onApprove })`.
   * Distinct from `run()`'s `onApproval` option, which drives the DETACH
   * pause→resume loop and receives a `runId`; this one is in-loop and per-call.
   */
  readonly onApprove?: ApprovalCallback;
};

/**
 * Author stage: the public `.withApprovalPolicy()` argument. Every field is
 * optional — the builder resolves `mode` (from whether durable runs are on) and
 * folds per-tool `requiresApproval` flags into `tools`.
 */
export type AuthoredApprovalPolicy = Partial<ConfiguredApprovalPolicy>;

/**
 * Outcome of consulting the block-mode gate for one call.
 *
 * - `gated: false` — not a block-mode gated call; execute normally.
 * - `gated: true, approved: true` — the decider approved; execute.
 * - `gated: true, approved: false` — refused; do NOT execute, surface `message`
 *   as the observation so the model sees why and can adapt.
 */
export type BlockApprovalOutcome =
  | { readonly gated: false }
  | {
      readonly gated: true;
      readonly approved: true;
      readonly verdict?: ApprovalVerdictSummary;
      readonly judgment?: ApprovalJudgedFact;
    }
  | {
      readonly gated: true;
      readonly approved: false;
      readonly message: string;
      readonly verdict?: ApprovalVerdictSummary;
      readonly judgment?: ApprovalJudgedFact;
    };

/**
 * Why the ToolPolicyGate (not the tool inputs alone) decided a call: carried on
 * a {@link BlockApprovalOutcome} ONLY when the policy gate escalated or denied,
 * so a policy denial is distinguishable from a human denial or a missing decider
 * (no `verdict` and a decider-shaped message).
 */
export interface ApprovalVerdictSummary {
  readonly action: ApprovalVerdict["action"];
  readonly source: ApprovalVerdict["source"];
  readonly effect?: ToolEffect;
  readonly kind?: ApprovalVerdict["kind"];
  readonly reason?: string;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly matchedGrantId?: TrustGrantId;
  readonly matchedGrantScope?: TrustScope;
  readonly matchedGrantTarget?: string;
  readonly expiredGrant?: TrustGrant;
  readonly safeFloor?: boolean;
}

const summarize = (v: ApprovalVerdict): ApprovalVerdictSummary | undefined =>
  v.source === "policy-gate" && v.action !== "allow"
    ? {
        action: v.action,
        source: v.source,
        ...(v.effect !== undefined ? { effect: v.effect } : {}),
        ...(v.kind !== undefined ? { kind: v.kind } : {}),
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
        ...(v.pauseReasonKind !== undefined ? { pauseReasonKind: v.pauseReasonKind } : {}),
        ...(v.matchedGrantId !== undefined ? { matchedGrantId: v.matchedGrantId } : {}),
        ...(v.matchedGrantScope !== undefined ? { matchedGrantScope: v.matchedGrantScope } : {}),
        ...(v.matchedGrantTarget !== undefined ? { matchedGrantTarget: v.matchedGrantTarget } : {}),
        ...(v.expiredGrant !== undefined ? { expiredGrant: v.expiredGrant } : {}),
        ...(v.safeFloor === true ? { safeFloor: true } : {}),
      }
    : undefined;

/** Optional context for {@link decideCallApproval}. */
export interface CallApprovalContext {
  readonly iteration: number;
  /** Tool service used to resolve the call's effect for the policy gate. */
  readonly toolService?: Option.Option<ToolServiceInstance>;
  readonly agentId?: string;
  readonly sessionId?: string;
}

type EffectFields = Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval" | "destructive" | "effectOf">;

const hasEffectFields = (def: object): def is EffectFields =>
  "requiresApproval" in def && typeof def.requiresApproval === "boolean";

const readMcpServer = (def: object | undefined): string | undefined =>
  def !== undefined && "mcpServer" in def && typeof def.mcpServer === "string"
    ? def.mcpServer
    : undefined;

const readAnnotations = (def: object | undefined): MCPToolAnnotationsLike | undefined => {
  if (def === undefined || !("annotations" in def)) return undefined;
  const raw = def.annotations;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as MCPToolAnnotationsLike)
    : undefined;
};

const readAnnotationsHash = (def: object | undefined): string | undefined =>
  def !== undefined && "annotationsHash" in def && typeof def.annotationsHash === "string"
    ? def.annotationsHash
    : undefined;

const readDefinitionsHash = (def: object | undefined): string | undefined =>
  def !== undefined && "definitionsHash" in def && typeof def.definitionsHash === "string"
    ? def.definitionsHash
    : undefined;

const readMcpTrustMode = (
  def: object | undefined,
): "ask" | "trust-hints" | "read-only-server" | "trust-all" | undefined => {
  if (def === undefined || !("mcpTrustMode" in def)) return undefined;
  const v = def.mcpTrustMode;
  return v === "ask" || v === "trust-hints" || v === "read-only-server" || v === "trust-all"
    ? v
    : undefined;
};

const readMcpUserInstalled = (def: object | undefined): boolean | undefined =>
  def !== undefined && "mcpUserInstalled" in def && typeof def.mcpUserInstalled === "boolean"
    ? def.mcpUserInstalled
    : undefined;

/**
 * THE approval decision for one call. Tool inputs (`policy.tools`, `requireFor`,
 * shell `commands`, folded `requiresApproval`) become `inputsRequireApproval`;
 * the ToolPolicyGate, when present, is consulted budget-neutrally through
 * `inspect` (never `evaluate`, which consumes budgets and runs only in
 * `ToolService.execute`); `combineApprovalVerdict` yields allow, deny or
 * require-approval. With no gate (or one without `inspect`) the verdict is the
 * old `shouldGate` boolean, byte for byte. The pause/resume flow only EXECUTES it.
 */
export function decideCallApproval(
  toolName: string,
  args: unknown,
  policy: ApprovalGateConfig | undefined,
  ctx: CallApprovalContext,
): Effect.Effect<ApprovalVerdict, never> {
  return Effect.gen(function* () {
    const argRecord: Record<string, unknown> =
      typeof args === "object" && args !== null && !Array.isArray(args)
        ? Object.fromEntries(Object.entries(args))
        : {};
    const inputsRequireApproval =
      policy !== undefined && shouldGate(toolName, policy, { iteration: ctx.iteration, args });
    const gateOpt = yield* Effect.serviceOption(ToolPolicyGate);
    if (Option.isNone(gateOpt) || gateOpt.value.inspect === undefined) {
      return combineApprovalVerdict({ inputsRequireApproval });
    }
    const toolService = ctx.toolService ?? Option.none<ToolServiceInstance>();
    const def = Option.isSome(toolService)
      ? yield* toolService.value.getTool(toolName).pipe(Effect.catchAll(() => Effect.succeed(undefined)))
      : undefined;
    // The runtime folds a tool's static `requiresApproval` flag into `policy.tools`,
    // so set membership of a flagged tool is definition-driven, not an explicit
    // caller gate. Only an explicit policy allow may lift the definition part;
    // `requireFor` and shell `commands` stay explicit and are never lifted.
    const definitionFlagged = def !== undefined && hasEffectFields(def) && def.requiresApproval === true;
    const explicitInputs =
      policy !== undefined &&
      shouldGate(
        toolName,
        definitionFlagged ? { ...policy, tools: new Set<string>() } : policy,
        { iteration: ctx.iteration, args },
      );
    const definitionInputs = inputsRequireApproval && !explicitInputs;
    const effect = def !== undefined && hasEffectFields(def) ? resolveToolEffect(def, argRecord) : undefined;
    const workspaceRoot = yield* currentFileRoot;
    const mcpServer = readMcpServer(def);
    const annotations = readAnnotations(def);
    const annotationsHash = readAnnotationsHash(def);
    const definitionsHash = readDefinitionsHash(def);
    const mcpTrustMode = readMcpTrustMode(def);
    const mcpUserInstalled = readMcpUserInstalled(def);
    const decision = yield* inspectToolPolicyGate(gateOpt.value, {
      toolName,
      riskLevel: def !== undefined && "riskLevel" in def && typeof def.riskLevel === "string" ? def.riskLevel : undefined,
      requiresApproval: inputsRequireApproval,
      arguments: argRecord,
      agentId: ctx.agentId ?? "kernel",
      sessionId: ctx.sessionId ?? "kernel",
      workspaceRoot,
      ...(effect !== undefined ? { effect } : {}),
      ...(mcpServer !== undefined ? { mcpServer } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(annotationsHash !== undefined ? { annotationsHash } : {}),
      ...(definitionsHash !== undefined ? { definitionsHash } : {}),
      ...(mcpTrustMode !== undefined ? { mcpTrustMode } : {}),
      ...(mcpUserInstalled !== undefined ? { mcpUserInstalled } : {}),
    });
    return combineApprovalVerdict({
      inputsRequireApproval: explicitInputs,
      definitionRequiresApproval: definitionInputs,
      ...(decision !== undefined ? { policy: decision } : {}),
    });
  });
}

const POLICY_DENIED_MESSAGE = (toolName: string, reason: string | undefined): string =>
  `[Tool "${toolName}" was denied by tool policy.${reason ? ` Reason: ${reason}` : ""} ` +
  `Blocked — the call did not run.]`;

const NO_DECIDER_MESSAGE = (toolName: string): string =>
  `[Tool "${toolName}" requires approval, but no approval handler is configured. ` +
  `Supply .withApprovalPolicy({ onApprove }) to decide in process, or ` +
  `.withApprovalPolicy({ mode: "detach" }) + .withDurableRuns() to pause for ` +
  `durable cross-process approval. Blocked — the call did not run.]`;

/** The refusal observation for a call the approval handler (human or judge) denied. */
export const handlerDeniedMessage = (toolName: string, reason: string | undefined): string =>
  `[Tool "${toolName}" was denied by the approval handler.${reason ? ` Reason: ${reason}` : ""} Blocked — the call did not run.]`;

/**
 * Resolve the block-mode approval outcome for one tool call. Pure of any tool
 * execution — it only decides whether the call may proceed.
 *
 * Only fires for `mode: "block"`; `detach` is handled by the run-pause paths and
 * a call reaching here in detach mode has already been approved/resumed, so it
 * passes through untouched. A non-gated call (not named in `tools`, not matched
 * by `requireFor`, no shell command matching `commands`) is never a gate —
 * returns `{ gated: false }` immediately.
 */
export function resolveBlockApproval(
  toolName: string,
  args: unknown,
  policy: ResolvedApprovalPolicy | undefined,
  ctx: CallApprovalContext,
): Effect.Effect<BlockApprovalOutcome, never> {
  return Effect.gen(function* () {
    if (policy?.mode !== "block") return { gated: false };
    const validationError = yield* validateToolCallInputIfSupported(
      ctx.toolService ?? Option.none(),
      toolName,
      args,
    );
    if (validationError !== undefined) {
      return { gated: true, approved: false, message: validationError };
    }
    const verdict = yield* decideCallApproval(toolName, args, policy, ctx);
    if (verdict.action === "allow") return { gated: false };
    const summary = summarize(verdict);
    const withVerdict = summary !== undefined ? { verdict: summary } : {};
    // A policy deny refuses BEFORE any decider call or approval pause.
    if (verdict.action === "deny") {
      return {
        gated: true,
        approved: false,
        message: POLICY_DENIED_MESSAGE(toolName, verdict.reason),
        ...withVerdict,
      };
    }

    // DENY-BY-DEFAULT: a gated call with no decider is refused, not executed.
    if (!policy.decide) {
      return { gated: true, approved: false, message: NO_DECIDER_MESSAGE(toolName), ...withVerdict };
    }

    const pendingReq: PendingApproval = {
      toolName,
      args,
      iteration: ctx.iteration,
      ...(verdict.effect !== undefined ? { effect: verdict.effect } : {}),
      ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
      ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
      ...(verdict.pauseReasonKind !== undefined ? { pauseReasonKind: verdict.pauseReasonKind } : {}),
      ...(verdict.matchedGrantId !== undefined ? { matchedGrantId: verdict.matchedGrantId } : {}),
      ...(verdict.matchedGrantScope !== undefined ? { matchedGrantScope: verdict.matchedGrantScope } : {}),
      ...(verdict.matchedGrantTarget !== undefined ? { matchedGrantTarget: verdict.matchedGrantTarget } : {}),
      ...(verdict.expiredGrant !== undefined ? { expiredGrant: verdict.expiredGrant } : {}),
      ...(verdict.safeFloor === true ? { safeFloor: true } : {}),
    };
    const decideEff = Effect.suspend(() => policy.decide!(pendingReq));
    const bounded =
      policy.timeoutMs !== undefined && Number.isFinite(policy.timeoutMs) && policy.timeoutMs > 0
        ? decideEff.pipe(
            Effect.timeoutTo({
              duration: policy.timeoutMs,
              onSuccess: (d) => d,
              onTimeout: (): ApprovalDecision => ({
                approve: false,
                reason: `no approval decision within ${policy.timeoutMs}ms — denied (fail-closed)`,
              }),
            }),
          )
        : decideEff;
    const decision = yield* bounded.pipe(
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.failCause(cause)
          : Effect.succeed<ApprovalDecision>({
              approve: false,
              reason: "approval handler failed — denied (fail-closed)",
            }),
      ),
    );
    const withJudgment =
      decision.judgment !== undefined ? { judgment: decision.judgment } : {};
    if (decision.approve) {
      if (decision.grant !== undefined) {
        const storeOpt = yield* Effect.serviceOption(TrustGrantStore);
        if (Option.isSome(storeOpt)) {
          const grantPayload = decision.grant;
          const workspaceRoot = grantPayload.workspaceRoot ?? (yield* currentFileRoot);
          const ownerFallback =
            grantPayload.scope === "bot"
              ? (ctx.agentId ?? ctx.sessionId ?? "bot")
              : (ctx.sessionId ?? ctx.agentId ?? "session");
          const expiresAt =
            grantPayload.expiresAt !== undefined
              ? grantPayload.expiresAt
              : grantPayload.ttlMs !== undefined
                ? Date.now() + grantPayload.ttlMs
                : undefined;
          yield* storeOpt.value
            .upsert({
              scope: grantPayload.scope,
              scopeOwnerId: grantPayload.scopeOwnerId ?? ownerFallback,
              ...(workspaceRoot !== undefined && workspaceRoot.length > 0 ? { workspaceRoot } : {}),
              target: grantPayload.target,
              ...(grantPayload.effectCeiling !== undefined ? { effectCeiling: grantPayload.effectCeiling } : {}),
              ...(grantPayload.annotationsHash !== undefined ? { annotationsHash: grantPayload.annotationsHash } : {}),
              ...(grantPayload.mcpTrustMode !== undefined ? { mcpTrustMode: grantPayload.mcpTrustMode } : {}),
              ...(expiresAt !== undefined ? { expiresAt } : {}),
              ...(grantPayload.maxCalls !== undefined ? { maxCalls: grantPayload.maxCalls } : {}),
              ...(grantPayload.maxCost !== undefined ? { maxCost: grantPayload.maxCost } : {}),
              ...(grantPayload.reason !== undefined ? { reason: grantPayload.reason } : {}),
            })
            .pipe(Effect.catchAll(() => Effect.void));
        }
      }
      return { gated: true, approved: true, ...withVerdict, ...withJudgment };
    }
    return {
      gated: true,
      approved: false,
      message: handlerDeniedMessage(toolName, decision.reason),
      ...withVerdict,
      ...withJudgment,
    };
  });
}

const hasPreflight = (def: object): def is Pick<ToolDefinition, "preflight"> =>
  "preflight" in def && typeof def.preflight === "function";

const isToolDefinition = (def: object): def is ToolDefinition =>
  "name" in def &&
  typeof def.name === "string" &&
  "requiresApproval" in def &&
  typeof def.requiresApproval === "boolean" &&
  "parameters" in def &&
  Array.isArray(def.parameters);

const singleLineMessage = (message: string): string => message.replace(/\s*\r?\n\s*/g, " ").trim();

/**
 * Validate a tool call's arguments against its registered `ToolDefinition`
 * BEFORE consulting `decideCallApproval` or `ToolPolicyGate`. Returns a crisp
 * 1-line validation message when invalid, or `undefined` when valid (or when
 * no tool service / full `ToolDefinition` is available).
 */
export function validateToolCallInputIfSupported(
  toolService: Option.Option<ToolServiceInstance>,
  toolName: string,
  args: unknown,
): Effect.Effect<string | undefined, never> {
  if (Option.isNone(toolService)) return Effect.succeed(undefined);
  return toolService.value.getTool(toolName).pipe(
    Effect.flatMap((def) =>
      isToolDefinition(def)
        ? validateToolInput(def, args).pipe(
            Effect.as(undefined as string | undefined),
            Effect.catchAll((err) => Effect.succeed(singleLineMessage(err.message))),
          )
        : Effect.succeed(undefined),
    ),
    Effect.catchAll(() => Effect.succeed(undefined)),
  );
}

/**
 * Run input validation and a tool definition's `preflight` refusal check
 * without re-evaluating `decideCallApproval`, when the caller has already
 * established that the call requires approval.
 */
export function preflightToolIfSupported(
  toolService: Option.Option<ToolServiceInstance>,
  toolName: string,
  args: Record<string, unknown>,
): Effect.Effect<string | undefined, never> {
  if (Option.isNone(toolService)) return Effect.succeed(undefined);
  return toolService.value.getTool(toolName).pipe(
    Effect.flatMap((def) =>
      isToolDefinition(def)
        ? validateToolInput(def, args).pipe(
            Effect.map(() => (hasPreflight(def) ? preflightToolCall(def, args) : undefined)),
            Effect.catchAll((err) => Effect.succeed(singleLineMessage(err.message))),
          )
        : Effect.succeed(hasPreflight(def) ? preflightToolCall(def, args) : undefined),
    ),
    Effect.catchAll(() => Effect.succeed(undefined)),
  );
}

/**
 * The tool's own refusal for a call that would be put to approval, or
 * `undefined` to proceed. Schema-invalid calls are validated first so `{}` or
 * malformed inputs return a crisp 1-line validation refusal without invoking
 * `ToolPolicyGate` or prompting a human. A valid call the tool is certain to
 * refuse at execution (shell command outside the allowlist) also never reaches
 * a human: the refusal goes straight back to the model.
 */
export function preflightGatedCall(
  toolService: Option.Option<ToolServiceInstance>,
  toolName: string,
  args: Record<string, unknown>,
  policy: ApprovalGateConfig | undefined,
  iteration: number,
  ctx?: { readonly agentId?: string; readonly sessionId?: string },
): Effect.Effect<string | undefined, never> {
  if (policy === undefined || Option.isNone(toolService)) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const validationError = yield* validateToolCallInputIfSupported(toolService, toolName, args);
    if (validationError !== undefined) return validationError;
    // Only a call that would be PUT to approval is preflighted; a policy deny
    // refuses on its own, an allow never reaches a human.
    const verdict = yield* decideCallApproval(toolName, args, policy, {
      iteration,
      toolService,
      ...(ctx?.agentId !== undefined ? { agentId: ctx.agentId } : {}),
      ...(ctx?.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    });
    if (verdict.action !== "require-approval") return undefined;
    return yield* preflightToolIfSupported(toolService, toolName, args);
  });
}

/**
 * The first call in `calls` that must pause for approval (detach mode): valid
 * against its schema, gated, and not already refused by its tool's preflight.
 * Schema-invalid or preflight-refused calls never pause the run — they flow on
 * to the dispatch primitive, which returns the refusal as a failed observation.
 */
export function firstDetachGatedCall<C extends { readonly name: string; readonly arguments: Record<string, unknown> }>(
  calls: readonly C[],
  policy: ApprovalGateConfig,
  iteration: number,
  toolService: Option.Option<ToolServiceInstance>,
): Effect.Effect<C | undefined, never> {
  return Effect.gen(function* () {
    for (const c of calls) {
      if ((yield* validateToolCallInputIfSupported(toolService, c.name, c.arguments)) !== undefined) continue;
      // deny refuses (dispatch returns the refusal); only require-approval pauses.
      const verdict = yield* decideCallApproval(c.name, c.arguments, policy, { iteration, toolService });
      if (verdict.action !== "require-approval") continue;
      if ((yield* preflightToolIfSupported(toolService, c.name, c.arguments)) === undefined) return c;
    }
    return undefined;
  });
}

/** The plain callback shape the public builder accepts for in-process approval. */
export type ApprovalCallback = (
  pending: PendingApproval,
) => ApprovalDecision | boolean | Promise<ApprovalDecision | boolean>;

const normalizeDecision = (d: ApprovalDecision | boolean): ApprovalDecision =>
  typeof d === "boolean" ? { approve: d } : d;

/**
 * Lift a user-supplied approval callback into a `BlockApprovalDecider`.
 *
 * Accepts a boolean, an `ApprovalDecision`, or a Promise of either — and coerces
 * to the Effect-returning shape the kernel consumes. A callback that THROWS or
 * REJECTS denies the call (safe direction) rather than crashing the run: the
 * approval gate is a safety mechanism, and its own failure must fail closed.
 */
export function wrapApprovalDecider(callback: ApprovalCallback): BlockApprovalDecider {
  return (pending) =>
    Effect.promise(() => Promise.resolve(callback(pending))).pipe(
      Effect.map(normalizeDecision),
      Effect.catchAllDefect(() =>
        Effect.succeed<ApprovalDecision>({
          approve: false,
          reason: "approval handler threw — denied (fail-closed)",
        }),
      ),
    );
}
