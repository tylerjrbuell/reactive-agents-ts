/**
 * sub-agent-settle.ts: how a finished sub-agent becomes a `SubAgentResult`.
 *
 * `settleChild` awaits the child's fiber and maps its `Exit` to a structured
 * result, never failing: a child FAILURE or interruption is contained here and
 * never cascades to the parent. On every exit it folds the child's spend into
 * the parent's run meter (once, through the spend probe), carries the child's
 * run-scoped ledger back stamped with its provenance, and records the child's
 * dashboard into the spawning agent's registry.
 */
import { Effect, Exit, type Context, type Fiber } from "effect";
import type { TaskResult } from "@reactive-agents/core";
import { ChildDashboardRegistry } from "@reactive-agents/observability";
import { mergePassLedger } from "@reactive-agents/reasoning";
import type { SubAgentRawResult, SubAgentResult } from "@reactive-agents/tools";
import type { ChildSpendProbe } from "./child-spend-probe.js";
import { failedChildSpend, spendOfChildResult } from "./child-spend-probe.js";
import { withNote } from "./sub-agent-delegation-policy.js";
import {
  childCompletionEnvelope,
  extractAllToolsFailedReason,
  extractChildFailureReason,
  extractChildRunLedger,
  extractDelegatedToolsUsed,
  extractUnrecoveredChildFailureReason,
  hasAllChildDomainToolsFailedOrDenied,
} from "./sub-agent-result-extract.js";
import { withSubAgentToolNote, type SubAgentToolResolution } from "./sub-agent-tool-names.js";

/** A dashboard as the registry records it. */
type ChildDashboardData = Parameters<Context.Tag.Service<typeof ChildDashboardRegistry>["record"]>[0]["data"];

/** What the child's fiber settles with on success. */
export interface ChildRunValue {
  readonly execResult: TaskResult;
  readonly childDashboard: ChildDashboardData | undefined;
}

/** Everything {@link settleChild} reads about the child and its spawn. */
export interface SettleChildInput {
  readonly name: string;
  readonly fiber: Fiber.RuntimeFiber<ChildRunValue, unknown>;
  readonly spendProbe: ChildSpendProbe;
  /** Returns the child's strict-ceiling reservation when its spend folds (absent without a strict ceiling). */
  readonly releaseReservation: (() => void) | undefined;
  /** The spawning agent's name when it is itself a sub-agent: the dashboard parent of this child. */
  readonly spawningAgentName: string | undefined;
  readonly toolResolution: SubAgentToolResolution | undefined;
  /** Note on tools the policy or access level dropped from the request. */
  readonly requestNote: string | undefined;
  readonly finalizeSubAgentResult: typeof import("@reactive-agents/tools").finalizeSubAgentResult;
  /** `.withAgentTool` only: forwards the child's scratchpad entries into the parent's store. */
  readonly parentScratchpadWriter?: (key: string, value: string) => void;
  /** Optional sink for a concise failure reason when the child settles unsuccessfully. */
  readonly onFailureReason?: (reason: string) => void;
  /** Optional sink for the child's terminal reason (e.g. `max_iterations`, `timeout`). */
  readonly onTerminatedBy?: (terminatedBy: string) => void;
  /** True when this child run is continuing a prior attempt that settled as `"failed"`. */
  readonly continuedFromFailed?: boolean;
}

/** Await the child and map its exit to a `SubAgentResult`. Never fails. */
export const settleChild = (input: SettleChildInput): Effect.Effect<SubAgentResult> =>
  Effect.gen(function* () {
    const { name, spendProbe, toolResolution, requestNote } = input;
    const exit = yield* input.fiber.await;

    if (Exit.isSuccess(exit)) {
      const { execResult: result, childDashboard } = exit.value;
      // W5.4 budget inheritance: a delegated child's LLM spend folds into
      // the PARENT's ambient run-scoped meter. The child executes on a light
      // runtime whose LLM path never calls `addRunSpend`, so without this
      // fold the run meter under-counts by the full child spend (measured:
      // parent-only 508 while the child added 224) and `.withBudget()`
      // silently under-enforces on any delegating run: the double-spend
      // the Wave-5 lift metric targets. The fold lands on the ambient meter
      // the parent's `armRunBudget` armed (every run arms one). The child's
      // prompt/completion split and call count ride along (its
      // result reports them from ITS OWN run meter), so the parent's
      // inputTokens/outputTokens/llmCalls include the child exactly once.
      // `spendProbe.fold` is the one fold for both exits (failure below) and for an interrupted wait (the `await` in sub-agent-executor.ts).
      const childRunLedger = extractChildRunLedger(result);
      const allToolsFailedOrDenied = hasAllChildDomainToolsFailedOrDenied(childRunLedger);
      const allToolsFailedReason = allToolsFailedOrDenied
        ? extractAllToolsFailedReason(childRunLedger)
        : undefined;
      const unrecoveredFailureReason = extractUnrecoveredChildFailureReason(
        result,
        input.continuedFromFailed === true,
      );
      const failedByToolOrContinuation =
        allToolsFailedOrDenied || unrecoveredFailureReason !== undefined;
      const effectiveSuccess = result.success && !failedByToolOrContinuation;

      const reported = spendOfChildResult(result?.metadata);
      yield* spendProbe.fold(!effectiveSuccess ? failedChildSpend(reported) : reported, input.releaseReservation);
      const delegatedToolsUsed = extractDelegatedToolsUsed(result);
      // Wave C.2 — carry the child's run-scoped ledger back to the parent,
      // stamped `sub-agent:<name>` so the parent's kernel merges it under this
      // child's provenance. `mergePassLedger` re-bases the child's seqs from 0
      // and preserves any deeper `sub-agent:*` stamps a grandchild already set.
      // Empty child ledger ⇒ omit the field (a `test`-provider child records
      // nothing), so a childless run is byte-identical.
      const stampedChildLedger =
        childRunLedger && childRunLedger.length > 0
          ? mergePassLedger(undefined, childRunLedger, `sub-agent:${name}`)
          : undefined;
      // Record the child's dashboard into the SPAWNING agent's own ambient
      // registry — the same registry the root created (and threaded down to
      // every descendant via `sharedChildDashboardRegistry`, mirroring how
      // `sharedEventBus` propagates). `Effect.serviceOption` degrades to a
      // no-op when absent (e.g. observability off, or a test that doesn't
      // wire the registry) rather than failing the spawn.
      if (childDashboard !== undefined) {
        const registryOpt = yield* Effect.serviceOption(ChildDashboardRegistry);
        if (registryOpt._tag === "Some") {
          yield* registryOpt.value.record({
            name,
            data: childDashboard,
            ...(input.spawningAgentName !== undefined ? { parentName: input.spawningAgentName } : {}),
          });
        }
      }
      const raw: SubAgentRawResult = {
        output: String(result.output ?? ""),
        success: effectiveSuccess,
        tokensUsed: result.metadata.tokensUsed,
        stepsCompleted: result.metadata.stepsCount ?? 0,
        delegatedToolsUsed: delegatedToolsUsed.length > 0 ? delegatedToolsUsed : undefined,
        ...(stampedChildLedger ? { childRunLedger: stampedChildLedger } : {}),
        completionEnvelope: childCompletionEnvelope(result, failedByToolOrContinuation),
        // NOTE: `childDashboard` deliberately does NOT ride on `raw` — the
        // registry `record()` above is its ONLY transport. `raw` becomes the
        // `SubAgentResult` the model sees serialized in its observation, so a
        // DashboardData blob here would leak phases/tools/alerts/entropyTrace
        // straight into the LLM's context (and the tool cache) for free.
      };

      const failureReason =
        allToolsFailedReason ?? unrecoveredFailureReason ?? extractChildFailureReason(result);
      if (failureReason !== undefined) {
        input.onFailureReason?.(failureReason);
      }
      const terminatedBy =
        "terminatedBy" in result && typeof result.terminatedBy === "string" && result.terminatedBy.trim().length > 0
          ? result.terminatedBy.trim()
          : undefined;
      if (terminatedBy !== undefined) {
        input.onTerminatedBy?.(terminatedBy);
      }
      const finalized = input.finalizeSubAgentResult({ name }, raw, input.parentScratchpadWriter);
      const explicitReason = allToolsFailedReason ?? unrecoveredFailureReason;
      const withSummary =
        !finalized.success && finalized.summary.trim().length === 0 && failureReason !== undefined
          ? { ...finalized, summary: failureReason }
          : explicitReason !== undefined && !finalized.summary.includes(explicitReason)
            ? { ...finalized, summary: `${explicitReason}. ${finalized.summary}` }
            : finalized;
      return withNote(withSubAgentToolNote(withSummary, toolResolution), requestNote);
    }

    // Failure or interruption — contained, never rethrown to the parent.
    // Wave 5.3 review fix: a crashed child must still stamp an envelope
    // (failed), or the parent join sees nothing and can claim `completed`
    // over the hardest failures — the exact laundering the join exists to
    // prevent.
    const cause = exit.cause;
    const summary = Exit.isInterrupted(exit)
      ? "Sub-agent was interrupted before completion"
      : `Sub-agent failed: ${String(cause)}`;
    input.onFailureReason?.(summary);
    input.onTerminatedBy?.(Exit.isInterrupted(exit) ? "aborted" : "error");
    // D-2026-10-29-CHILD-COST: fold the failed child's full meter (tokens,
    // cost, in/out, llmCalls) through the same fold as the success branch.
    const failedSpend = yield* spendProbe.fold(failedChildSpend(spendProbe.read()), input.releaseReservation);
    const failed = {
      subAgentName: name,
      success: false,
      summary,
      tokensUsed: failedSpend.tokens,
      stepsCompleted: 0,
      completionStatus: "failed",
    } satisfies SubAgentResult;
    return withNote(withSubAgentToolNote(failed, toolResolution), requestNote);
  });
