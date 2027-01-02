/**
 * Spawn-agent tool handlers — wrap the sub-agent executor (from
 * sub-agent-executor.ts) for the `spawn-agent` (single) and
 * `spawn-agents` (batch) tool calls.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { Effect, Option } from "effect";
import { EventBus } from "@reactive-agents/core";
import { getRunSlot } from "@reactive-agents/core/internal/run-scope";
import { ChildDashboardRegistry } from "@reactive-agents/observability";
import {
  createManageAgentsHandler,
  isBackgroundSpawnResult,
  MANAGE_AGENTS_TOOL_NAME,
  resolveSpawnModel,
  SPAWN_AGENTS_TOOL_NAME,
  ToolExecutionError,
  type BackgroundSpawnResult,
  type SubAgentResult,
} from "@reactive-agents/tools";
import { childAgentsSlot, type ChildAgents } from "../../child-agents.js";
import type {
  SubAgentTaskArgs,
  SubAgentRuntimeShared,
} from "./sub-agent-executor.js";
import { refusedSpawnResult } from "./sub-agent-delegation-policy.js";
import { parseAccess } from "./sub-agent-access.js";
import { manageAgentsHandler } from "./manage-agents-handler.js";

/**
 * The delegation tool names a child is given: `manage-agents` rides along only
 * when the child may spawn at all and the tool policy (`permits`) allows it.
 */
export const withManageAgents = (
  spawnNames: readonly string[],
  permits: (name: string) => boolean,
): readonly string[] =>
  spawnNames.length > 0 && permits(MANAGE_AGENTS_TOOL_NAME) ? [...spawnNames, MANAGE_AGENTS_TOOL_NAME] : spawnNames;


/**
 * A batch where every child failed or was refused (none succeeded, none started
 * in the background) is a failed tool call; each child's reason is in the message.
 * One success or one started background child leaves the batch result as is.
 */
const failWhenNoneStarted = (
  results: readonly (SubAgentResult | BackgroundSpawnResult)[],
  input: Record<string, unknown>,
): Effect.Effect<void, ToolExecutionError> => {
  const failed = results.filter((r): r is SubAgentResult => !isBackgroundSpawnResult(r) && !r.success);
  if (results.length === 0 || failed.length !== results.length) return Effect.void;
  return Effect.fail(
    new ToolExecutionError({
      message:
        `spawn-agents: all ${results.length} sub-agents failed. ` +
        failed.map((r) => `${r.subAgentName}: ${r.summary}`).join(" | "),
      toolName: SPAWN_AGENTS_TOOL_NAME,
      input,
    }),
  );
};

// Derive a descriptive kebab-case name from a task description.
// Extracts the primary action verb + object from the task text.
const deriveSubAgentName = (task: string): string => {
  const lower = task
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .trim();
  const words = lower.split(/\s+/).filter((w) => w.length > 2);
  // Skip filler words to find meaningful action + object
  const FILLER = new Set([
    "the",
    "and",
    "for",
    "from",
    "with",
    "that",
    "this",
    "via",
    "into",
    "then",
    "also",
    "all",
    "its",
    "are",
    "was",
    "has",
    "have",
    "been",
    "will",
    "can",
    "should",
  ]);
  const meaningful = words.filter((w) => !FILLER.has(w)).slice(0, 3);
  if (meaningful.length === 0) return "sub-agent";
  return meaningful.join("-").slice(0, 30);
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const normalizeSubAgentName = (name: string): string => name.trim().toLowerCase();

/**
 * Check whether a sub-agent with the same normalized name is already active or
 * settled (completed / partial / failed) in this run's registry. `stopped`
 * children are not continuable and do not block a fresh spawn.
 */
const checkDuplicateSubAgentName = (
  registry: ChildAgents,
  name: string,
): SubAgentResult | undefined => {
  const norm = normalizeSubAgentName(name);
  if (norm.length === 0) return undefined;
  const active = registry.list().find((c) => normalizeSubAgentName(c.name) === norm);
  if (active !== undefined) {
    return refusedSpawnResult(
      name,
      `Sub-agent "${name}" is already active (agentId: ${active.id}, status: ${active.status}). ` +
        `Do not spawn a duplicate — call manage-agents({ action: "wait", id: "${active.id}" }) to await its result, ` +
        `or manage-agents({ action: "steer", id: "${active.id}", message: "..." }) to redirect it.`,
    );
  }
  const finishedList = registry.finished();
  for (let i = finishedList.length - 1; i >= 0; i--) {
    const settled = finishedList[i]!;
    if (
      normalizeSubAgentName(settled.name) === norm &&
      (settled.status === "completed" || settled.status === "partial" || settled.status === "failed")
    ) {
      return refusedSpawnResult(
        name,
        `Sub-agent "${name}" already ran and settled (agentId: ${settled.id}, status: ${settled.status}). ` +
          `Do not re-spawn it — call manage-agents({ action: "continue", id: "${settled.id}", message: "..." }) to follow up in place, ` +
          `or manage-agents({ action: "result", id: "${settled.id}" }) to read its output.`,
      );
    }
  }
  return undefined;
};

/** One `spawn-agents` batch element after normalisation. */
interface BatchEntry {
  readonly task: SubAgentTaskArgs;
  /** The element's own `model` request, checked by `runTask`. */
  readonly model: unknown;
  /** The element's own `background`; absent = the batch default. */
  readonly background?: boolean;
  /** The element's own `allowDuplicateName`; absent = the batch default (false). */
  readonly allowDuplicateName?: boolean;
  /** Set when the element was not an object or was rejected pre-spawn: nothing starts. */
  readonly malformed?: string;
}

/** Turn one model-supplied batch element into a {@link BatchEntry}; never throws. */
const normaliseBatchItem = (item: unknown, index: number, batchSize: number): BatchEntry => {
  if (!isRecord(item)) {
    return {
      task: { task: "", name: `task-${index + 1}`, batchSize },
      model: undefined,
      malformed: `Sub-agent not started: tasks[${index}] must be an object with a "task" string, got ${item === null ? "null" : Array.isArray(item) ? "an array" : typeof item}.`,
    };
  }
  const taskStr = typeof item.task === "string" ? item.task : "";
  const rawName = typeof item.name === "string" ? item.name.trim() : "";
  return {
    task: {
      task: taskStr,
      name: rawName.length > 0 ? rawName : deriveSubAgentName(taskStr),
      role: typeof item.role === "string" ? item.role : undefined,
      instructions: typeof item.instructions === "string" ? item.instructions : undefined,
      tone: typeof item.tone === "string" ? item.tone : undefined,
      tools: Array.isArray(item.tools) ? item.tools.filter((x): x is string => typeof x === "string") : undefined,
      access: parseAccess(item.access),
      batchSize,
    },
    model: item.model,
    ...(typeof item.background === "boolean" ? { background: item.background } : {}),
    ...(typeof item.allowDuplicateName === "boolean" ? { allowDuplicateName: item.allowDuplicateName } : {}),
  };
};

export interface SpawnHandlerDeps {
  /**
   * Function the spawn handler delegates to. In builder.ts this is
   * the local `buildSingleSubAgentTask` wrapper that captures parent
   * refs — by passing it as a dep we avoid pulling those refs into
   * this module.
   *
   * B8-T4: returns an Effect (forked into the parent's fiber tree by the
   * executor) rather than a detached Promise, so parent interruption reaches
   * in-flight children.
   */
  readonly buildSubAgentTask: (
    args: SubAgentTaskArgs,
    runtimeShared?: SubAgentRuntimeShared,
  ) => Effect.Effect<SubAgentResult, never, never>;
  /**
   * Models the parent's LLM may pick per spawn (`.withDynamicSubAgents({ allowedModels })`).
   * A `model` argument outside it, or any `model` when this is unset, is refused
   * as a failed result the parent's model reads; no child starts.
   */
  readonly allowedModels?: readonly string[];
  /**
   * Start a task as a background child (`background: true`): returns the
   * {@link BackgroundSpawnResult} at once, or the failed result of a refusal.
   * Absent: a `background` request is refused (nothing starts).
   */
  readonly startBackgroundSubAgent?: (
    args: SubAgentTaskArgs,
    runtimeShared?: SubAgentRuntimeShared,
  ) => Effect.Effect<BackgroundSpawnResult | SubAgentResult, never, never>;
}

export interface SpawnHandlers {
  /** The `manage-agents` tool handler (arguments validated, then {@link manageAgentsHandler}). */
  readonly manageAgentsHandler: (
    args: Record<string, unknown>,
  ) => Effect.Effect<unknown, Error>;
  readonly spawnHandler: (
    args: Record<string, unknown>,
  ) => Effect.Effect<unknown, Error>;
  readonly spawnAgentsHandler: (
    args: Record<string, unknown>,
  ) => Effect.Effect<unknown, Error>;
}

export const makeSpawnHandlers = (deps: SpawnHandlerDeps): SpawnHandlers => {
  const { buildSubAgentTask, startBackgroundSubAgent, allowedModels } = deps;

  /**
   * Run one task unless its `model` is refused; a refusal is a failed result,
   * never a throw. `background`: start it and return its {@link BackgroundSpawnResult}.
   */
  const runTask = (
    ta: SubAgentTaskArgs,
    requestedModel: unknown,
    runtimeShared: SubAgentRuntimeShared,
    background = false,
  ): Effect.Effect<SubAgentResult | BackgroundSpawnResult, never, never> => {
    const decision = resolveSpawnModel(allowedModels, requestedModel);
    if (!decision.ok) return Effect.succeed(refusedSpawnResult(ta.name, decision.refusal));
    const task = decision.model !== undefined ? { ...ta, model: decision.model } : ta;
    if (!background) return buildSubAgentTask(task, runtimeShared);
    return startBackgroundSubAgent !== undefined
      ? startBackgroundSubAgent(task, runtimeShared)
      : Effect.succeed(refusedSpawnResult(ta.name, "Sub-agent not started: background spawn is unavailable here."));
  };

  /** {@link runTask} for a normalised batch element; a malformed one is a failed result. */
  const runBatchEntry = (
    e: BatchEntry,
    runtimeShared: SubAgentRuntimeShared,
    background: boolean,
  ): Effect.Effect<SubAgentResult | BackgroundSpawnResult, never, never> =>
    e.malformed !== undefined
      ? Effect.succeed(refusedSpawnResult(e.task.name, e.malformed))
      : runTask(e.task, e.model, runtimeShared, background);

  const spawnHandler = (args: Record<string, unknown>) =>
    // Resolve the parent's EventBus from ambient context (the tool handler runs
    // inside the parent's runtime) so the child can JOIN it — audit G1. Reading
    // via serviceOption keeps the handler's requirement channel `never` and
    // degrades gracefully (undefined ⇒ today's isolated-bus behavior).
    Effect.gen(function* () {
      const busOpt = yield* Effect.serviceOption(EventBus);
      // Resolve the run's ChildDashboardRegistry from ambient context — same
      // pattern as EventBus above. For a root-level spawn this is the root's
      // own registry; for a nested (recursive) spawn it's whatever registry
      // was threaded into THIS agent's own light runtime, which — thanks to
      // sub-agent-executor.ts always re-threading it — is still the root's.
      const registryOpt = yield* Effect.serviceOption(ChildDashboardRegistry);
      const runtimeShared: SubAgentRuntimeShared = {
        sharedEventBus: Option.getOrUndefined(busOpt),
        sharedChildDashboardRegistry: Option.getOrUndefined(registryOpt),
      };
      const rawTask = typeof args.task === "string" ? args.task.trim() : "";
      if (rawTask.length === 0) {
        return {
          ok: false,
          success: false,
          error:
            'spawn-agent: "task" must be a non-empty string. ' +
            'Example: { "name": "researcher", "task": "Summarize the latest API pricing docs" }',
        };
      }
      const task = rawTask;
      const subName =
        typeof args.name === "string" && args.name.trim().length > 0
          ? args.name.trim()
          : deriveSubAgentName(task);
      const allowDuplicateName = args.allowDuplicateName === true;
      if (!allowDuplicateName) {
        const childRegistry = yield* getRunSlot(childAgentsSlot);
        const duplicateRefusal = checkDuplicateSubAgentName(childRegistry, subName);
        if (duplicateRefusal !== undefined) return duplicateRefusal;
      }
      // Forked into THIS fiber's tree by the executor — parent interruption
      // reaches the child. No detached runPromise.
      return yield* runTask(
        {
          task,
          name: subName,
          role: typeof args.role === "string" ? args.role : undefined,
          instructions:
            typeof args.instructions === "string"
              ? args.instructions
              : undefined,
          tone: typeof args.tone === "string" ? args.tone : undefined,
          tools: Array.isArray(args.tools)
            ? (args.tools as unknown[]).filter(
                (x): x is string => typeof x === "string",
              )
            : undefined,
          access: parseAccess(args.access),
        },
        args.model,
        runtimeShared,
        args.background === true,
      );
    });

  const spawnAgentsHandler = (args: Record<string, unknown>) =>
    Effect.gen(function* () {
      const busOpt = yield* Effect.serviceOption(EventBus);
      // Resolve the run's ChildDashboardRegistry from ambient context — same
      // pattern as EventBus above. For a root-level spawn this is the root's
      // own registry; for a nested (recursive) spawn it's whatever registry
      // was threaded into THIS agent's own light runtime, which — thanks to
      // sub-agent-executor.ts always re-threading it — is still the root's.
      const registryOpt = yield* Effect.serviceOption(ChildDashboardRegistry);
      const runtimeShared: SubAgentRuntimeShared = {
        sharedEventBus: Option.getOrUndefined(busOpt),
        sharedChildDashboardRegistry: Option.getOrUndefined(registryOpt),
      };
      const rawTasks: readonly unknown[] = Array.isArray(args.tasks) ? args.tasks : [];
      const failFast = args.failFast === true;
      const maxConcurrency =
        typeof args.maxConcurrency === "number"
          ? Math.max(1, args.maxConcurrency)
          : Math.max(1, rawTasks.length);

      // Upfront batch validation BEFORE spawning any child: reject blank/missing
      // `task` on object entries and duplicate explicit names within the same
      // batch so 0 ghost children are ever started.
      const defaultAllowDuplicate = args.allowDuplicateName === true;
      const validationErrors: string[] = [];
      const seenExplicitBatchNames = new Set<string>();
      for (let i = 0; i < rawTasks.length; i++) {
        const item = rawTasks[i];
        if (!isRecord(item)) continue;
        const rawName = typeof item.name === "string" ? item.name.trim() : "";
        const trimmedTask = typeof item.task === "string" ? item.task.trim() : "";
        if (trimmedTask.length === 0) {
          validationErrors.push(
            `tasks[${i}]${rawName.length > 0 ? ` ("${rawName}")` : ""} is missing a non-empty "task" string.`,
          );
        }
        const allowDup =
          typeof item.allowDuplicateName === "boolean" ? item.allowDuplicateName : defaultAllowDuplicate;
        if (!allowDup && rawName.length > 0) {
          const norm = normalizeSubAgentName(rawName);
          if (seenExplicitBatchNames.has(norm)) {
            validationErrors.push(
              `tasks[${i}] duplicates explicit sub-agent name "${rawName}" within the same batch (each sub-agent must have a distinct name, or set allowDuplicateName: true).`,
            );
          } else {
            seenExplicitBatchNames.add(norm);
          }
        }
      }
      if (validationErrors.length > 0) {
        return {
          ok: false,
          success: false,
          error:
            `spawn-agents validation failed (0 sub-agents started): ${validationErrors.join(" ")} ` +
            'Example: { "tasks": [{ "name": "docs-worker", "task": "Summarize the API docs" }, { "name": "code-worker", "task": "Inspect the CLI handler" }] }',
          errors: validationErrors,
        };
      }

      // Normalise the batch once. A model-supplied element that is not an object
      // (null, a string, an array) becomes a refused task, never a TypeError.
      const childRegistry = yield* getRunSlot(childAgentsSlot);
      const seenBatchNames = new Set<string>();
      const entries: BatchEntry[] = rawTasks.map((item, i) => {
        const entry = normaliseBatchItem(item, i, rawTasks.length);
        if (entry.malformed !== undefined) return entry;
        const allowDup = entry.allowDuplicateName ?? defaultAllowDuplicate;
        if (allowDup) return entry;
        const duplicateRefusal = checkDuplicateSubAgentName(childRegistry, entry.task.name);
        if (duplicateRefusal !== undefined) {
          return { ...entry, malformed: duplicateRefusal.summary };
        }
        const norm = normalizeSubAgentName(entry.task.name);
        if (norm.length > 0 && seenBatchNames.has(norm)) {
          return {
            ...entry,
            malformed:
              `Sub-agent "${entry.task.name}" is duplicated within this spawn-agents batch. ` +
              `Each parallel sub-agent in a batch must have a distinct name (or set allowDuplicateName: true).`,
          };
        }
        if (norm.length > 0) seenBatchNames.add(norm);
        return entry;
      });

      // Each sub-agent forks into this fiber's tree (via the executor) and is
      // run concurrently by Effect.all. buildSubAgentTask never fails, so a
      // child failure is already a `SubAgentResult{success:false}` — no cascade.
      // failFast aborts remaining children on the first FAILED result.
      // A top-level `background: true` is the default for a task that sets none;
      // a task's own `background` (including an explicit false) wins.
      const defaultBackground = args.background === true;
      const wantsBackground = (e: BatchEntry): boolean => e.background ?? defaultBackground;
      // Every task asks for background: start them all and answer with their ids,
      // in order. (A batch has no failFast / concurrency to apply: starting is instant.)
      if (entries.length > 0 && entries.every(wantsBackground)) {
        const started = yield* Effect.forEach(entries, (e) => runBatchEntry(e, runtimeShared, true));
        yield* failWhenNoneStarted(started, args);
        return started;
      }

      const results: (SubAgentResult | BackgroundSpawnResult)[] = yield* Effect.all(
        entries.map((e) =>
          runBatchEntry(e, runtimeShared, wantsBackground(e)).pipe(
            Effect.flatMap((r) =>
              failFast && !isBackgroundSpawnResult(r) && !r.success
                ? Effect.fail(r)
                : Effect.succeed(r),
            ),
          ),
        ),
        { concurrency: Math.max(1, maxConcurrency) },
      ).pipe(
        // In failFast mode the first failed child short-circuits Effect.all;
        // recover the partial by re-running non-failFast is unnecessary — the
        // failed result itself is the error payload.
        Effect.catchAll((firstFailure) => Effect.succeed([firstFailure])),
      );

      yield* failWhenNoneStarted(results, args);

      return {
        results,
        summary: {
          total: results.length,
          succeeded: results.filter((r) => !isBackgroundSpawnResult(r) && r.success).length,
          failed: results.filter((r) => !isBackgroundSpawnResult(r) && !r.success).length,
        },
      };
    });

  return { spawnHandler, spawnAgentsHandler, manageAgentsHandler: createManageAgentsHandler(manageAgentsHandler) };
};
