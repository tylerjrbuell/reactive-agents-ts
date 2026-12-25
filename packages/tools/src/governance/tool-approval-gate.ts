/**
 * governance/tool-approval-gate.ts — service-layer authorization choke (hotfix 0.5-3, 2026-07-07).
 *
 * Architecture sweep (report 05) found `ToolService.execute` never enforced
 * `requiresApproval`/`riskLevel` despite a JSDoc `@throws ToolAuthorizationError`
 * — the only enforcement was the kernel HITL gate, and only in detach mode on
 * the kernel path. Direct `ToolService.execute` callers (plan-execute steps,
 * non-kernel consumers) bypassed approval entirely.
 *
 * This is the missing choke point: an OPTIONAL service consulted inside
 * `execute` before the handler runs, for any tool whose definition sets
 * `requiresApproval: true`. It is `serviceOption`-resolved (same opt-in idiom
 * as `ToolResultCache`) so:
 *   - unprovided → behavior byte-identical to today (no regression);
 *   - provided   → EVERY execute path (kernel + direct) is gated at one seam.
 *
 * The kernel's interactive/durable HITL flow remains the UX layer on top; this
 * gate is the fail-closed backstop that a caller can wire once to cover the
 * paths the kernel gate never saw. Unifying the two behind one decision source
 * is Phase 3/6 work (the ideal-architecture single-authority pillar); this
 * hotfix only makes the mechanism real and reachable.
 */
import { Cause, Context, Effect, Option } from "effect";
import { canonicalToolArgsJson } from "@reactive-agents/core";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import type { ToolDefinition } from "../types.js";

export interface ToolApprovalRequest {
  readonly toolName: string;
  readonly riskLevel: string | undefined;
  readonly requiresApproval: boolean;
  readonly arguments: Record<string, unknown>;
  readonly agentId: string;
  readonly sessionId: string;
}

export interface ToolApprovalDecision {
  readonly approved: boolean;
  /** Reason surfaced in the ToolAuthorizationError message when denied. */
  readonly reason?: string;
}

/**
 * Optional authorization decision service. When provided to the ToolService
 * layer, `execute` consults it for every `requiresApproval` tool and fails
 * closed (ToolAuthorizationError) on a non-approval, crash, defect, or timeout.
 */
export class ToolApprovalGate extends Context.Tag("ToolApprovalGate")<
  ToolApprovalGate,
  {
    readonly authorize: (
      req: ToolApprovalRequest,
    ) => Effect.Effect<ToolApprovalDecision, never>;
    /**
     * Optional timeout in milliseconds for `authorize`. When exceeded,
     * `evaluateToolApprovalGate` denies execution (fail-closed).
     */
    readonly timeoutMs?: number;
  }
>() {}

/**
 * Evaluate a {@link ToolApprovalGate} with fail-closed semantics (GH #327):
 * a synchronous throw, defect, failure, or `timeoutMs` expiry always resolves
 * to `{ approved: false, reason }` rather than crashing or allowing execution.
 * Fiber interruption is preserved.
 *
 * @param gate - The resolved ToolApprovalGate service implementation
 * @param req - The tool approval request to evaluate
 * @returns Effect yielding a ToolApprovalDecision (never fails)
 */
export function evaluateToolApprovalGate(
  gate: Context.Tag.Service<typeof ToolApprovalGate>,
  req: ToolApprovalRequest,
): Effect.Effect<ToolApprovalDecision, never> {
  const base = Effect.suspend(() => gate.authorize(req));
  const bounded =
    gate.timeoutMs !== undefined && Number.isFinite(gate.timeoutMs) && gate.timeoutMs > 0
      ? base.pipe(
          Effect.timeoutTo({
            duration: gate.timeoutMs,
            onSuccess: (decision) => decision,
            onTimeout: (): ToolApprovalDecision => ({
              approved: false,
              reason: `Tool approval gate timed out after ${gate.timeoutMs}ms — denied (fail-closed)`,
            }),
          }),
        )
      : base;

  return bounded.pipe(
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed<ToolApprovalDecision>({
            approved: false,
            reason: `Tool approval gate failed (${Cause.pretty(cause)}) — denied (fail-closed)`,
          }),
    ),
  );
}

/** True when the tool definition demands approval before execution. */
export const definitionRequiresApproval = (def: ToolDefinition): boolean =>
  def.requiresApproval === true;

interface PreApprovedCallGrant {
  readonly toolName: string;
  readonly argsKey: string;
  /** Run the approval was given in; `null` outside a run. */
  readonly runId: string | null;
  used: boolean;
}

const activeRunId = Effect.map(currentRunContext, (run) => run?.runId ?? null);

class PreApprovedToolCallGrant extends Context.Tag("PreApprovedToolCallGrant")<
  PreApprovedToolCallGrant,
  PreApprovedCallGrant
>() {}

function canonicalArgsKey(args: unknown): string {
  const normalized =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  return canonicalToolArgsJson(normalized);
}

/**
 * Attach a one-shot approval for exactly `(toolName, args)` to `effect`, after
 * the kernel approval gate approved that call. `ToolService.execute` then runs
 * the call without asking `ToolApprovalGate` again (and without the fail-closed
 * denial when no gate is wired).
 *
 * The approval covers one `execute` of that call that needs approval, while
 * `effect` runs, in the run it was given in. It does not cover another tool,
 * other arguments, a second `execute`, a fiber that outlives `effect`, or a
 * sub-agent's run started inside `effect`. A policy deny still wins.
 *
 * A handler may forward its call: `execute` runs the handler of an approved
 * call under a new one-shot approval for the same tool and the validated
 * arguments, so a sub-agent's proxy can make the same call once on its parent's
 * `ToolService`. A call nobody approved passes no approval on.
 *
 * @param toolName - Approved tool name
 * @param args - Approved call arguments, read when this is called: a later change to the object is not approved
 * @returns Effect combinator attaching the one-shot approval to the scoped Effect
 */
export const withPreApprovedToolCall = (toolName: string, args: unknown) => {
  const argsKey = canonicalArgsKey(args);
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(activeRunId, (runId) => {
      const grant: PreApprovedCallGrant = { toolName, argsKey, runId, used: false };
      return Effect.provideService(effect, PreApprovedToolCallGrant, grant).pipe(
        // A fiber left behind by a handler keeps the context, so spend the grant here.
        Effect.ensuring(Effect.sync(() => void (grant.used = true))),
      );
    });
};

/**
 * Consume a matching one-shot per-call approval grant set by
 * {@link withPreApprovedToolCall}. Returns `true` at most once for the exact
 * approved `(toolName, args)` call in the run it was approved in, and `false`
 * for any other call, run or caller.
 */
export function consumePreApprovedToolCall(
  toolName: string,
  rawArgs: unknown,
  validatedArgs?: Record<string, unknown>,
): Effect.Effect<boolean, never> {
  return Effect.zipWith(
    Effect.serviceOption(PreApprovedToolCallGrant),
    activeRunId,
    (grantOpt, runId) => {
      if (Option.isNone(grantOpt)) return false;
      const grant = grantOpt.value;
      if (grant.used || grant.toolName !== toolName || grant.runId !== runId) {
        return false;
      }
      const rawKey = canonicalArgsKey(rawArgs);
      const validKey =
        validatedArgs !== undefined ? canonicalArgsKey(validatedArgs) : rawKey;
      if (grant.argsKey !== rawKey && grant.argsKey !== validKey) {
        return false;
      }
      grant.used = true;
      return true;
    },
  );
}
