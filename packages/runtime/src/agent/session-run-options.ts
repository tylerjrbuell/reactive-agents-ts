/**
 * session-run-options.ts — Structured `sessionMessages` pass-through (bypassing
 * `withHistoryBlock`) and `ReactiveAgent.chatSession()` wiring extracted out of
 * the LOC-pinned `reactive-agent.ts` shell.
 *
 * @module
 */
import { Effect } from "effect";
import {
  generateTaskId,
  type AgentEvent,
  type RunOrigin,
  type RunPosture,
  type SessionSnapshot,
  type Task,
  type TaskCurrentTurn,
} from "@reactive-agents/core";
import type { KernelMessage, SessionProjectionPolicy } from "@reactive-agents/reasoning";
import type { AgentResult } from "../builder/agent-result.js";
import type { ChatMessage } from "../chat.js";
import { activatedSkillNamesOfResult } from "../chat/activated-skills-carry.js";
import {
  ChatSession,
  SessionStateConflictError,
  createDurableChatSession,
  type ChatSessionExecutionResult,
  type ChatSessionTurnExecutor,
} from "../chat/durable-chat-session.js";
import type { ToolPosture } from "../chat/todo-seed.js";
import { makeInMemoryRunStore } from "../services/in-memory-run-store.js";
import { RunStoreLive, RunStoreService, type RunStore } from "../services/run-store.js";
import type { SessionEntryStore } from "../services/session-entry-store.js";
import { currentTurnCarry, withHistoryBlock } from "./history-block.js";
import type { TaskInput } from "./task-input.js";

/** Key under `task.metadata.context` carrying structured `KernelMessage[]` session history. */
export const SESSION_MESSAGES_CONTEXT_KEY = "sessionMessages";

/** Options-bag mixin for passing structured `KernelMessage[]` directly into the kernel. */
export interface SessionMessagesOption {
  /**
   * Structured multi-turn `KernelMessage[]` seed (produced by `projectSession`).
   * Mutually exclusive with legacy `history` — passing both throws
   * {@link SessionStateConflictError}. Bypasses `withHistoryBlock` flattening.
   */
  readonly sessionMessages?: readonly KernelMessage[];
}

/** Result of resolving `history` vs `sessionMessages` for a single `run()` / `runStream()` call. */
export interface ResolvedRunTaskInput {
  readonly taskInput: TaskInput;
  readonly currentTurn?: TaskCurrentTurn;
  readonly sessionMessages?: readonly KernelMessage[];
}

/**
 * Resolve `input` for `ReactiveAgent.run()` / `runStream()`, enforcing strict
 * single-state-owner mutual exclusion between legacy `history` and structured
 * `sessionMessages`.
 *
 * - Both non-empty -> throws {@link SessionStateConflictError}.
 * - Non-empty `sessionMessages` -> returns `input` unflattened (bypasses `withHistoryBlock`).
 * - Otherwise -> delegates to `withHistoryBlock` + `currentTurnCarry` (100% legacy parity).
 */
export function resolveTaskInputForRun(
  input: TaskInput,
  history?: readonly ChatMessage[],
  sessionMessages?: readonly KernelMessage[],
): ResolvedRunTaskInput {
  const hasHistory = history !== undefined && history.length > 0;
  const hasSessionMessages = sessionMessages !== undefined && sessionMessages.length > 0;

  if (hasHistory && hasSessionMessages) {
    throw new SessionStateConflictError({
      sessionId: "run",
      reason: "history-and-session-messages-conflict",
      message:
        "Cannot pass both legacy `history` and structured `sessionMessages` to run()/runStream(); choose a single state owner.",
    });
  }

  if (hasSessionMessages) {
    return {
      taskInput: input,
      sessionMessages,
    };
  }

  const taskInput = withHistoryBlock(input, history);
  const { currentTurn } = currentTurnCarry(input, history);
  return {
    taskInput,
    ...(currentTurn !== undefined ? { currentTurn } : {}),
  };
}

/**
 * Attach `sessionMessages` onto `task.metadata.context` without mutating
 * existing metadata when absent (byte-identical for legacy runs).
 */
export function withSessionMessagesMetadata<
  T extends { readonly context?: Record<string, unknown> },
>(meta: T, sessionMessages?: readonly KernelMessage[]): T {
  if (!sessionMessages || sessionMessages.length === 0) return meta;
  return {
    ...meta,
    context: {
      ...(meta.context ?? {}),
      [SESSION_MESSAGES_CONTEXT_KEY]: sessionMessages,
    },
  };
}

const VALID_KERNEL_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "tool_result"]);

/**
 * Read structured `KernelMessage[]` from `task.metadata.context.sessionMessages`.
 * Returns `undefined` when absent or empty.
 */
export function readSessionMessages(
  task: Pick<Task, "metadata">,
): readonly KernelMessage[] | undefined {
  const raw = task.metadata?.context?.[SESSION_MESSAGES_CONTEXT_KEY];
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const valid = raw.filter(
    (item): item is KernelMessage =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as { role?: unknown }).role === "string" &&
      VALID_KERNEL_ROLES.has((item as { role: string }).role),
  );
  return valid.length > 0 ? valid : undefined;
}

/**
 * Scoped SQLite {@link SessionEntryStore} adapter backed by `RunStoreLive(dbPath)`.
 * Opens and closes the `runs.db` handle per operation so file-backed durable
 * agents persist chat sessions onto the exact same `runs.db` with zero leaked
 * descriptors and zero second database.
 */
export function makeScopedSqliteSessionEntryStore(dbPath: string): SessionEntryStore {
  const withStore = <A>(
    fn: (store: RunStore) => Effect.Effect<A, never>,
  ): Effect.Effect<A, never> =>
    Effect.flatMap(RunStoreService, fn).pipe(Effect.provide(RunStoreLive(dbPath)));

  return {
    appendSessionEntry: (entry) => withStore((s) => s.appendSessionEntry(entry)),
    getSessionEntry: (entryId) => withStore((s) => s.getSessionEntry(entryId)),
    listSessionEntries: (sessionId) => withStore((s) => s.listSessionEntries(sessionId)),
    getSessionChain: (sessionId, headEntryId) =>
      withStore((s) => s.getSessionChain(sessionId, headEntryId)),
    forkSessionEntries: (sourceSessionId, targetSessionId, fromEntryId) =>
      withStore((s) => s.forkSessionEntries(sourceSessionId, targetSessionId, fromEntryId)),
    saveSessionSnapshot: (snapshot) => withStore((s) => s.saveSessionSnapshot(snapshot)),
    getLatestSessionSnapshot: (sessionId) =>
      withStore((s) => s.getLatestSessionSnapshot(sessionId)),
    deleteSessionEntries: (sessionId) => withStore((s) => s.deleteSessionEntries(sessionId)),
  };
}

/** Minimal agent surface needed by {@link createAgentChatSession}. */
export interface ChatSessionHostAgent {
  readonly run: (
    input: TaskInput,
    options?: {
      readonly taskId?: string;
      readonly maxIterations?: number;
      readonly sessionId?: string;
      readonly workspace?: string;
      readonly posture?: RunPosture;
      readonly origin?: RunOrigin;
      readonly toolPosture?: ToolPosture;
      readonly signal?: AbortSignal;
      readonly sessionMessages?: readonly KernelMessage[];
    },
  ) => Promise<AgentResult>;
  readonly getDurableInfo: () =>
    | { readonly dbPath: string; readonly agentId: string; readonly store?: RunStore }
    | undefined;
  readonly subscribe?: <T extends AgentEvent["_tag"]>(
    tag: T,
    handler: (event: Extract<AgentEvent, { _tag: T }>) => void,
  ) => Promise<() => void>;
}

/** Options accepted by `ReactiveAgent.chatSession(options?)`. */
export interface AgentChatSessionOptions {
  /** Stable session identifier (auto-generated if omitted). */
  readonly sessionId?: string;
  /** Optional explicit {@link SessionEntryStore} / {@link RunStore} override. */
  readonly store?: SessionEntryStore;
  /** Static system prompt projected ahead of append-only history (kept byte-identical across turns). */
  readonly staticSystemPrompt?: string;
  /** Tool declarations projected at position 0 of the cache prefix. */
  readonly tools?: readonly unknown[];
  /** Dual-tier projection and compaction policy overrides. */
  readonly policy?: SessionProjectionPolicy;
  /** Optional initial sticky snapshot values for a brand-new session. */
  readonly initialSnapshot?: Partial<Omit<SessionSnapshot, "sessionId" | "updatedAt">>;
  /** Optional custom turn executor (overrides default `agent.run()` delegation). */
  readonly executor?: ChatSessionTurnExecutor;
  /** Optional clock override for deterministic timestamps. */
  readonly now?: () => number;
}

/**
 * Create a durable {@link ChatSession} wired to `agent.run(..., { sessionMessages })`
 * and backed by the agent's existing {@link RunStore} (C1 — zero second database).
 */
export function createAgentChatSession(
  agent: ChatSessionHostAgent,
  options?: AgentChatSessionOptions,
): ChatSession {
  const durable = agent.getDurableInfo();
  const store: SessionEntryStore =
    options?.store ??
    durable?.store ??
    (durable?.dbPath !== undefined
      ? makeScopedSqliteSessionEntryStore(durable.dbPath)
      : makeInMemoryRunStore());

  const executor: ChatSessionTurnExecutor =
    options?.executor ??
    (async (ctx): Promise<ChatSessionExecutionResult> => {
      const taskId = String(generateTaskId());
      let cacheReadTokens = 0;
      let cacheCreationTokens = 0;
      let sawCacheRead = false;
      let sawCacheCreation = false;
      let unsub: (() => void) | undefined;

      if (agent.subscribe) {
        unsub = await agent.subscribe("LLMRequestCompleted", (event) => {
          if (event.taskId !== taskId) return;
          if (typeof event.cacheReadTokensIn === "number") {
            cacheReadTokens += event.cacheReadTokensIn;
            sawCacheRead = true;
          }
          if (typeof event.cacheCreationTokensIn === "number") {
            cacheCreationTokens += event.cacheCreationTokensIn;
            sawCacheCreation = true;
          }
        });
      }

      try {
        const result = await agent.run(ctx.input, {
          taskId,
          sessionMessages: ctx.sessionMessages,
          sessionId: ctx.sessionId,
          ...(ctx.options?.maxIterations !== undefined
            ? { maxIterations: ctx.options.maxIterations }
            : {}),
          ...(ctx.options?.workspace !== undefined
            ? { workspace: ctx.options.workspace }
            : {}),
          ...(ctx.options?.posture !== undefined ? { posture: ctx.options.posture } : {}),
          ...(ctx.options?.origin !== undefined ? { origin: ctx.options.origin } : {}),
          ...(ctx.options?.toolPosture !== undefined
            ? { toolPosture: ctx.options.toolPosture }
            : {}),
          ...(ctx.options?.signal !== undefined ? { signal: ctx.options.signal } : {}),
        });

        const newlyActivated = activatedSkillNamesOfResult(result);
        const existingSkills = new Set(ctx.snapshot.activatedSkills.map((s) => s.name));
        const mergedSkills =
          newlyActivated.some((name) => !existingSkills.has(name))
            ? [
                ...ctx.snapshot.activatedSkills,
                ...newlyActivated
                  .filter((name) => !existingSkills.has(name))
                  .map((name) => ({ name, activatedAt: Date.now() })),
              ]
            : undefined;

        const toolsUsed = result.metadata.toolCalls?.map((t) => t.name);

        return {
          output: result.output,
          success: result.success,
          ...(result.runId !== undefined ? { runId: result.runId } : {}),
          taskId: result.taskId,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(toolsUsed !== undefined && toolsUsed.length > 0 ? { toolsUsed } : {}),
          ...(result.metadata.reasoningSteps !== undefined
            ? { reasoningSteps: result.metadata.reasoningSteps }
            : {}),
          ...(result.metadata.scratchpad !== undefined
            ? { scratchpad: result.metadata.scratchpad }
            : {}),
          tokens: result.metadata.tokensUsed,
          ...(result.metadata.inputTokens !== undefined
            ? { inputTokens: result.metadata.inputTokens }
            : {}),
          ...(result.metadata.outputTokens !== undefined
            ? { outputTokens: result.metadata.outputTokens }
            : {}),
          ...(sawCacheRead ? { cacheReadTokens } : {}),
          ...(sawCacheCreation ? { cacheCreationTokens } : {}),
          cost: result.metadata.cost,
          ...(result.pendingApproval !== undefined
            ? { pendingApproval: result.pendingApproval }
            : {}),
          ...(result.pendingInteraction !== undefined
            ? { pendingInteraction: result.pendingInteraction }
            : {}),
          ...(result.loopStop !== undefined ? { loopStop: result.loopStop } : {}),
          ...(result.terminatedBy !== undefined ? { terminatedBy: result.terminatedBy } : {}),
          ...(mergedSkills !== undefined
            ? { snapshotPatch: { activatedSkills: mergedSkills } }
            : {}),
        };
      } finally {
        unsub?.();
      }
    });

  return createDurableChatSession({
    ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    store,
    ...(options?.staticSystemPrompt !== undefined
      ? { staticSystemPrompt: options.staticSystemPrompt }
      : {}),
    ...(options?.tools !== undefined ? { tools: options.tools } : {}),
    ...(options?.policy !== undefined ? { policy: options.policy } : {}),
    ...(options?.initialSnapshot !== undefined
      ? { initialSnapshot: options.initialSnapshot }
      : {}),
    ...(options?.now !== undefined ? { now: options.now } : {}),
    executor,
  });
}

export type { ChatSession };
