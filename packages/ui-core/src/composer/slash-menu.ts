/**
 * Rows of a composer menu and the small rules around them. The menu lists commands, or the
 * choices of a command that has a picker; each row carries its own `run`, so the host decides what
 * a choice does. Pure data, no DOM.
 */

/** One row: a command, or a second-level choice. */
export interface SlashMenuItem<Icon extends string = string> {
  /** Stable key for the keyed list. */
  readonly key: string;
  /** Icon id, resolved by the host's icon registry. */
  readonly icon: Icon;
  readonly label: string;
  /** Short text after the label (an argument hint). */
  readonly hint?: string | undefined;
  /** Right-aligned detail (a current value, a price). */
  readonly detail?: string | undefined;
  /** The row is the current choice (check mark) or, for a `multi` row, is on. */
  readonly active?: boolean | undefined;
  /** Small icon after the label. */
  readonly badge?: Icon | undefined;
  /** Part of a multi-value picker: choosing it toggles in place and the menu stays open. */
  readonly multi?: boolean | undefined;
  /** Section title shown above the first row of a run of rows with this group. */
  readonly group?: string | undefined;
  /** Why the row cannot be chosen; the row shows it and its `run` should do nothing. */
  readonly disabled?: string | undefined;
  /** Choose the row (click, or Enter). */
  readonly run: () => void | Promise<void>;
  /** Tab: complete the input with this row instead of running it. */
  readonly complete?: (() => void) | undefined;
}

/** Whether running this row keeps the menu open: multi rows clicked or Tabbed; Enter always closes. */
export function keepsMenuOpen(item: Pick<SlashMenuItem, "multi">, via: "click" | "tab" | "enter"): boolean {
  return item.multi === true && via !== "enter";
}

/** The highlight after moving `delta` rows, wrapping at both ends; 0 for an empty list. */
export function moveMenuIndex(index: number, count: number, delta: 1 | -1): number {
  if (count <= 0) return 0;
  return (index + (delta === 1 ? 1 : count - 1)) % count;
}

/** The highlight kept inside the list when rows come and go. */
export function clampMenuIndex(index: number, count: number): number {
  return Math.min(Math.max(0, index), Math.max(0, count - 1));
}

/** Where a group title belongs: true for a row that starts a run of rows with the same `group`. */
export function startsGroup(items: readonly Pick<SlashMenuItem, "group">[], index: number): boolean {
  const g = items[index]?.group;
  return g !== undefined && g !== "" && g !== items[index - 1]?.group;
}

/** The icon id a row shows: a check box for multi rows, a check mark for the current choice, else its own. */
export function menuRowIcon(item: Pick<SlashMenuItem, "icon" | "multi" | "active">): string {
  if (item.multi === true) return item.active === true ? "check-square" : "square";
  return item.active === true ? "check-circle" : item.icon;
}

/** The DOM id of row `index` in the menu whose id is `menuId`: what the input's `aria-activedescendant` points at. */
export function menuOptionId(menuId: string, index: number): string {
  return `${menuId}-opt-${index}`;
}

/** The keyboard hint under the menu. */
export function menuFooterHint(state: { readonly multi: boolean; readonly inPanel: boolean }): string {
  if (state.multi) return "Click or Tab toggles. Enter toggles and closes. Esc or a click away when done.";
  if (state.inPanel) return "↑↓ to move, Enter to choose, Esc to go back";
  return "↑↓ to move, Tab to complete, Enter to run, Esc to close";
}
