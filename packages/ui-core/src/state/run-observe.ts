/**
 * Read-only views over a `RunState` for a cost meter and a step timeline. Pure: the bindings
 * (React and Vue `useRunCost`/`useRunSteps`, Svelte `runCost`/`runSteps`) only wrap or memoise these.
 */
import type { RunState } from "./run-machine.js";

/** One row of a run's step timeline: a tool call, a thought or an iteration marker. */
export interface StepEntry {
  readonly kind: "tool" | "thought" | "iteration";
  readonly label: string;
  readonly seq?: number;
  readonly durationMs?: number;
  readonly success?: boolean;
}

const NO_COST: { readonly tokens: number; readonly usd: number } = { tokens: 0, usd: 0 };

/**
 * The run's cost so far, zero before the first cost event.
 *
 * @example
 * ```ts
 * const { tokens, usd } = runCost(state);
 * ```
 */
export const runCost = (state: RunState): { readonly tokens: number; readonly usd: number } => state.cost ?? NO_COST;

/**
 * The run's step timeline, in stream order. A tool call is one row: its `ToolCallCompleted`
 * replaces the row its `ToolCallStarted` opened (matched by `callId`), so a finished call does not
 * show twice.
 *
 * @example
 * ```ts
 * for (const step of runSteps(state)) console.log(step.kind, step.label);
 * ```
 */
export const runSteps = (state: RunState): readonly StepEntry[] => {
  const out: StepEntry[] = [];
  const toolIndexByCallId = new Map<string, number>();
  for (const e of state.events) {
    switch (e._tag) {
      case "ToolCallStarted": {
        toolIndexByCallId.set(e.callId, out.length);
        out.push({ kind: "tool", label: `→ ${e.toolName}`, seq: e.seq });
        break;
      }
      case "ToolCallCompleted": {
        const entry: StepEntry = {
          kind: "tool",
          label: `✓ ${e.toolName}`,
          seq: e.seq,
          durationMs: e.durationMs,
          success: e.success,
        };
        const idx = toolIndexByCallId.get(e.callId);
        if (idx !== undefined) out[idx] = entry;
        else out.push(entry);
        break;
      }
      case "ThoughtEmitted":
        out.push({ kind: "thought", label: e.content.slice(0, 80), seq: e.seq });
        break;
      case "IterationProgress":
        out.push({ kind: "iteration", label: `iteration ${e.iteration}`, seq: e.seq });
        break;
      default:
        break;
    }
  }
  return out;
};
