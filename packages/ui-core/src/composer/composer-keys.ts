/**
 * Key rules of a chat composer, as a pure function from a key event and the composer's state to
 * what the host should do. Covers IME composition, menu navigation, completing or running a menu
 * row, closing the menu, clearing a queued message and submitting. The host reads the action, calls
 * `preventDefault` when `composerKeyHandled` says so, and runs its own effect.
 */

/** The parts of a keyboard event the rules read (a DOM `KeyboardEvent` fits). */
export interface ComposerKeyEvent {
  readonly key: string;
  readonly shiftKey?: boolean;
  /** An input method is composing (accents, CJK, dead keys). */
  readonly isComposing?: boolean;
  /** 229 is the legacy "process key" code some browsers send during composition. */
  readonly keyCode?: number;
}

/** What the composer looks like when the key is pressed. */
export interface ComposerKeyState {
  /** A menu (slash commands, picker rows, inline tokens) is open and owns Arrow, Tab, Enter and Escape. */
  readonly menuOpen: boolean;
  /** Enter should send even with the menu open, for example a `/name` already typed in full mid-message. */
  readonly enterSends?: boolean;
  /** A message is queued behind the running turn; Escape clears it when no menu is open. */
  readonly hasQueued: boolean;
}

/** One decision per key press. */
export type ComposerKeyAction =
  /** An input method owns this key. Do nothing, do not prevent the default. */
  | { readonly kind: "ignore" }
  /** Move the menu highlight by one row (wraps). */
  | { readonly kind: "menu-move"; readonly delta: 1 | -1 }
  /** Tab completes the highlighted row (multi rows toggle in place); Enter runs it. */
  | { readonly kind: "menu-pick"; readonly via: "tab" | "enter" }
  /** Escape with a menu open: go up one level or close, the host decides. */
  | { readonly kind: "menu-close" }
  /** Escape with a queued message and no menu. */
  | { readonly kind: "clear-queued" }
  /** Enter without Shift. */
  | { readonly kind: "submit" }
  /** Not the composer's key: leave it to the textarea (Shift+Enter inserts a newline). */
  | { readonly kind: "none" };

/** Decide what a key press means for the composer. */
export function composerKeyAction(e: ComposerKeyEvent, s: ComposerKeyState): ComposerKeyAction {
  // Enter or Tab while an IME is composing confirms the composition; it must not send or complete.
  if (e.isComposing === true || e.keyCode === 229) return { kind: "ignore" };
  const plainEnter = e.key === "Enter" && e.shiftKey !== true;
  if (s.menuOpen) {
    if (e.key === "ArrowDown") return { kind: "menu-move", delta: 1 };
    if (e.key === "ArrowUp") return { kind: "menu-move", delta: -1 };
    if (!(plainEnter && s.enterSends === true) && (e.key === "Tab" || plainEnter)) {
      return { kind: "menu-pick", via: e.key === "Tab" ? "tab" : "enter" };
    }
    if (e.key === "Escape") return { kind: "menu-close" };
  }
  if (e.key === "Escape" && s.hasQueued) return { kind: "clear-queued" };
  if (plainEnter) return { kind: "submit" };
  return { kind: "none" };
}

/** Whether the host should call `preventDefault` for this action (every action but `ignore` and `none`). */
export function composerKeyHandled(action: ComposerKeyAction): boolean {
  return action.kind !== "ignore" && action.kind !== "none";
}
