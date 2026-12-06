import type { ContextWindowSize } from "@reactive-agents/core";
import type { AgentStreamEvent } from "../stream-types.js";

const LEVELS = ["low", "medium", "high", "critical"] as const;
type Level = (typeof LEVELS)[number];

type WindowSource = ContextWindowSize["source"];
// A Record keyed by the core union: a member added in core fails typecheck here until listed.
const WINDOW_SOURCES: Record<WindowSource, true> = { provider: true, capability: true, declared: true, estimated: true };
const isWindowSource = (v: unknown): v is WindowSource =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(WINDOW_SOURCES, v);

/**
 * Project a core-bus `ContextPressure` event onto the public stream shape.
 * Returns `undefined` for another task or a malformed payload. No window is
 * invented here: the core event carries the window it was measured against, and
 * `windowSource` says where that window came from (`estimated` = the kernel's
 * fallback guess for a model with no known window). An unknown `windowSource`
 * value is dropped, not forwarded.
 */
export function toContextPressureStreamEvent(
  busEvent: unknown,
  taskId: string,
): AgentStreamEvent | undefined {
  const e = busEvent as {
    taskId?: unknown;
    tokensUsed?: unknown;
    tokensAvailable?: unknown;
    utilizationPct?: unknown;
    level?: unknown;
    iteration?: unknown;
    windowSource?: unknown;
  };
  if (String(e.taskId ?? "") !== taskId) return undefined;
  if (
    typeof e.tokensUsed !== "number" ||
    typeof e.tokensAvailable !== "number" ||
    typeof e.utilizationPct !== "number" ||
    !LEVELS.includes(e.level as Level)
  ) {
    return undefined;
  }
  return {
    _tag: "ContextPressure",
    tokensUsed: e.tokensUsed,
    tokensAvailable: e.tokensAvailable,
    utilizationPct: e.utilizationPct,
    level: e.level as Level,
    ...(typeof e.iteration === "number" ? { iteration: e.iteration } : {}),
    ...(isWindowSource(e.windowSource) ? { windowSource: e.windowSource } : {}),
  };
}
