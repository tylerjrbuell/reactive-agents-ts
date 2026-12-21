/**
 * Pure summary & collapse helpers for the inline chat work-step accordion
 * (`Worked for 12s >` / `Working for 4s >`), folding completed reasoning and
 * tool-call blocks cleanly without tall noisy boxes.
 */

export interface WorkStepSummaryInput {
  readonly streaming: boolean;
  readonly hasThinking: boolean;
  readonly toolCallCount: number;
  readonly stepCount: number;
  readonly failedCount: number;
  readonly durationMs?: number | undefined;
}

export interface WorkStepSummary {
  readonly visible: boolean;
  readonly live: boolean;
  readonly label: string;
  readonly detail: string;
  readonly failedCount: number;
}

/** Format an elapsed work duration into a compact human-readable label (`12s`, `1.4s`, `1m 15s`). */
export function formatWorkDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "<1s";
  if (ms < 1000) return "<1s";
  const secs = ms / 1000;
  if (secs < 10) {
    const rounded = Math.round(secs * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  if (secs < 60) return `${Math.round(secs)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Derive the single-line summary for a turn's reasoning & tool-call accordion. */
export function workStepSummary(input: WorkStepSummaryInput): WorkStepSummary {
  const hasWork = input.hasThinking || input.toolCallCount > 0 || input.stepCount > 0;
  if (!hasWork) {
    return { visible: false, live: false, label: "", detail: "", failedCount: 0 };
  }

  const live = input.streaming;
  const verb = live ? "Working" : "Worked";
  const detailParts: string[] = [];
  if (input.toolCallCount > 0) {
    detailParts.push(`${input.toolCallCount} ${input.toolCallCount === 1 ? "tool" : "tools"}`);
  } else if (input.stepCount > 0) {
    detailParts.push(`${input.stepCount} ${input.stepCount === 1 ? "step" : "steps"}`);
  } else if (input.hasThinking) {
    detailParts.push("thought");
  }
  const detail = detailParts.join(" · ");

  const hasDuration = input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs > 0;
  const label = hasDuration
    ? `${verb} for ${formatWorkDuration(input.durationMs!)}`
    : detail
      ? `${verb} · ${detail}`
      : verb;

  return {
    visible: true,
    live,
    label,
    detail,
    failedCount: input.failedCount,
  };
}

/** Default collapsed for completed turns, open while live, with explicit user toggle taking precedence. */
export function shouldCollapseWorkAccordion(opts: {
  readonly live: boolean;
  readonly pinnedOpen: boolean | null;
}): boolean {
  if (opts.pinnedOpen !== null) return !opts.pinnedOpen;
  return !opts.live;
}
