/**
 * Feeds a chat agent's event bus into the Cortex ingest path in-process (the same
 * `CortexIngestService.handleEvent` Lab and gateway runs use), so sub-agents
 * spawned in a chat turn become their own run rows on the Beacon grid.
 *
 * Runs are keyed by the event's `taskId`, matching `CortexReporter`: a spawned
 * child has its own task id, so it lands on its own row instead of folding into
 * the parent's. Only the chat's ROOT runs (an `AgentStarted` with no
 * `parentRunId`) carry the chat `sessionId`, so a grid node links back to its chat.
 *
 * A turn aborted mid-run (Stop, or the client going away) gets no terminal bus
 * event from the runtime, so its runs would stay `live` forever. The handle
 * tracks runs that started and have not ended, and `closeOpenRuns` ends them
 * through the same ingest path: `ExecutionCancelled` (status `stopped`) or
 * `TaskFailed` (status `failed`).
 */
import { Effect } from "effect";
import { emitErrorSwallowed, errorTag, type AgentEvent } from "@reactive-agents/core";
import { JUDGMENT_EVENT_TAGS } from "@reactive-agents/ui-core";
import { CortexError } from "../errors.js";
import type { CortexIngestMessage } from "../types.js";
import { receiptOfResult, runReceiptEvent } from "./run-receipt.js";

/** The slice of `CortexIngestService` chat needs. */
export interface ChatIngestSink {
  readonly handleEvent: (
    agentId: string,
    runId: string,
    msg: CortexIngestMessage,
  ) => Effect.Effect<void, CortexError>;
}

/** The slice of a built agent chat needs: bus subscription. */
export interface SubscribableAgent {
  readonly subscribe: (handler: (event: AgentEvent) => void) => Promise<() => void>;
}

/** How to end the runs a turn left open. */
export type OpenRunEnd = { readonly kind: "stopped" } | { readonly kind: "failed"; readonly error: string };

/** A chat agent's ingest subscription. */
export interface ChatIngestHandle {
  /** Unsubscribe from the agent's bus. */
  readonly detach: () => void;
  /** Start a new turn: only runs started from now on are this turn's to close. */
  readonly beginTurn: () => void;
  /**
   * End every run this turn started that has not reported an end (a turn that
   * was aborted or broke). Runs of earlier turns (a durable run paused on an
   * approval) are left alone.
   */
  readonly closeOpenRuns: (end: OpenRunEnd) => void;
  /**
   * The arguments a tool call started with, from the bus `ToolCallStarted`
   * (core carries them post-heal), for this turn's calls. `undefined` when the
   * bus event had none or the call is unknown.
   */
  readonly startedArgsOf: (callId: string) => unknown;
  /**
   * Keep the receipt of a finished run (`run-receipt.ts`): pass the turn's `StreamCompleted`, or
   * the `AgentResult` of a resumed run. Stores nothing for a paused run, a value with no receipt,
   * or a run this agent's bus never reported (a direct-llm turn starts no run, and a receipt must
   * not file one).
   */
  readonly storeReceipt: (result: unknown) => void;
  /**
   * The run id of this turn's chat root while it is open (from the bus `AgentStarted`), else `undefined`.
   * The stream carries no run id before it ends, so this is how a steering request is matched to the turn it meant.
   */
  readonly liveRootRunId: () => string | undefined;
}

/**
 * A stream `ToolCallStarted` with its arguments filled from the bus when the
 * stream event has none, so a chat can show a long-running call's arguments
 * before it completes. Every other event passes through unchanged.
 */
export function withStartedArgs<E extends { readonly _tag: string }>(
  event: E,
  argsOf: ((callId: string) => unknown) | undefined,
): E {
  if (event._tag !== "ToolCallStarted" || argsOf === undefined) return event;
  const e = event as E & { readonly callId?: unknown; readonly args?: unknown };
  if (e.args !== undefined || typeof e.callId !== "string") return event;
  const args = argsOf(e.callId);
  return args === undefined ? event : { ...event, args };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

const ENDS: ReadonlySet<string> = new Set(["AgentCompleted", "AgentAborted", "TaskFailed", "ExecutionCancelled"]);

/**
 * Events a chat session publishes outside any run that still shape the next one: a mode switch has
 * no `taskId`. A user plan edit is not held: the framework stamps it (and every plan step event)
 * with the `sessionId`, and the plan itself is read from the session (`GET .../plan`), not from a run.
 */
const SESSION_EVENT_TAGS: readonly string[] = ["ChatModeChanged"];
const HELD_SESSION_MAX = 20;

/** Subscribe `agent` to `sink`. */
export async function attachChatIngest(
  agent: SubscribableAgent,
  sink: ChatIngestSink,
  opts: { readonly sessionId: string; readonly stableAgentId?: string },
): Promise<ChatIngestHandle> {
  const chatRoots = new Set<string>();
  // Runs of the current turn that started and have not ended.
  let open = new Set<string>();
  const agentIdOf = (taskId: string, own: string | undefined): string =>
    own ?? (chatRoots.has(taskId) ? opts.stableAgentId : undefined) ?? taskId;
  const agentIds = new Map<string, string>();
  // This turn's started-call arguments by call id (cleared each turn).
  let startedArgs = new Map<string, unknown>();
  // Session events that arrived with no run open, for the next chat root.
  let heldSession: AgentEvent[] = [];

  const send = (taskId: string, agentId: string, event: AgentEvent): void => {
    const msg: CortexIngestMessage = {
      v: 1,
      agentId,
      runId: taskId,
      ...(chatRoots.has(taskId) ? { sessionId: opts.sessionId } : {}),
      event,
    };
    Effect.runFork(
      sink.handleEvent(agentId, taskId, msg).pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({ site: "cortex/server/services/chat-ingest.ts", tag: errorTag(err) }),
        ),
      ),
    );
  };

  /** The one chat root still open this turn, else undefined (none, or ambiguous). */
  const onlyOpenRoot = (): string | undefined => {
    const roots = [...open].filter((t) => chatRoots.has(t));
    return roots.length === 1 ? roots[0] : undefined;
  };

  const detach = await agent.subscribe((event) => {
    const e = event as { readonly _tag: string } & Readonly<Record<string, unknown>>;
    if (e._tag === "ToolCallStarted" && e.args !== undefined) {
      const callId = str(e.callId);
      if (callId !== undefined) startedArgs.set(callId, e.args);
    }
    // `JudgmentEvaluated`, `JudgmentFailed` and `JudgmentShadow` carry no `taskId` (framework gap:
    // core `judgment-events.ts`). A chat session runs one root at a time, so the turn's open root is
    // the run that asked. `ApprovalJudged` names its run, a sub-agent's included, and is filed by
    // that id like any run event; one without an id came from no run and is dropped, not guessed.
    const taskId = str(e.taskId) ?? (JUDGMENT_EVENT_TAGS.includes(e._tag) ? onlyOpenRoot() : undefined);
    // A direct-llm turn starts no run: the framework publishes its `ChatTurn` events with taskId ""
    // (`packages/runtime/src/chat/engine.ts` publishTurns), which `str` reads as no run, so they fall
    // into the branch below and no run row is filed. The turn lives in the chat thread, not the run feed.
    if (taskId === undefined) {
      // Session-level events (a mode switch, a user plan edit) have no run: file them under the
      // open root, or hold them for the next root so the run they shaped shows them.
      if (SESSION_EVENT_TAGS.includes(e._tag)) {
        const root = onlyOpenRoot();
        if (root !== undefined) send(root, agentIds.get(root) ?? agentIdOf(root, undefined), event);
        else heldSession = [...heldSession, event].slice(-HELD_SESSION_MAX);
      }
      return;
    }
    if (e._tag === "AgentStarted") {
      if (str(e.parentRunId) === undefined) chatRoots.add(taskId);
      open.add(taskId);
    } else if (ENDS.has(e._tag) || e._tag === "RunPaused") {
      // A run held at a gate is waiting for the user, not open: a later turn close must not stop it.
      open.delete(taskId);
    }
    // A child's own agentId is its identity; the chat's stable id only labels the root.
    const agentId = agentIdOf(taskId, str(e.agentId));
    agentIds.set(taskId, agentId);
    send(taskId, agentId, event);
    if (e._tag === "AgentStarted" && chatRoots.has(taskId)) {
      for (const held of heldSession) send(taskId, agentId, held);
      heldSession = [];
    }
  });

  return {
    detach,
    beginTurn: () => {
      open = new Set();
      startedArgs = new Map();
    },
    startedArgsOf: (callId) => startedArgs.get(callId),
    liveRootRunId: onlyOpenRoot,
    storeReceipt: (result) => {
      const taskId = typeof result === "object" && result !== null ? str((result as { readonly taskId?: unknown }).taskId) : undefined;
      const receipt = receiptOfResult(result);
      const agentId = taskId !== undefined ? agentIds.get(taskId) : undefined;
      if (taskId === undefined || receipt === undefined || agentId === undefined) return;
      send(taskId, agentId, runReceiptEvent(taskId, agentId, receipt));
    },
    closeOpenRuns: (end) => {
      for (const taskId of [...open]) {
        open.delete(taskId);
        const event: AgentEvent =
          end.kind === "stopped"
            ? { _tag: "ExecutionCancelled", taskId }
            : { _tag: "TaskFailed", taskId, error: end.error };
        send(taskId, agentIds.get(taskId) ?? agentIdOf(taskId, undefined), event);
      }
    },
  };
}
