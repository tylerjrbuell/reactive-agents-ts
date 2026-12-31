// apps/cortex/ui/src/lib/context-meter-view.ts
/**
 * What the chat context meter shows for one reading. Pure, so the honesty rules are pinned:
 * a reading on a guessed window (`windowEstimated`, the framework's fallback window for a
 * model with no known window) reads as an estimate ("~9%", "/ ~128k", "window not
 * confirmed") and never alarms; a confirmed reading reads as before.
 */
import { formatTokens, pressureTone, type PressureTone } from "@reactive-agents/ui-core";
import type { ChatContext } from "./stores/chat-store.js";

/** The meter's text, tone and popover rows for one context reading. */
export interface ContextMeterView {
  /** Meter fill, 0..100. */
  readonly fill: number;
  /**
   * Meter tone. Neutral on a guessed window: a share of a guess is not evidence the
   * window is filling, and a red bar would push /compact on no evidence.
   */
  readonly tone: PressureTone;
  /** Caption left of the bar: "context 9%", "context ~9%", "context" or "no reading yet". */
  readonly head: string;
  /** Caption right of the bar ("11.5k / 128k", "11.5k / ~128k"); absent without a reading. */
  readonly tokens?: string;
  /** Explains an unconfirmed window (tooltip); absent for a confirmed one. */
  readonly windowNote?: string;
  /** Popover rows for the context part, as [label, value]. */
  readonly rows: readonly (readonly [string, string])[];
  /** Show the "Run /compact" hint: only on a confirmed window that is filling. */
  readonly filling: boolean;
}

/** Tooltip for a reading on the framework's fallback window. */
export function unconfirmedWindowNote(windowTokens: number): string {
  return `The model's context window is not known, so ${formatTokens(windowTokens)} is the framework's fallback guess. The percentage is an estimate, not a measurement.`;
}

/** The meter view for a reading, or the empty state when there is none yet. */
export function contextMeterView(context: ChatContext | undefined): ContextMeterView {
  if (!context) return { fill: 0, tone: "neutral", head: "no reading yet", rows: [["Context", "No reading yet. It appears after the next reply."]], filling: false };
  const win = context.windowTokens;
  // The window, when it is only the framework's guess.
  const guess = context.windowEstimated === true ? win : undefined;
  const guessed = guess !== undefined;
  const pct = context.utilizationPct === undefined ? undefined : Math.min(100, Math.max(0, Math.round(context.utilizationPct)));
  const used = context.estimated ? "~" : "";
  const approx = guessed ? "~" : "";
  const tone: PressureTone = guessed || !context.level ? "neutral" : pressureTone(context.level);
  return {
    fill: pct ?? 0,
    tone,
    head: pct !== undefined ? `context ${approx}${pct}%` : "context",
    tokens: `${used}${formatTokens(context.tokensUsed)}${win !== undefined ? ` / ${approx}${formatTokens(win)}` : ""}`,
    ...(guess !== undefined ? { windowNote: unconfirmedWindowNote(guess) } : {}),
    rows: [
      ["Context used", `${used}${context.tokensUsed.toLocaleString()}${win !== undefined ? ` of ${approx}${win.toLocaleString()}` : ""} tokens`],
      ...(pct !== undefined
        ? [["Window", guess !== undefined ? `~${pct}% of ${formatTokens(guess)} (window not confirmed)` : `${pct}% full`] as const]
        : []),
    ],
    filling: !guessed && (context.level === "high" || context.level === "critical"),
  };
}

/** Popover visibility state for `ChatContextMeter` (hover/focus peek, click pin, dismiss suppression). */
export interface ContextMeterPopoverState {
  readonly hover: boolean;
  readonly pinned: boolean;
  /** Suppresses hover/focus re-open while the pointer stays inside the meter after an explicit dismiss. */
  readonly dismissed: boolean;
}

/** Interaction events that drive the `ChatContextMeter` popover state machine. */
export type ContextMeterPopoverEvent =
  | "mouseenter"
  | "mouseleave"
  | "focus"
  | "blur"
  | "focusout"
  | "trigger-click"
  | "action"
  | "escape"
  | "outside-click";

/**
 * Whether a `focusout` event on the context meter wrapper should dismiss the popover.
 * Returns `true` when focus moves to a DOM node outside both the trigger and popover
 * (e.g. keyboard Tab into the Inspector), while returning `false` when focus stays
 * inside `wrapEl` or `relatedTarget` is `null` (clicking non-focusable text inside the popover).
 */
export function shouldDismissOnFocusOut(
  wrapEl: { contains(node: Node | null): boolean } | null,
  relatedTarget: EventTarget | null,
): boolean {
  if (!wrapEl || relatedTarget === null) return false;
  if (typeof Node !== "undefined" && !(relatedTarget instanceof Node)) return false;
  return !wrapEl.contains(relatedTarget as Node);
}

/** Initial closed state for the context meter popover. */
export function initialContextMeterPopoverState(): ContextMeterPopoverState {
  return { hover: false, pinned: false, dismissed: false };
}

/** Whether the context meter popover should be rendered open. */
export function isContextMeterPopoverOpen(state: ContextMeterPopoverState): boolean {
  return !state.dismissed && (state.hover || state.pinned);
}

/** Pure reducer for `ChatContextMeter` popover open/close transitions. */
export function reduceContextMeterPopover(
  state: ContextMeterPopoverState,
  event: ContextMeterPopoverEvent,
): ContextMeterPopoverState {
  switch (event) {
    case "mouseenter":
      return { ...state, hover: true, dismissed: false };
    case "mouseleave":
      return { ...state, hover: false, dismissed: false };
    case "focus":
      return state.dismissed ? state : { ...state, hover: true };
    case "blur":
      return { ...state, hover: false };
    case "trigger-click": {
      if (state.dismissed) return { hover: state.hover, pinned: true, dismissed: false };
      const nextPinned = !state.pinned;
      return nextPinned
        ? { hover: state.hover, pinned: true, dismissed: false }
        : { hover: false, pinned: false, dismissed: true };
    }
    case "action":
    case "escape":
      return { hover: false, pinned: false, dismissed: true };
    case "focusout":
    case "outside-click":
      return { hover: false, pinned: false, dismissed: false };
  }
}
