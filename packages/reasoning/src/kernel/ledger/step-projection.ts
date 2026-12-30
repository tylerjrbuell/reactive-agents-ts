// File: src/kernel/ledger/step-projection.ts
//
// The pure step → ledger-entry mapping `transitionState` applies to every new
// step, so the RunLedger grows alongside steps[] (equivalence.test.ts pins
// ledger ≡ projection(steps); wiki/Decisions/2026-07-22-c1-equivalence-invariant.md).
// Pure: no Effect, no state, no I/O.

import type { ToolCallFailureKind } from "@reactive-agents/core";
import type { ApprovalJudgedFact } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../types/index.js";
import { evidenceFromStep } from "../../assembly/evidence-entry.js";
import { GUARD_OBSERVATION_TAG, TOOL_GATE_ACTOR } from "../state/kernel-constants.js";
import { NO_TOOL_EVIDENCE, foldToolEvidence, type ToolEvidence } from "../capabilities/verify/requirement-state.js";
import {
  appendEntries,
  type LedgerEntryInput,
  type RunLedger,
} from "./run-ledger.js";

/** Bounded preview length for tool-result content (full content lives on steps/refs). */
const PREVIEW_MAX = 240;

interface ToolCallMeta {
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

interface ObservationResultMeta {
  readonly success?: boolean;
  readonly toolName?: string;
  readonly delegatedToolsUsed?: readonly string[];
  readonly failureKind?: ToolCallFailureKind;
}

interface VerificationMeta {
  readonly verified?: boolean;
  readonly summary?: string;
}

/** Parse the tool name from an `action` step's `toolName(...)` content form. */
function toolNameFromContent(content: string): string {
  const paren = content.indexOf("(");
  const name = (paren >= 0 ? content.slice(0, paren) : content).trim();
  return name.length > 0 ? name : "unknown-tool";
}

/**
 * Whether an observation is a tool's own successful result with no content.
 * A media-only result has blank text but carries its parts, so it is evidence.
 * A guard's or the tool gate's reply is not a tool result at all.
 */
function returnedNothing(step: ReasoningStep): boolean {
  const meta = step.metadata;
  return (
    meta?.observationResult?.success === true &&
    step.content.trim() === "" &&
    meta.contentParts === undefined &&
    meta.frameworkInstrumentation !== GUARD_OBSERVATION_TAG &&
    meta.intervention?.actor !== TOOL_GATE_ACTOR
  );
}

/**
 * Map ONE step to its ledger entry input(s). Returns 0..2 entries:
 *   - action           → [tool-invocation]
 *   - observation      → [tool-result] (+ [verdict] when metadata.verification present)
 *   - harness_signal   → [harness-signal]
 *   - thought/plan/reflection/critique → [] (not high-value ledger facts)
 */
/**
 * The mid-loop verification gates, keyed by the pseudo-`toolName` each one
 * stamps on its observation step via `makeObservationResult(<gate>, ok, msg)`.
 *
 * These are the sites where the harness inspects a PROPOSED completion and can
 * push the run back into the loop:
 *   - `completion-guard`        — think.ts:1595 ("Not done yet — …", redirect)
 *   - `abstention-legitimacy`   — think.ts:1284 (illegitimate abstain → nudge)
 *
 * A rejection here is exactly "the run tried to finish and verification said no",
 * which is what `assess()` reads to enter the `verify` phase. Deliberately a
 * closed set, not a catch-all: ordinary tool observations must NOT mint verdicts
 * (they already project a `tool-result`), or the phase would pin to `verify`.
 */
const IN_LOOP_VERDICT_GATES: ReadonlySet<string> = new Set([
  "completion-guard",
  "abstention-legitimacy",
]);

export function stepToEntries(step: ReasoningStep, iteration: number): LedgerEntryInput[] {
  const meta = step.metadata as
    | {
        toolCall?: ToolCallMeta;
        toolCallId?: string;
        observationResult?: ObservationResultMeta;
        storedKey?: string;
        extractedFact?: string;
        frameworkInstrumentation?: string;
        toolUsed?: string;
        verification?: unknown;
        subAgentLedger?: RunLedger;
        approvalJudged?: ApprovalJudgedFact;
      }
    | undefined;

  switch (step.type) {
    case "action": {
      const toolName = meta?.toolCall?.name ?? toolNameFromContent(step.content);
      const args = meta?.toolCall?.arguments;
      const toolCallId = meta?.toolCallId ?? meta?.toolCall?.id;
      return [
        {
          kind: "tool-invocation",
          iteration,
          toolName,
          ...(args !== undefined ? { args } : {}),
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          stepId: step.id,
        },
      ];
    }
    case "observation": {
      const obs = meta?.observationResult;
      const toolName = obs?.toolName ?? meta?.toolUsed;
      // C3 (2026-07-08): the `tool-result` ledger entry is a PROJECTION of the
      // unified EvidenceEntry facet — preview + the (recallable-only) storedKey +
      // extractedFact all come from ONE builder rather than being re-derived
      // inline here (audit 03-#14).
      const ev = evidenceFromStep(step, PREVIEW_MAX);
      // A delegation credits the tools its child used (one level, already rolled
      // up from deeper levels by the executor) — tool evidence reads this.
      const delegated = Array.isArray(obs?.delegatedToolsUsed)
        ? obs.delegatedToolsUsed.filter((t): t is string => typeof t === "string" && t.length > 0)
        : [];
      const entries: LedgerEntryInput[] = [
        {
          kind: "tool-result",
          iteration,
          // A guard's reply is not a tool result: it is never recorded as a success.
          success: meta?.frameworkInstrumentation === GUARD_OBSERVATION_TAG ? false : (obs?.success ?? true),
          preview: ev.preview,
          ...(toolName !== undefined ? { toolName } : {}),
          ...(meta?.toolCallId !== undefined ? { toolCallId: meta.toolCallId } : {}),
          ...(delegated.length > 0 ? { delegatedToolsUsed: delegated } : {}),
          ...(ev.storedKey !== undefined ? { storedKey: ev.storedKey } : {}),
          ...(ev.extractedFact !== undefined ? { extractedFact: ev.extractedFact } : {}),
          ...(meta?.frameworkInstrumentation === GUARD_OBSERVATION_TAG ? { harnessAuthored: true as const } : {}),
          ...(step.metadata?.intervention?.actor === TOOL_GATE_ACTOR || obs?.failureKind === "refused"
            ? { refused: true as const }
            : {}),
          ...(obs?.failureKind !== undefined ? { failureKind: obs.failureKind } : {}),
          ...(returnedNothing(step) ? { empty: true as const } : {}),
          stepId: step.id,
        },
      ];
      // verify() output rides on observation step metadata (act.ts attaches it).
      // Persist it as a first-class per-step verdict (audit 01: verdicts were
      // recorded only on step metadata, never queryable as ledger facts).
      const verif = meta?.verification as VerificationMeta | undefined;
      if (verif !== undefined && typeof verif.verified === "boolean") {
        entries.push({
          kind: "verdict",
          iteration,
          gate: "per-step",
          verified: verif.verified,
          ...(verif.summary !== undefined ? { reason: verif.summary } : {}),
        });
      }
      // The MID-LOOP verification gates. `gate: "in-loop"` was declared on
      // VerdictEntry and had zero writers, so `assess()`'s only verify-phase
      // signal was the TERMINAL verdict — which is minted exclusively by the
      // arbitrator's exit transitions and therefore never exists while the loop
      // is still running. The verify phase was unreachable (wiring audit
      // 2026-07-09). These guards already record their outcome as an observation
      // step tagged with the gate name; projecting it here makes the verdict a
      // queryable ledger fact WITHOUT any guard hand-building a ledger entry, so
      // the ledger single-writer invariant (check-ledger-writes.sh) still holds.
      if (toolName !== undefined && IN_LOOP_VERDICT_GATES.has(toolName)) {
        entries.push({
          kind: "verdict",
          iteration,
          gate: "in-loop",
          verified: obs?.success ?? false,
          reason: step.content,
        });
      }
      // Wave C.2 — a sub-agent tool observation carries the child's ledger,
      // already stamped `sub-agent:<name>` by the executor. Its entries merge
      // into the parent's ledger right after the spawn call's own tool-result,
      // so the child's tool calls / artifacts / verdicts become queryable facts
      // of the parent run instead of dying as a summary string. `appendEntries`
      // (via projectStepsToLedger / the ledgerSink) re-bases their seq into the
      // parent's dense index; the `pass` stamp — innermost-wins for a grandchild
      // — rides through untouched because it lives on the entry, not the seq.
      if (meta?.approvalJudged !== undefined) {
        const j = meta.approvalJudged;
        entries.push({
          kind: "approval-judged",
          iteration,
          toolName: j.toolName,
          effect: j.effect,
          tier: j.tier,
          ...(j.model !== undefined ? { model: j.model } : {}),
          decision: j.decision,
          ...(j.confidence !== undefined ? { confidence: j.confidence } : {}),
          rationale: j.rationale,
          latencyMs: j.latencyMs,
          stepId: step.id,
        });
      }
      if (meta?.subAgentLedger && meta.subAgentLedger.length > 0) {
        for (const { seq: _childSeq, ...rest } of meta.subAgentLedger) {
          entries.push(rest as LedgerEntryInput);
        }
      }
      return entries;
    }
    case "harness_signal":
      return [
        { kind: "harness-signal", iteration, signal: step.content, stepId: step.id },
      ];
    default:
      return [];
  }
}

/**
 * Grow `ledger` by the entries derived from `newSteps`, continuing seq
 * numbering. Pure — returns a NEW ledger.
 */
export function projectStepsToLedger(
  ledger: RunLedger | undefined,
  newSteps: readonly ReasoningStep[],
  iteration: number,
): RunLedger {
  const inputs: LedgerEntryInput[] = [];
  for (const s of newSteps) inputs.push(...stepToEntries(s, iteration));
  return appendEntries(ledger, inputs);
}

/**
 * The tool evidence once `steps` land on `prior` (default: nothing executed):
 * the same projection and fold `transitionState` applies, for a reader holding
 * steps that are not (yet) transitioned, e.g. the act phase mid-turn. Pure;
 * grows no run ledger.
 */
export function evidenceOfSteps(
  steps: readonly ReasoningStep[],
  prior: ToolEvidence = NO_TOOL_EVIDENCE,
): ToolEvidence {
  return steps.length === 0 ? prior : foldToolEvidence(prior, projectStepsToLedger([], steps, 0));
}
