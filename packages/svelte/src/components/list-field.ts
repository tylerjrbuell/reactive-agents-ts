import type { Snippet } from "svelte";
import type { ListIssue } from "@reactive-agents/ui-core";
import type { ListFieldLabels } from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";

/** What an entry's `item` snippet receives. */
export interface ListFieldItem<T> {
  readonly item: T;
  readonly index: number;
  /** The entry's label (from the `text` prop). */
  readonly text: string;
  /** Remove this entry (calls `onRemove(index)`). */
  readonly remove: () => void;
  /** The issues the host reported for this entry (the list draws them under the entry itself). */
  readonly issues: readonly ListIssue[];
}

/** Props of `ListField`. */
export interface ListFieldProps<T> {
  /** Id of the entry box (the label's target); also prefixes the suggestion list id. */
  id: string;
  items: readonly T[];
  /** The label of an entry. Default: the entry as a string. */
  text?: (item: T) => string;
  /** A new entry was typed. Return `false` to reject it and keep the text in the box. */
  onAdd: (text: string) => boolean | void;
  onRemove: (index: number) => void;
  issues?: readonly ListIssue[];
  /** The text in the entry box; bind it to read or clear it from outside. */
  draft?: string;
  variant?: "chips" | "rows";
  /** Suggestions offered while typing. */
  suggestions?: readonly string[];
  labels?: Partial<ListFieldLabels>;
  icons?: IconRegistry | undefined;
  class?: string;
  /** Replaces the content of an entry (it then draws its own remove button). */
  item?: Snippet<[ListFieldItem<T>]>;
  /** Controls between the entry box and Add. */
  draftExtras?: Snippet;
  /** Content under the add row. */
  below?: Snippet;
  /** Shown instead of the list when there are no entries. */
  empty?: Snippet;
}
