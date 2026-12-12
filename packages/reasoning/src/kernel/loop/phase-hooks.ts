/**
 * phase-hooks.ts — Shared harness phase-hook runner.
 *
 * Single implementation used by both the kernel loop (runner.ts) and the act
 * capability (act.ts). Previously act.ts hand-rolled this loop with
 * `Effect.promise(() => hook())`, which mismodels `PhaseHookFn`'s
 * sync-capable union return as `Promise<void>`. `await hook(...)` is the
 * correct invocation: it unwraps the `Promise<void>` branch and passes sync
 * control objects (`{abort}`) through untouched.
 *
 * NOTE: only `{abort}` is acted on. `{skip: true}` has no kernel semantics and
 * is ignored (the next hook still runs); the `skip` member of `PhaseHookFn`'s
 * return type lives in `@reactive-agents/core` and is a dead contract (#320).
 */
import { Data } from "effect";
import { errorMessage, type HarnessPipeline, type Phase, type PhaseHookFn } from "@reactive-agents/core";
import { type KernelState, asKernelStateLike } from "../state/kernel-state.js";

/**
 * The abort variant of `PhaseHookFn`'s return union, derived from the single
 * source of truth in `harness-types.ts` rather than hand-mirrored here. A
 * field added to `PhaseHookFn`'s abort shape (e.g. `meta`) now flows through
 * automatically instead of requiring a second manual edit that a compiler
 * can't verify stayed in sync.
 */
export type HookAbort = Extract<ReturnType<PhaseHookFn<Phase>>, { readonly abort: unknown }>;

/**
 * Execution policy for {@link runPhaseHooks} (GH #327).
 *
 * - `onFailure: "block"` — fail-closed (equivalent to Claude Agent SDK
 *   `on_failure="block"`): a throwing, rejecting, or timing-out hook returns
 *   `{ abort: "stop", reason }` rather than crashing or silently allowing execution.
 * - `onFailure: "throw"` (default) — propagate hook errors to the caller.
 * - `timeoutMs` — optional maximum duration (ms) per hook invocation.
 */
export interface PhaseHookRunOptions {
  readonly onFailure?: "block" | "throw";
  readonly timeoutMs?: number;
}

class PhaseHookTimeoutError extends Data.TaggedError("PhaseHookTimeoutError")<{
  readonly message: string;
}> {}

interface HookFailureBlockShape {
  readonly _tag: "HookFailureBlock";
  readonly reason: string;
}

const isHookFailureBlock = (err: unknown): err is HookFailureBlockShape =>
  typeof err === "object" &&
  err !== null &&
  "_tag" in err &&
  (err as { readonly _tag?: unknown })._tag === "HookFailureBlock" &&
  "reason" in err &&
  typeof (err as { readonly reason?: unknown }).reason === "string";

async function invokeHookBounded(
  hook: PhaseHookFn<Phase>,
  ctx: Parameters<PhaseHookFn<Phase>>[0],
  timeoutMs: number | undefined,
): Promise<ReturnType<PhaseHookFn<Phase>>> {
  const resultPromise = Promise.resolve().then(() => hook(ctx));
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return resultPromise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new PhaseHookTimeoutError({ message: `phase hook timed out after ${timeoutMs}ms` }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([resultPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runPhaseHooks(
  pipeline: HarnessPipeline | undefined,
  kind: 'before' | 'after',
  phase: Phase,
  iteration: number,
  state: Readonly<KernelState>,
  options?: PhaseHookRunOptions,
): Promise<HookAbort | undefined> {
  if (!pipeline) return undefined;
  const hooks = pipeline.collectPhaseHooks(kind, phase);
  const failClosed = options?.onFailure === "block";
  const timeoutMs = options?.timeoutMs;
  for (const hook of hooks) {
    try {
      const result = await invokeHookBounded(
        hook,
        { phase, iteration, state: asKernelStateLike(state) },
        timeoutMs,
      );
      if (result && typeof result === 'object' && 'abort' in result) {
        return result;
      }
    } catch (err) {
      if (isHookFailureBlock(err)) {
        return {
          abort: "stop",
          reason: err.reason.startsWith("hook-failure:")
            ? err.reason
            : `hook-failure:${kind}-${phase}:${err.reason}`,
        };
      }
      if (failClosed) {
        return {
          abort: "stop",
          reason: `hook-failure:${kind}-${phase}:${errorMessage(err)}`,
        };
      }
      throw err;
    }
  }
  return undefined;
}

/**
 * Derive the `meta.terminatedBy` value for a killswitch-driven abort.
 *
 * Killswitches return `{ abort, reason }` from their phase hooks where `reason`
 * is the OBSERVABILITY contract — it explains WHY the agent stopped
 * (e.g. `"budget-limit:tokens:1000/512"`, `"max-iterations:5"`,
 * `"timeout-after:30s"`). Prior to this helper, the 4 kernel abort-transition
 * sites (runner bootstrap, runner before-think, act before-act, act after-act)
 * dropped `abort.reason` on the floor and left `state.meta.terminatedBy`
 * undefined — making every killswitch firing silent.
 *
 * The fallback `killswitch:${abort.abort}` is the failure-mode sentinel for the
 * case where a killswitch implementation forgets to set a reason; downstream
 * consumers (event-bus, debrief, observability) can still see that a
 * killswitch fired and which abort verb it used.
 *
 * Killswitch reasons are dynamic strings (e.g. budget templating) and so are
 * intentionally NOT enumerated in `TerminateReason` — they are surfaced as
 * raw strings on `meta.terminatedBy` (typed `string`).
 */
export function killswitchTerminatedBy(abort: HookAbort): string {
  return abort.reason ?? `killswitch:${abort.abort}`;
}
