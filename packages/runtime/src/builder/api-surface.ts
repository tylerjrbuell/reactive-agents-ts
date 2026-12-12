/**
 * Public API surface helpers for ReactiveAgentBuilder (W26-B-2 step 1).
 *
 * Hoists two pieces out of builder.ts:
 *   - `fromConfig` / `fromJSON` factories used by the `ReactiveAgents` namespace
 *   - `invokeUserHookSafely` — internal helper used by `withHook` to surface
 *     escaped lifecycle-hook errors through the builder's `_errorHandler`.
 *
 * `ReactiveAgents.create` stays in builder.ts because it constructs the class
 * directly — keeping it inline avoids the dynamic-import dance and matches the
 * `new ReactiveAgentBuilder()` line's location next to the class definition.
 */
import { Data } from "effect";
import { errorMessage } from "@reactive-agents/core";
import type { ReactiveAgentBuilder } from "../builder.js";
import type { LifecycleHook, RawHookResult } from "../types.js";
import type {
  KernelTurnHookContext,
  KernelTurnErrorHookContext,
  KernelTurnPhase,
} from "../lifecycle-hook-types.js";
import type { RuntimeErrors } from "../errors.js";
import { runHookResultForSideEffect } from "../hooks-normalize.js";

/**
 * Reconstruct a builder from an AgentConfig object.
 *
 * The returned builder is fully configured and can be further customized
 * with additional builder methods before calling `.build()`.
 */
export const reactiveAgentsFromConfig = async (
  config: import("../agent-config.js").AgentConfig,
): Promise<ReactiveAgentBuilder> => {
  const { agentConfigToBuilder } = await import("../agent-config.js");
  return agentConfigToBuilder(config);
};

/**
 * Reconstruct a builder from a JSON string containing an AgentConfig.
 * Parses and validates the JSON before reconstructing the builder.
 * Throws a ParseError if the JSON is invalid.
 */
export const reactiveAgentsFromJSON = async (
  json: string,
): Promise<ReactiveAgentBuilder> => {
  const { agentConfigFromJSON, agentConfigToBuilder } = await import(
    "../agent-config.js"
  );
  const config = agentConfigFromJSON(json);
  return agentConfigToBuilder(config);
};

/**
 * Tagged error raised internally when a fail-closed (`onFailure: "block"`)
 * kernel lifecycle hook throws, rejects, fails, or times out (GH #327).
 * `runPhaseHooks` recognizes `_tag === "HookFailureBlock"` and converts it into
 * `{ abort: "stop", reason }` across every kernel phase while keeping
 * `PhaseHookFn`'s `Promise<void>` return type intact.
 */
export class HookFailureBlock extends Data.TaggedError("HookFailureBlock")<{
  readonly reason: string;
  readonly message: string;
}> {}

class LifecycleHookTimeoutError extends Data.TaggedError("LifecycleHookTimeoutError")<{
  readonly message: string;
}> {}

async function runWithOptionalTimeout(
  promise: Promise<void>,
  timeoutMs: number | undefined,
): Promise<void> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new LifecycleHookTimeoutError({ message: `lifecycle hook timed out after ${timeoutMs}ms` }));
    }, timeoutMs);
  });
  try {
    await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run a user lifecycle hook and route any escaping error to the builder's
 * `_errorHandler` (when set) or `console.warn` (fallback). Resolves HS-14 (#74):
 * hook errors are no longer silently discarded.
 *
 * When `hook.onFailure === "block"` (GH #327), a synchronous throw, rejected
 * Promise, failed Effect, or `hook.timeoutMs` expiry rejects with a
 * {@link HookFailureBlock} so `runPhaseHooks` stops execution before tools
 * run (fail-closed).
 */
export async function invokeUserHookSafely(
  self: ReactiveAgentBuilder,
  hook: LifecycleHook,
  ctx: {
    phase: string;
    iteration: number;
    state?: Readonly<import("@reactive-agents/core").KernelStateLike>;
  },
): Promise<void> {
  const surface = (err: unknown): void => {
    const handler = (
      self as unknown as {
        _errorHandler?: (
          e: RuntimeErrors | Error,
          c: {
            taskId: string;
            phase: string;
            iteration: number;
            lastStep?: string;
          },
        ) => void;
      }
    )._errorHandler;
    const normalized = err instanceof Error ? err : new Error(String(err));
    if (handler) {
      try {
        handler(normalized, {
          taskId: "",
          phase: ctx.phase,
          iteration: ctx.iteration,
        });
      } catch {
        // Handler-of-handler crash: swallow to avoid recursion; preserve original via console.warn
        console.warn(
          "[reactive-agents] error handler crashed while reporting lifecycle hook failure:",
          normalized,
        );
      }
      return;
    }
    console.warn(
      "[reactive-agents] lifecycle hook threw (no errorHandler registered):",
      normalized,
    );
  };
  const maybeFailClosed = (err: unknown): Promise<void> => {
    if (hook.onFailure !== "block") return Promise.resolve();
    const reason = `hook-failure:${ctx.phase}:${hook.timing}:${errorMessage(err)}`;
    return Promise.reject(new HookFailureBlock({ reason, message: reason }));
  };
  // The kernel fires only think/act/observe (applyHookRegistration), so this
  // hook's handler accepts the per-turn context. before/after carry the
  // kernel state; on-error does not.
  const turnCtx: KernelTurnHookContext | KernelTurnErrorHookContext =
    ctx.state === undefined
      ? { phase: ctx.phase as KernelTurnPhase, iteration: ctx.iteration }
      : { phase: ctx.phase as KernelTurnPhase, iteration: ctx.iteration, state: ctx.state };
  let result: RawHookResult<unknown>;
  try {
    result = (hook.handler as (c: KernelTurnHookContext | KernelTurnErrorHookContext) => RawHookResult<unknown>)(turnCtx);
  } catch (err) {
    surface(err);
    return maybeFailClosed(err);
  }
  try {
    await runWithOptionalTimeout(runHookResultForSideEffect(result), hook.timeoutMs);
  } catch (err) {
    surface(err);
    return maybeFailClosed(err);
  }
}
