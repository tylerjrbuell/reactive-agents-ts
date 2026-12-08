/**
 * Spawn-agent tool handlers — wrap the sub-agent executor (from
 * sub-agent-executor.ts) for the `spawn-agent` (single) and
 * `spawn-agents` (batch) tool calls.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { Effect, Option } from "effect";
import { EventBus } from "@reactive-agents/core";
import { ChildDashboardRegistry } from "@reactive-agents/observability";
import {
  createManageAgentsHandler,
  resolveSpawnModel,
  ToolExecutionError,
  type BackgroundSpawnResult,
  type SubAgentResult,
} from "@reactive-agents/tools";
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
  spawnNames.length > 0 && permits("manage-agents") ? [...spawnNames, "manage-agents"] : spawnNames;

/** A background spawn's immediate answer (not a blocking `SubAgentResult`, which also carries `subAgentName`). */
const isStartedBackground = (r: SubAgentResult | BackgroundSpawnResult): r is BackgroundSpawnResult =>
  "childId" in r && !("subAgentName" in r);

/**
 * A batch where every child failed or was refused (none succeeded, none started
 * in the background) is a failed tool call; each child's reason is in the message.
 * One success or one started background child leaves the batch result as is.
 */
const failWhenNoneStarted = (
  results: readonly (SubAgentResult | BackgroundSpawnResult)[],
  input: Record<string, unknown>,
): Effect.Effect<void, ToolExecutionError> => {
  const failed = results.filter((r): r is SubAgentResult => !isStartedBackground(r) && !r.success);
  if (results.length === 0 || failed.length !== results.length) return Effect.void;
  return Effect.fail(
    new ToolExecutionError({
      message:
        `spawn-agents: all ${results.length} sub-agents failed. ` +
        failed.map((r) => `${r.subAgentName}: ${r.summary}`).join(" | "),
      toolName: "spawn-agents",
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
      const task =
        typeof args.task === "string"
          ? args.task
          : JSON.stringify(args.task ?? "");
      const subName =
        typeof args.name === "string" && args.name.trim().length > 0
          ? args.name.trim()
          : deriveSubAgentName(task);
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
      const rawTasks = Array.isArray(args.tasks)
        ? (args.tasks as unknown[])
        : [];
      const failFast = args.failFast === true;
      const maxConcurrency =
        typeof args.maxConcurrency === "number"
          ? Math.max(1, args.maxConcurrency)
          : Math.max(1, rawTasks.length);

      const taskArgs: SubAgentTaskArgs[] = rawTasks.map((item) => {
        const obj = item as Record<string, unknown>;
        const taskStr = typeof obj.task === "string" ? obj.task : "";
        const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
        return {
          task: taskStr,
          name: rawName.length > 0 ? rawName : deriveSubAgentName(taskStr),
          role: typeof obj.role === "string" ? obj.role : undefined,
          instructions:
            typeof obj.instructions === "string"
              ? obj.instructions
              : undefined,
          tone: typeof obj.tone === "string" ? obj.tone : undefined,
          tools: Array.isArray(obj.tools)
            ? (obj.tools as unknown[]).filter(
                (x): x is string => typeof x === "string",
              )
            : undefined,
          access: parseAccess(obj.access),
          batchSize: rawTasks.length,
        };
      });

      // Each sub-agent forks into this fiber's tree (via the executor) and is
      // run concurrently by Effect.all. buildSubAgentTask never fails, so a
      // child failure is already a `SubAgentResult{success:false}` — no cascade.
      // failFast aborts remaining children on the first FAILED result.
      // A top-level `background: true` is the default for a task that sets none;
      // a task's own `background` (including an explicit false) wins.
      const defaultBackground = args.background === true;
      const wantsBackground = (i: number): boolean => {
        const own = (rawTasks[i] as Record<string, unknown>).background;
        return typeof own === "boolean" ? own : defaultBackground;
      };
      // Every task asks for background: start them all and answer with their ids,
      // in order. (A batch has no failFast / concurrency to apply: starting is instant.)
      if (rawTasks.length > 0 && taskArgs.every((_, i) => wantsBackground(i))) {
        const started = yield* Effect.forEach(taskArgs, (ta, i) =>
          runTask(ta, (rawTasks[i] as Record<string, unknown>).model, runtimeShared, true),
        );
        yield* failWhenNoneStarted(started, args);
        return started;
      }

      const results: (SubAgentResult | BackgroundSpawnResult)[] = yield* Effect.all(
        taskArgs.map((ta, i) =>
          runTask(ta, (rawTasks[i] as Record<string, unknown>).model, runtimeShared, wantsBackground(i)).pipe(
            Effect.flatMap((r) =>
              failFast && !isStartedBackground(r) && !r.success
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
          succeeded: results.filter((r) => !isStartedBackground(r) && r.success).length,
          failed: results.filter((r) => !isStartedBackground(r) && !r.success).length,
        },
      };
    });

  return { spawnHandler, spawnAgentsHandler, manageAgentsHandler: createManageAgentsHandler(manageAgentsHandler) };
};
