/**
 * exit-gate.ts — single deterministic explicit-contract exit gate.
 *
 * Propose/dispose for guard, cap, model, and harness exits. Evaluates ONLY
 * explicit contract requirements (declared requiredTools, declared delivery
 * conditions, minIterations, and non-empty answer when no verified artifact
 * landed). No heuristic prose scanning, no open-work todo/action guessing.
 */
import { Effect } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import {
  deliverableToContent,
  harnessSynthesisDeliverable,
  modelSynthesisDeliverable,
  type Deliverable,
} from "@reactive-agents/core";
import type { ReasoningStep } from "../../types/index.js";
import {
  transitionState,
  type KernelInput,
  type KernelRunOptions,
  type KernelState,
} from "../state/kernel-state.js";
import { contributeGuidance } from "../state/guidance-channel.js";
import { gateHistory } from "../state/resume-epoch.js";
import type { TerminalExtraMeta } from "../state/terminal-authority.js";
import { makeStep } from "../capabilities/sense/step-utils.js";
import { authorityOf } from "../capabilities/decide/authority.js";
import { deliverableTextOf } from "../capabilities/reason/assistant-turn.js";
import { honestDeclineOf } from "../capabilities/reason/act-or-answer-adaptive.js";
import { unresolvedThoughtSet } from "../capabilities/reflect/unresolved-steps.js";
import { emitGuardFired } from "../utils/diagnostics.js";
import { tryAutoJoinBackgroundChildren } from "../utils/background-children.js";
import { terminate, type TerminateOptions, type TerminateReason } from "./terminate.js";
import { missingRequiredToolsForInput } from "./runner-helpers/state-queries.js";
import { basisOfOutstanding, classifyContractOutstanding } from "./contract-outstanding.js";
import { unavailableRequiredTools, unavailableToolItem } from "./runner-helpers/tool-health.js";
import {
  assembleDeliverable,
  collectValidatedObservations,
  commitDeliverable,
  getDeliverableObservationContent,
  MIN_MODEL_SYNTHESIS_LENGTH,
  passthroughOutputDeliverable,
} from "./runner-helpers/deliverable.js";
import { artifactAnswer, deliverableEvidenceVerified, type DeliverableDecision } from "./runner-helpers/deliverable-decision.js";
import { runTerminalSynthesis } from "./terminal-synthesis.js";
import { collectToolData } from "./finalize.js";
import { buildSynthesisPrompt } from "./output-synthesis.js";
import { extractOutputFormat } from "../capabilities/comprehend/task-intent.js";
import { detectContinuationIntent } from "../capabilities/verify/quality-utils.js";
import { looksLikeHarnessInternalText } from "../capabilities/verify/harness-internal-text.js";

export type ExitProposer =
  | "stall_deliverable"
  | "required_tool_quota"
  | "low_delta_guard"
  | "loop_resolution"
  | "oracle_forced"
  | "dispatcher_early_stop"
  | "switching_exhausted"
  | "max_iterations"
  | "model";

export type ExitGateDecision = "accept" | "deny-once" | "deny" | "handoff";

export const isExitDenial = (decision: ExitGateDecision): boolean =>
  decision === "deny-once" || decision === "deny";

export interface ExitProposal {
  readonly proposedBy: ExitProposer;
  readonly kind: "soft" | "cap";
  readonly reason: TerminateReason;
  readonly deliverable: Deliverable;
  readonly extraMeta?: TerminalExtraMeta;
  readonly failure?: { readonly error: string; readonly stampReason?: boolean };
  readonly detail?: string;
  readonly outstanding?: readonly string[];
  readonly guardEvent?: ProposerGuardEvent;
}

export interface ProposerGuardEvent {
  readonly guard: string;
  readonly reason: string;
  readonly metadata?: Record<string, unknown>;
}

export const proposerOutcome = (decision: ExitGateDecision): "terminate" | "block" =>
  isExitDenial(decision) ? "block" : "terminate";

export const DISPATCHER_EARLY_STOP: Pick<ExitProposal, "proposedBy" | "kind" | "reason"> = {
  proposedBy: "dispatcher_early_stop",
  kind: "soft",
  reason: "dispatcher-early-stop",
};

export type ExitGateRecord = NonNullable<NonNullable<ReasoningStep["metadata"]>["exitGate"]>;

declare const gateDisposed: unique symbol;

export interface ExitDisposition {
  readonly decision: ExitGateDecision;
  readonly state: KernelState;
  readonly [gateDisposed]: true;
}

const disposed = (decision: ExitGateDecision, state: KernelState): ExitDisposition =>
  ({ decision, state }) as ExitDisposition;

export type HarnessExitEnd =
  | { readonly via: "terminate"; readonly options: TerminateOptions }
  | { readonly via: "fail"; readonly error: string }
  | { readonly via: "killswitch"; readonly terminatedBy: string; readonly aborted: boolean }
  | { readonly via: "arbitrated" };

export interface HarnessExitProposal {
  readonly proposedBy: "harness";
  readonly end: HarnessExitEnd;
}

export function proposeHarnessExit(state: KernelState, proposal: HarnessExitProposal): ExitDisposition {
  const { end } = proposal;
  if (end.via === "terminate") return disposed("accept", terminate(state, end.options));
  if (end.via === "arbitrated") return disposed("accept", state);
  if (end.via === "fail") {
    return disposed("accept", transitionState(state, { status: "failed", error: end.error }));
  }
  const ended = transitionState(state, {
    status: end.aborted ? "failed" : "done",
    meta: { ...state.meta, terminatedBy: end.terminatedBy },
  });
  return disposed(
    "accept",
    end.aborted ? ended : commitDeliverable(ended, passthroughOutputDeliverable(ended.output)),
  );
}

const NO_ANSWER = "write the final answer to the task (no answer has been written yet)";
const RAW_ONLY = "write the final answer from the gathered tool results (only raw tool output exists so far)";
const MODEL_DENIAL_CAP = 2;
const EVIDENCE_CHARS = 6000;
const SALVAGE_MAX_OBSERVATIONS = 8;
const SALVAGE_MAX_CHARS = 4000;
const SALVAGE_PER_OBS_CHARS = 800;

/** Explicit contract items not yet met (declared requiredTools + explicit delivery conditions). */
export function contractOutstanding(
  state: KernelState,
  input: KernelInput,
  output: string,
): readonly string[] {
  return classifyContractOutstanding(state, input, output).blocking.map((b) => b.text);
}

function explicitAnswerGap(d: Deliverable): string | undefined {
  if (d.source === "sentinel") return NO_ANSWER;
  if (deliverableToContent(d).trim().length === 0) return NO_ANSWER;
  if (d.source === "tool_artifact" || (d.source === "harness_synthesis" && d.synthesized === undefined)) {
    return RAW_ONLY;
  }
  return undefined;
}

/** Deterministic list of explicit unmet contract items if the run ended now with `d`. */
export function outstandingItems(
  state: KernelState,
  input: KernelInput,
  d: Deliverable,
): readonly string[] {
  const out = [...contractOutstanding(state, input, deliverableToContent(d))];
  if (!deliverableEvidenceVerified(state.ledger)) {
    const gap = explicitAnswerGap(d);
    if (gap !== undefined && !out.includes(gap)) out.push(gap);
  }
  return out;
}

export function exitDeniedBefore(steps: readonly ReasoningStep[]): boolean {
  return steps.some((s) => s.metadata?.exitGate?.gateDecision === "deny-once");
}

export function lastExitGateRecord(steps: readonly ReasoningStep[]): ExitGateRecord | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const record = steps[i]!.metadata?.exitGate;
    if (record !== undefined) return record;
  }
  return undefined;
}

export function hasHandoffMaterial(state: KernelState): boolean {
  if (state.steps.some((s) => getDeliverableObservationContent(state, s) !== null)) return true;
  const shaped = unresolvedThoughtSet(state.steps);
  return state.steps.some(
    (s) => s.type === "thought" && !shaped.has(s) && deliverableTextOf(s).trim().length >= MIN_MODEL_SYNTHESIS_LENGTH,
  );
}

export function latestModelDraft(state: KernelState): string | undefined {
  const shaped = unresolvedThoughtSet(state.steps);
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const step = state.steps[i]!;
    if (step.type !== "thought" || shaped.has(step) || (step.metadata?.assistantTurn?.callIds.length ?? 0) > 0) continue;
    const text = deliverableTextOf(step).trim();
    if (text.length >= MIN_MODEL_SYNTHESIS_LENGTH) return text;
  }
  return undefined;
}

function substantiveModelDraft(state: KernelState): string | undefined {
  const shaped = unresolvedThoughtSet(state.steps);
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const step = state.steps[i]!;
    if (step.type !== "thought" || shaped.has(step) || (step.metadata?.assistantTurn?.callIds.length ?? 0) > 0) continue;
    if (step.metadata?.exitGate?.gateDecision === "deny") continue;
    const text = deliverableTextOf(step).trim();
    if (text.length < MIN_MODEL_SYNTHESIS_LENGTH) continue;
    if (looksLikeHarnessInternalText(text)) continue;
    if (detectContinuationIntent(text).isContinuation) continue;
    return text;
  }
  return undefined;
}

/** Deterministic summary of validated tool observations when a run fails without a final draft. */
export function salvagedEvidenceSummary(state: KernelState): string | undefined {
  const observations = collectValidatedObservations(state);
  if (observations.length === 0) return undefined;
  const recent = observations.slice(-SALVAGE_MAX_OBSERVATIONS);
  const lines: string[] = [`Partial findings salvaged from ${observations.length} successful tool call(s):`];
  let budget = SALVAGE_MAX_CHARS - lines[0]!.length;
  for (const obs of recent) {
    const trimmed = obs.content.trim();
    if (trimmed.length === 0) continue;
    const snippet = trimmed.length > SALVAGE_PER_OBS_CHARS ? `${trimmed.slice(0, SALVAGE_PER_OBS_CHARS)}…` : trimmed;
    const entry = `\n\n[${obs.toolName}]\n${snippet}`;
    if (entry.length > budget && lines.length > 1) break;
    lines.push(entry);
    budget -= entry.length;
  }
  return lines.length > 1 ? lines.join("") : undefined;
}

export interface UnfinishedEvidence {
  readonly toolName: string;
  readonly content: string;
}

export function unfinishedEvidence(state: KernelState): readonly UnfinishedEvidence[] | undefined {
  const salvageable =
    lastExitGateRecord(state.steps)?.gateDecision === "handoff" ||
    state.meta.terminatedBy === "thinking_runaway";
  if (state.status !== "failed" || !salvageable) return undefined;
  const evidence = collectValidatedObservations(state).map((o) => ({
    toolName: o.toolName,
    content: o.content.slice(0, EVIDENCE_CHARS),
  }));
  return evidence.length > 0 ? evidence : undefined;
}

export const UNFINISHED_HEADER = "Unfinished:";

export function unfinishedBlock(outstanding: readonly string[]): string {
  return `${UNFINISHED_HEADER}\n${outstanding.map((o) => `- ${o}`).join("\n")}`;
}

function handoffDecision(proposal: ExitProposal, outstanding: readonly string[]): DeliverableDecision {
  return {
    chosen: "model-final",
    accepted: false,
    why: `exit-gate handoff: the model's draft ships as a partial (${outstanding.length} item(s) unfinished)`,
    verdictSummary: `unfinished: ${outstanding.join("; ")}`,
    rejected: [],
    exitGate: { proposedBy: proposal.proposedBy, gateDecision: "handoff", outstanding, handoffSynthesis: false },
  };
}

function modelDenialsSinceLastToolCall(steps: readonly ReasoningStep[]): number {
  let denials = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.type === "action" && (s.metadata?.toolCall?.name ?? s.metadata?.toolUsed) !== "final-answer") break;
    const gate = s.metadata?.exitGate;
    if (gate?.proposedBy === "model" && gate.gateDecision === "deny") denials++;
  }
  return denials;
}

/** Pure disposition rule for an exit proposal. Enforces strict once-only `deny-once`. */
export function disposeExit(args: {
  readonly proposedBy?: ExitProposer;
  readonly kind: ExitProposal["kind"];
  readonly outstanding: readonly string[];
  readonly hasMaterial: boolean;
  readonly deniedBefore: boolean;
  readonly iteration: number;
  readonly llmCalls: number;
  readonly maxIterations: number;
  readonly answerOnly?: boolean;
  readonly unmeetableOnly?: boolean;
  readonly answerTurnGiven?: boolean;
  readonly answerTurnReaskDue?: boolean;
  readonly hasToolAttempts?: boolean;
  readonly modelDenialsSpent?: boolean;
}): ExitGateDecision {
  if (args.outstanding.length === 0) return "accept";
  if (args.unmeetableOnly === true) return args.hasMaterial ? "handoff" : "accept";
  if (args.proposedBy === "model") return args.modelDenialsSpent === true ? "handoff" : "deny";
  const roomForOneMore = args.iteration < args.maxIterations - 1 && args.llmCalls < args.maxIterations;
  if (args.kind === "soft" && !args.deniedBefore && roomForOneMore) return "deny-once";
  return args.hasMaterial ? "handoff" : "accept";
}

export function gateContent(record: ExitGateRecord): string {
  if (isExitDenial(record.gateDecision)) {
    const header = `⚠️ Not finished yet. Still outstanding:\n${record.outstanding.map((o) => `- ${o}`).join("\n")}\n`;
    if (record.answerTurnAt !== undefined && record.okToolCalls === 0) {
      return (
        header +
        "No tool calls have succeeded yet. Either call a tool to gather the needed data or clearly explain what failed; do not invent results or promise a next step."
      );
    }
    return (
      header +
      (record.answerTurnAt !== undefined
        ? "Write the final answer now using the tool results you already have (tools remain available if a needed value is still missing). "
        : "Do these now, using the tool results you already have. ") +
      "Do not describe a next step or ask for permission."
    );
  }
  return record.gateDecision === "handoff"
    ? `exit gate: ${record.proposedBy} stopped the run with ${record.outstanding.length} item(s) unfinished. Unfinished: ${record.outstanding.join("; ")}`
    : `exit gate: accepted ${record.proposedBy} exit`;
}

export function gateStep(record: ExitGateRecord, iteration: number, detail?: string): ReasoningStep {
  const body = gateContent(record);
  const content = detail !== undefined ? `${body}\n(${record.proposedBy}: ${detail})` : body;
  return makeStep("harness_signal", content, {
    exitGate: record,
    intervention: {
      actor: "exit-gate",
      authorityClass: authorityOf("exit-gate"),
      evidence: `${record.proposedBy} proposed ${record.reason}; outstanding: ${record.outstanding.join("; ")}`.slice(0, 200),
      whatChanged:
        record.gateDecision === "deny-once"
          ? "exit-gate: denied the exit once and named the outstanding items"
          : record.gateDecision === "deny"
            ? "exit-gate: denied the model's final answer and named the outstanding items"
            : "exit-gate: ended the run unfinished",
      iter: iteration,
    },
  });
}

const OUTCOME: Record<ExitGateDecision, "pass" | "block" | "terminate"> = {
  accept: "pass",
  "deny-once": "block",
  deny: "block",
  handoff: "terminate",
};

export function emitDisposition(taskId: string, state: KernelState, record: ExitGateRecord) {
  return emitGuardFired({
    taskId,
    iteration: state.iteration,
    guard: "exit_gate",
    outcome: OUTCOME[record.gateDecision],
    reason: record.reason,
    metadata: {
      proposedBy: record.proposedBy,
      gateDecision: record.gateDecision,
      outstanding: record.outstanding,
      outstandingBasis: record.outstandingBasis ?? [],
      handoffSynthesis: false,
    },
  });
}

function endOnProposal(state: KernelState, p: Pick<ExitProposal, "reason" | "deliverable" | "extraMeta">): KernelState {
  return terminate(state, {
    reason: p.reason,
    deliverable: p.deliverable,
    ...(p.extraMeta ? { extraMeta: p.extraMeta } : {}),
  });
}

function unfinishedReason(proposal: ExitProposal): string {
  return proposal.reason === "harness_deliverable" || proposal.reason === "harness_synthesis"
    ? proposal.proposedBy
    : proposal.reason;
}

/** Dispose of a guard, cap, or model exit proposal against the explicit contract. */
export function proposeExit(args: {
  readonly state: KernelState;
  readonly proposal: ExitProposal;
  readonly input: KernelInput;
  readonly maxIterations: number;
  readonly taskId: string;
  readonly accept?: (state: KernelState) => Effect.Effect<KernelState, never, never>;
}): Effect.Effect<ExitDisposition, never, never> {
  return Effect.gen(function* () {
    const { proposal } = args;
    let state = args.state;
    const autoJoined = yield* tryAutoJoinBackgroundChildren(state, args.taskId);
    if (autoJoined !== null) {
      return disposed(proposal.proposedBy === "model" ? "deny" : "deny-once", autoJoined);
    }
    const unavailable = unavailableRequiredTools(state, args.input);
    const replaced = new Set(unavailable.map((b) => `call the \`${b.toolName}\` tool`));
    const unavailableLines = unavailable.map(unavailableToolItem);
    const initialJudged =
      proposal.deliverable.source === "model_synthesis" &&
      deliverableToContent(proposal.deliverable).trim().length === 0
        ? assembleDeliverable(state)
        : proposal.deliverable;
    // When stall_deliverable proposes raw tool observations (e.g. because an
    // unconsumed spill bypassed assembleDeliverable's thought branch) yet the
    // model already wrote a substantive (>100 char) tool-backed answer and zero
    // explicit deterministic contract items failed, deliver that answer cleanly
    // instead of rejecting with RAW_ONLY / looping into a partial handoff.
    const promotedDraft =
      proposal.proposedBy === "stall_deliverable" &&
      initialJudged.source !== "model_synthesis" &&
      unavailableLines.length === 0 &&
      (proposal.outstanding ?? []).length === 0 &&
      collectValidatedObservations(state).length > 0 &&
      missingRequiredToolsForInput(state, args.input).length === 0
        ? (() => {
            const draft = substantiveModelDraft(state);
            if (draft === undefined) return undefined;
            return classifyContractOutstanding(state, args.input, draft).blocking.length === 0
              ? draft
              : undefined;
          })()
        : undefined;
    const effectiveProposal: ExitProposal =
      promotedDraft !== undefined
        ? {
            ...proposal,
            reason: "harness_synthesis",
            deliverable: modelSynthesisDeliverable({
              type: "thought",
              content: promotedDraft,
              iteration: state.iteration,
            }),
          }
        : proposal;
    const judged = promotedDraft !== undefined ? effectiveProposal.deliverable : initialJudged;
    const outstanding = [
      ...outstandingItems(state, args.input, judged).filter((item) => !replaced.has(item)),
      ...unavailableLines,
      ...(effectiveProposal.outstanding ?? []),
    ];
    const classified = classifyContractOutstanding(state, args.input, deliverableToContent(judged));
    const outstandingBasis = basisOfOutstanding(outstanding, classified, unavailableLines);
    const unmeetableOnly = unavailableLines.length > 0 && outstanding.every((item) => unavailableLines.includes(item));
    const decline =
      proposal.proposedBy === "model" ? undefined : honestDeclineOf(state, args.input, outstanding, outstandingBasis);
    if (decline !== undefined) {
      const record: ExitGateRecord = { proposedBy: proposal.proposedBy, gateDecision: "accept", reason: "honest_decline", outstanding };
      if (proposal.guardEvent !== undefined) {
        yield* emitGuardFired({ taskId: args.taskId, iteration: state.iteration, ...proposal.guardEvent, outcome: "terminate" });
      }
      yield* emitDisposition(args.taskId, state, record);
      return disposed(
        "accept",
        endOnProposal(state, {
          reason: "abstained",
          deliverable: modelSynthesisDeliverable({ type: "thought", content: decline.text, iteration: state.iteration }),
          extraMeta: { ...(proposal.extraMeta ?? {}), terminalSite: "honest-decline", abstention: { reason: decline.text, missing: decline.missing } },
        }),
      );
    }
    const history = gateHistory(state.steps, args.maxIterations);
    const answerOnly = classified.blocking.length === 0 && unavailableLines.length === 0;
    const modelBound = proposal.proposedBy === "model" && modelDenialsSinceLastToolCall(history) >= MODEL_DENIAL_CAP;
    const decision = disposeExit({
      proposedBy: proposal.proposedBy,
      kind: proposal.kind,
      outstanding,
      hasMaterial: hasHandoffMaterial(state),
      deniedBefore: exitDeniedBefore(history),
      iteration: state.iteration,
      llmCalls: state.llmCalls ?? 0,
      maxIterations: args.maxIterations,
      answerOnly,
      unmeetableOnly,
      modelDenialsSpent: modelBound,
    });
    const answerTurn = decision === "deny-once" && answerOnly;
    const record: ExitGateRecord = {
      proposedBy: proposal.proposedBy,
      gateDecision: decision,
      reason: proposal.reason,
      outstanding,
      outstandingBasis,
      ...(answerTurn
        ? { answerTurnAt: state.llmCalls ?? 0, okToolCalls: collectValidatedObservations(state).length }
        : {}),
    };
    if (proposal.guardEvent !== undefined) {
      yield* emitGuardFired({
        taskId: args.taskId,
        iteration: state.iteration,
        ...proposal.guardEvent,
        outcome: proposerOutcome(decision),
      });
    }
    yield* emitDisposition(args.taskId, state, record);
    if (decision !== "accept") {
      state = transitionState(state, {
        steps: [...state.steps, gateStep(record, state.iteration, proposal.detail)],
      });
    }
    if (isExitDenial(decision)) {
      const hint = gateContent(record).replace(/^⚠️ /, "");
      return disposed(
        decision,
        transitionState(state, {
          status: "thinking",
          pendingGuidance: contributeGuidance(state.pendingGuidance, [{ kind: "qualityGateHint", text: hint }]),
          error: null,
          meta: { ...state.meta, terminatedBy: undefined },
        }),
      );
    }
    if (decision === "accept" && proposal.failure !== undefined && outstanding.length > 0) {
      return disposed(
        decision,
        transitionState(state, {
          status: "failed",
          error: `${proposal.failure.error}\nOutstanding: ${outstanding.join("; ")}`,
          ...(proposal.failure.stampReason === true || proposal.extraMeta !== undefined
            ? {
                meta: {
                  ...state.meta,
                  ...(proposal.extraMeta ?? {}),
                  ...(proposal.failure.stampReason === true ? { terminatedBy: proposal.reason } : {}),
                },
              }
            : {}),
        }),
      );
    }
    if (decision === "accept" && args.accept !== undefined) {
      return disposed(decision, yield* args.accept(state));
    }
    if (decision === "accept") return disposed(decision, endOnProposal(state, effectiveProposal));
    const draft = latestModelDraft(state);
    if (draft !== undefined && missingRequiredToolsForInput(state, args.input).length === 0) {
      const shipped = terminate(state, {
        reason: proposal.reason,
        deliverable: modelSynthesisDeliverable({
          type: "thought",
          content: `${draft}\n\n${unfinishedBlock(record.outstanding)}`,
          iteration: state.iteration,
        }),
        extraMeta: { ...(proposal.extraMeta ?? {}), deliverableDecision: handoffDecision(proposal, record.outstanding) },
      });
      return disposed(
        decision,
        transitionState(shipped, { meta: { ...shipped.meta, terminatedBy: unfinishedReason(proposal) } }),
      );
    }
    const salvaged =
      proposal.proposedBy === "stall_deliverable" && missingRequiredToolsForInput(state, args.input).length === 0
        ? salvagedEvidenceSummary(state)
        : undefined;
    return disposed(
      decision,
      transitionState(state, {
        status: "failed",
        error:
          `${proposal.failure?.error ?? `The run stopped (${proposal.proposedBy}) before the model wrote a final answer.`}\n` +
          `Outstanding: ${outstanding.join("; ")}\n` +
          "The gathered tool evidence is attached unanswered (metadata.extensions.unfinishedEvidence)." +
          (salvaged ? `\n\n${salvaged}` : ""),
        meta: { ...state.meta, ...(proposal.extraMeta ?? {}), terminatedBy: unfinishedReason(proposal) },
      }),
    );
  });
}

export function proposeGuardExit(
  state: KernelState,
  proposedBy: ExitProposer,
  reason: TerminateReason,
  deliverable: Deliverable,
  input: KernelInput,
  options: KernelRunOptions,
  failure?: ExitProposal["failure"],
  guardEvent?: ProposerGuardEvent,
): Effect.Effect<ExitDisposition, never, never> {
  return proposeExit({
    state,
    proposal: {
      proposedBy,
      kind: "soft",
      reason,
      deliverable,
      ...(failure ? { failure } : {}),
      ...(guardEvent ? { guardEvent } : {}),
    },
    input,
    maxIterations: options.maxIterations,
    taskId: options.taskId ?? state.taskId,
  });
}

export function proposeCapExit(args: {
  readonly state: KernelState;
  readonly currentInput: KernelInput;
  readonly currentOptions: KernelRunOptions;
}): Effect.Effect<KernelState, never, never> {
  return Effect.gen(function* () {
    const { state, currentInput, currentOptions } = args;
    const max = currentOptions.maxIterations;
    const capped = state.iteration >= max || (state.llmCalls ?? 0) >= max;
    if (state.status === "done" || state.status === "failed" || !capped) return state;
    const deliverable =
      typeof state.output === "string" && state.output.trim().length > 0
        ? passthroughOutputDeliverable(state.output)
        : assembleDeliverable(state);
    const proposal: ExitProposal = {
      proposedBy: "max_iterations",
      kind: "cap",
      reason: "max_iterations",
      deliverable,
      extraMeta: { terminalSite: "iteration-cap" },
    };
    const taskId = currentOptions.taskId ?? state.taskId;
    const outstanding = outstandingItems(state, currentInput, deliverable);
    const onWork = outstanding.length === 0 ? artifactAnswer(state, latestModelDraft(state)) : undefined;
    if (onWork !== undefined) {
      return (yield* proposeExit({ state, proposal: { ...proposal, deliverable: onWork }, input: currentInput, maxIterations: max, taskId })).state;
    }

    const hasEmptyOutput = !(typeof state.output === "string" && state.output.trim().length > 0);
    const successfulToolCalls = Object.values(state.evidence.successfulCounts).reduce((a, b) => a + b, 0);
    const hasGatheredEvidence = successfulToolCalls > 0 || collectValidatedObservations(state).length > 0;
    const isIntermediatePass =
      state.meta.runIterationsLeft !== undefined && state.meta.runIterationsLeft > max;
    const hasThinkContext =
      state.meta.lastProjectedMessages !== undefined && state.meta.lastProjectedMessages.length > 0;
    if (
      hasEmptyOutput &&
      hasGatheredEvidence &&
      hasThinkContext &&
      !isIntermediatePass &&
      state.meta.pendingBatchDrained !== true &&
      state.meta.outputSynthesized !== true
    ) {
      const llmOpt = yield* Effect.serviceOption(LLMService);
      if (llmOpt._tag === "Some") {
        const hasCachedPrefix =
          state.meta.lastProjectedMessages !== undefined && state.meta.lastProjectedMessages.length > 0;
        const intent = extractOutputFormat(currentInput.task);
        const toolData = hasCachedPrefix ? "" : collectToolData(state.messages);
        const limitInstruction =
          `Iteration limit reached (${max}/${max} iterations). Synthesize your best possible final answer strictly from the tool evidence already gathered above.${intent.format ? ` Format as ${intent.format}.` : ""} Clearly note that the iteration limit was reached and state any gaps honestly; do not emit continuation promises.`;
        const prompt = hasCachedPrefix
          ? limitInstruction
          : `${buildSynthesisPrompt(toolData, intent.format, currentInput.task, intent)}\n\n${limitInstruction}`;
        const synth = yield* runTerminalSynthesis(llmOpt.value, {
          prompt,
          ...(state.meta.lastSystemPrompt !== undefined || currentInput.systemPrompt !== undefined
            ? { systemPrompt: state.meta.lastSystemPrompt ?? currentInput.systemPrompt }
            : {}),
          ...(hasCachedPrefix ? { conversationMessages: state.meta.lastProjectedMessages } : {}),
          traceContext: { taskId, iteration: state.iteration },
        });
        const candidate = synth.content.trim();
        const withSpend = transitionState(state, {
          tokens: state.tokens + synth.tokens,
          inputTokens: (state.inputTokens ?? 0) + (synth.inputTokens ?? 0),
          outputTokens: (state.outputTokens ?? 0) + (synth.outputTokens ?? 0),
          cost: state.cost + synth.cost,
          llmCalls: (state.llmCalls ?? 0) + 1,
        });
        if (candidate.length > 0 && !detectContinuationIntent(candidate).isContinuation) {
          const synthesized = commitDeliverable(
            withSpend,
            harnessSynthesisDeliverable([], undefined, candidate),
            {
              terminatedBy: "max_iterations",
              terminalSite: "iteration-cap",
              outputSynthesized: true,
              harnessAuthoredOutput: true,
              verificationWarning: `Reached iteration limit (${max}); synthesized from gathered evidence.`,
            },
          );
          yield* emitDisposition(taskId, synthesized, {
            proposedBy: "max_iterations",
            gateDecision: "accept",
            reason: "max_iterations",
            outstanding,
          });
          return synthesized;
        }
        // Synthesis timed out / failed / returned continuation preamble: never ship stale interim progress text.
        if (outstanding.length === 0) {
          const fallbackBody = deliverableToContent(deliverable).trim();
          const usableFallback =
            fallbackBody.length > 0 && !detectContinuationIntent(fallbackBody).isContinuation;
          const settled = usableFallback
            ? commitDeliverable(
                withSpend,
                harnessSynthesisDeliverable([], undefined, fallbackBody),
                {
                  terminatedBy: "max_iterations",
                  terminalSite: "iteration-cap",
                  outputSynthesized: true,
                  harnessAuthoredOutput: true,
                  verificationWarning: `Reached iteration limit (${max}); final synthesis unavailable, returning gathered evidence summary.`,
                },
              )
            : transitionState(withSpend, {
                meta: {
                  ...withSpend.meta,
                  terminatedBy: "max_iterations",
                  terminalSite: "iteration-cap",
                },
              });
          yield* emitDisposition(taskId, settled, {
            proposedBy: "max_iterations",
            gateDecision: "accept",
            reason: "max_iterations",
            outstanding: [],
          });
          return settled;
        }
      }
    }

    if (outstanding.length === 0 || !hasHandoffMaterial(state)) {
      yield* emitDisposition(taskId, state, {
        proposedBy: "max_iterations",
        gateDecision: "accept",
        reason: "max_iterations",
        outstanding: [],
      });
      return state;
    }
    return (yield* proposeExit({ state, proposal, input: currentInput, maxIterations: max, taskId })).state;
  });
}
