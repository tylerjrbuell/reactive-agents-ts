import { Effect } from "effect";
import { emitErrorSwallowed } from "@reactive-agents/core";
import { detectToolCallShape } from "@reactive-agents/tools";
import { buildEvidenceCorpusFromSteps, extractIdentifiers, type ReasoningStep } from "@reactive-agents/reasoning";
import type { ChatMessage } from "../chat.js";
import { loopStopNote, type LoopStopSummary } from "../loop-stop-summary.js";

/** Observability tag carried on the swallowed-error trace event when a reply is skipped. */
export const SHAPED_REPLY_SKIPPED_TAG = "ShapedAssistantReplySkipped";

/**
 * True when `content` is shaped like a failed tool call. The chat engine has no
 * tool-surface handle, so this uses the detector's structural checks only
 * (empty known-name list); legit JSON answers and prose are not shaped.
 */
export function isShapedAssistantReply(content: string, knownToolNames: Iterable<string> = []): boolean {
  return detectToolCallShape(content, knownToolNames).shaped;
}

/** Emit the observable swallowed-error event for dropped shaped exchange(s). */
function emitSkipped(site: string, dropped: number): void {
  void Effect.runPromise(
    emitErrorSwallowed({
      site,
      tag: SHAPED_REPLY_SKIPPED_TAG,
      message: `dropped ${dropped} shaped assistant turn(s) and their paired user turn(s) from model-visible history`,
    }),
  ).catch(() => {});
}

/** The assistant side of one recorded turn: the reply, or a failed run's note. */
export interface AssistantTurn {
  readonly content: string;
  readonly failed?: true;
  readonly error?: string;
  /** The durable run behind a failed turn (`agent.resumeRun(runId)`). */
  readonly runId?: string;
  /** True when the failed run was loop-stopped and Continue (`resumeRun`) is available. */
  readonly resumable?: true;
  /** Tool-grounded identifiers extracted from this turn's observations (GH #611; `[]` when none). */
  readonly groundedIds?: readonly string[];
}

/** Structural slice of a run result supplying reasoning steps / scratchpad for GH #611 ID grounding. */
export interface GroundedIdsRunInput {
  readonly groundedIds?: readonly string[];
  readonly reasoningSteps?: readonly {
    readonly id?: string;
    readonly type: string;
    readonly content: string;
    readonly metadata?: Record<string, unknown>;
  }[];
  readonly scratchpad?: Readonly<Record<string, string>>;
  readonly metadata?: {
    readonly reasoningSteps?: readonly {
      readonly id?: string;
      readonly type: string;
      readonly content: string;
      readonly metadata?: Record<string, unknown>;
    }[];
    readonly scratchpad?: Readonly<Record<string, string>>;
  };
}

/**
 * Extract tool-grounded identifier strings from a run result's observation
 * evidence corpus (GH #611). Returns `[]` when no tool observations produced
 * identifiers — never extracts from assistant prose.
 */
export function groundedIdsFromRunResult(run: GroundedIdsRunInput): readonly string[] {
  if (run.groundedIds !== undefined) return [...run.groundedIds];
  const steps = run.metadata?.reasoningSteps ?? run.reasoningSteps;
  if (!steps || steps.length === 0) return [];
  const scratchpadObj = run.metadata?.scratchpad ?? run.scratchpad;
  const scratchpad =
    scratchpadObj !== undefined ? new Map(Object.entries(scratchpadObj)) : undefined;
  const corpus = buildEvidenceCorpusFromSteps(steps as readonly ReasoningStep[], scratchpad);
  return extractIdentifiers(corpus);
}

/** Direct-path (no-tool) assistant turn carrying explicit empty `groundedIds: []` (GH #611). */
export function directAssistantTurn(content: string): AssistantTurn {
  return { content, groundedIds: [] };
}

/**
 * The history text that stands for a failed run: no answer was given, and why.
 * A loop-stopped run (`stop`) also says what it had done and that Continue is
 * available, so the next turn does not redo the finished steps.
 */
export function failedRunNote(cause: string | undefined, stop?: { readonly summary: LoopStopSummary; readonly resumable: boolean }): string {
  const reason = typeof cause === "string" && cause.trim().length > 0 ? cause.trim() : "unknown cause";
  if (stop === undefined) return `[previous run failed: ${reason}; no answer was given]`;
  return `[previous run failed: ${reason}; no answer was given. ${loopStopNote(stop.summary)}.${stop.resumable ? " Continue is available." : ""}]`;
}

/**
 * The assistant turn a finished run records. A run that failed (`success:
 * false`) and did not pause records {@link failedRunNote} with `failed: true`
 * and its cause, never its output: the output of a failed run is narration or
 * an unfinished draft, and replaying it as an answer made the model repeat the
 * same steps on the next turn (2026-11-10). The user turn is still recorded so
 * a follow-up ("try again") has a referent. A paused run (`status` set) and a
 * successful run record their output unchanged.
 */
export function assistantTurnOf(run: {
  readonly output: string;
  readonly success?: boolean;
  readonly status?: string;
  readonly error?: string;
  readonly runId?: string;
  readonly loopStop?: LoopStopSummary;
  readonly resumable?: boolean;
} & GroundedIdsRunInput): AssistantTurn {
  if (run.success !== false || run.status !== undefined) {
    const hasGroundingSource =
      run.groundedIds !== undefined ||
      run.metadata?.reasoningSteps !== undefined ||
      run.reasoningSteps !== undefined;
    return hasGroundingSource
      ? { content: run.output, groundedIds: groundedIdsFromRunResult(run) }
      : { content: run.output };
  }
  const resumable = run.resumable === true && run.runId !== undefined;
  return {
    content: failedRunNote(run.error, run.loopStop !== undefined ? { summary: run.loopStop, resumable } : undefined),
    failed: true,
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.runId !== undefined ? { runId: run.runId } : {}),
    ...(resumable ? { resumable: true as const } : {}),
  };
}

/**
 * Rows for one completed turn. A tool-call-shaped assistant reply (a failed
 * text tool call) records NOTHING: both the shaped reply and the user turn it
 * answered are dropped. Evidence (llama3.2:3b): any leftover odd assistant turn
 * (the shaped text, an omission placeholder, "(no response)") re-primes the
 * failure 8/10; a clean history 0/10. Dropping the pair keeps strict
 * user/assistant alternation. Emits `ErrorSwallowed` tagged
 * {@link SHAPED_REPLY_SKIPPED_TAG} (no-op without an EventBus). A failed-run
 * turn ({@link assistantTurnOf}) keeps its `failed` / `error` fields.
 */
export function recordedTurnPair(userContent: string, assistant: string | AssistantTurn): ChatMessage[] {
  const turn: AssistantTurn = typeof assistant === "string" ? { content: assistant } : assistant;
  if (isShapedAssistantReply(turn.content)) {
    emitSkipped("runtime/chat/history-hygiene.ts:recordedTurnPair", 1);
    return [];
  }
  return [
    { role: "user", content: userContent, timestamp: Date.now() },
    { role: "assistant", timestamp: Date.now(), ...turn },
  ];
}

/**
 * Heal an already-contaminated history: each shaped assistant row is removed
 * together with the user row it answered (same semantic as Cortex
 * `turnsToChatMessages`), preserving alternation. Pure; never mutates the
 * input; returns the input itself when nothing is shaped.
 */
export function healShapedAssistantTurns(history: readonly ChatMessage[]): readonly ChatMessage[] {
  if (!history.some((m) => m.role === "assistant" && isShapedAssistantReply(m.content))) return history;
  const out: ChatMessage[] = [];
  let dropped = 0;
  for (const m of history) {
    if (m.role === "assistant" && isShapedAssistantReply(m.content)) {
      if (out.length > 0 && out[out.length - 1]!.role === "user") out.pop();
      dropped++;
    } else {
      out.push(m);
    }
  }
  emitSkipped("runtime/chat/history-hygiene.ts:healShapedAssistantTurns", dropped);
  return out;
}
