import { computed, unref, type ComputedRef, type Ref } from "vue";
import { runCost, runSteps, type RunState, type StepEntry } from "@reactive-agents/ui-core";

export type { StepEntry } from "@reactive-agents/ui-core";

/** A run state to read: the `state` ref from `useRun`, a getter, or a plain value. */
export type RunStateSource = RunState | Readonly<Ref<RunState>> | (() => RunState);

const read = (source: RunStateSource): RunState => (typeof source === "function" ? source() : unref(source));

/**
 * The run's cost so far (`{ tokens, usd }`, zero before the first cost event), recomputed when the
 * state changes. The value is ui-core's `runCost`.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useRun, useRunCost } from "@reactive-agents/vue";
 * const { state } = useRun({ endpoint: "/api/agent" });
 * const cost = useRunCost(state);
 * </script>
 * <template><span>{{ cost.tokens }} tokens, ${{ cost.usd.toFixed(4) }}</span></template>
 * ```
 */
export function useRunCost(state: RunStateSource): ComputedRef<{ readonly tokens: number; readonly usd: number }> {
  return computed(() => runCost(read(state)));
}

/**
 * The run's step timeline (tool calls, thoughts, iteration markers, in stream order), recomputed
 * when the state changes. The rows are ui-core's `runSteps`.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useRun, useRunSteps } from "@reactive-agents/vue";
 * const { state } = useRun({ endpoint: "/api/agent" });
 * const steps = useRunSteps(state);
 * </script>
 * <template>
 *   <ol><li v-for="(s, i) in steps" :key="i" :data-kind="s.kind">{{ s.label }}</li></ol>
 * </template>
 * ```
 */
export function useRunSteps(state: RunStateSource): ComputedRef<readonly StepEntry[]> {
  return computed(() => runSteps(read(state)));
}
