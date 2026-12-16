/**
 * Think step: this iteration's resource meter text (harness switch
 * `resourceMeter`, default OFF; GH #329).
 *
 * Reads the meter from the iteration's first projection (assembly/resource-meter.ts),
 * runs the `prompt.meter` harness hook when the run has a harness pipeline,
 * and caps the result at {@link RESOURCE_METER_TOKEN_CAP} tokens. think.ts
 * then re-projects with the text, so `project()` stays the sole assembler and
 * `volatileTailStage` places the line in the message tail. Compaction and
 * result projection run before the volatile tail, so the meter line never
 * changes what they keep.
 *
 * With the switch off this returns `undefined` without reading anything or
 * firing the hook (no taps run), so the request is byte-identical to a run
 * without the switch.
 */
import { Effect } from "effect";
import type { HarnessPipeline, MeterCtx } from "@reactive-agents/core";
import type { KernelState } from "../../state/kernel-state.js";
import { asKernelStateLike } from "../../state/kernel-state.js";
import type { ResolvedHarness } from "../../../harness-config.js";
import type { Projection } from "../../../assembly/project.js";
import {
  RESOURCE_METER_TOKEN_CAP,
  capResourceMeterText,
  readResourceMeter,
  renderResourceMeter,
} from "../../../assembly/resource-meter.js";

/** Inputs of {@link resourceMeterText}. */
export interface ResourceMeterTurnInput {
  readonly state: KernelState;
  readonly h: Pick<ResolvedHarness, "resourceMeter">;
  /** The run's harness pipeline, when it has one (`KernelInput.harnessPipeline`). */
  readonly pipeline: HarnessPipeline | undefined;
  readonly strategy: string;
  /** The iteration's projection without the meter. */
  readonly projection: Projection;
  /** Wire tokens of this call's tools array; absent when the call ships no allocator figure. */
  readonly schemaTokens?: number;
  /** Clock for the time-left field; defaults to `Date.now()`. */
  readonly nowMs?: number;
}

/**
 * The meter line for this iteration, or `undefined` when the switch is off,
 * nothing renders, or a `prompt.meter` transform returned `null`. A transform
 * that fails keeps the default text. Never fails.
 */
export const resourceMeterText = (args: ResourceMeterTurnInput): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    if (args.h.resourceMeter !== true) return undefined;
    const { state, pipeline, projection } = args;
    const reading = readResourceMeter(
      state,
      {
        request: projection.request,
        window: projection.trace.capability.window,
        ...(args.schemaTokens !== undefined ? { schemaTokens: args.schemaTokens } : {}),
      },
      args.nowMs ?? Date.now(),
    );
    const defaultText = renderResourceMeter(reading);
    const ctx: MeterCtx = {
      iteration: state.iteration,
      phase: "think",
      state: asKernelStateLike(state),
      strategy: args.strategy,
      reading,
    };
    const text = pipeline
      ? yield* Effect.tryPromise(() => pipeline.transform('prompt.meter', defaultText, ctx)).pipe(
          Effect.orElseSucceed(() => defaultText),
        )
      : defaultText;
    if (text === null) return undefined;
    const capped = capResourceMeterText(text, RESOURCE_METER_TOKEN_CAP);
    return capped.length > 0 ? capped : undefined;
  });
