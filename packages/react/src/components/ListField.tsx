import * as React from "react";
import { DEFAULT_LIST_FIELD_LABELS, issuesAt, type IconRegistry, type ListFieldLabels, type ListIssue } from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";

/** What an entry's `item` render prop receives. */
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

/** Props of {@link ListField}. */
export interface ListFieldProps<T> {
  /** Id of the entry box (the label's target); also prefixes the suggestion list id. */
  readonly id: string;
  readonly items: readonly T[];
  /** The label of an entry. Default: the entry as a string. */
  readonly text?: (item: T) => string;
  /** A new entry was typed. Return `false` to reject it and keep the text in the box. */
  readonly onAdd: (text: string) => boolean | void;
  readonly onRemove: (index: number) => void;
  readonly issues?: readonly ListIssue[];
  /** Controlled entry text. Omit for an uncontrolled box (it clears after a successful add). */
  readonly draft?: string;
  /** The entry text changed (controlled mode). */
  readonly onDraftChange?: (draft: string) => void;
  readonly variant?: "chips" | "rows";
  /** Suggestions offered while typing. */
  readonly suggestions?: readonly string[];
  readonly labels?: Partial<ListFieldLabels>;
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
  /** Replaces the content of an entry (it then draws its own remove button). */
  readonly item?: (ctx: ListFieldItem<T>) => React.ReactNode;
  /** Controls between the entry box and Add. */
  readonly draftExtras?: React.ReactNode;
  /** Content under the add row. */
  readonly below?: React.ReactNode;
  /** Shown instead of the list when there are no entries. */
  readonly empty?: React.ReactNode;
}

/**
 * A list of removable entries (chips or rows) with an add box: tags, paths, allow-lists. The host
 * owns the list (`items`, `onAdd`, `onRemove`) and may report per-entry `issues` (ui-core
 * `issuesAt`), drawn under the entry. Enter or Add adds; `onAdd` returning `false` rejects the text
 * and keeps it in the box. Replace an entry with the `item` render prop. Hooks:
 * `data-ra-list-field`, `data-variant`, `data-ra-list-item`, `data-action` (`add`, `remove`).
 */
export function ListField<T>({
  id,
  items,
  text = (i: T) => String(i),
  onAdd,
  onRemove,
  issues = [],
  draft: draftProp,
  onDraftChange,
  variant = "chips",
  suggestions = [],
  labels: labelsProp,
  icons,
  className = "",
  item: itemRender,
  draftExtras,
  below,
  empty,
}: ListFieldProps<T>): React.ReactElement {
  const labels = { ...DEFAULT_LIST_FIELD_LABELS, ...labelsProp };
  const [inner, setInner] = React.useState("");
  const draft = draftProp ?? inner;
  const setDraft = (next: string): void => {
    if (draftProp === undefined) setInner(next);
    onDraftChange?.(next);
  };

  const add = (): void => {
    if (draft.trim() === "") return;
    if (onAdd(draft) === false) return;
    setDraft("");
  };

  return (
    <div className={`ra-list ${className}`.trim()} data-ra-list-field="" data-variant={variant}>
      {items.length > 0 ? (
        <ul className="ra-list-items" aria-label={labels.list}>
          {items.map((it, index) => {
            const label = text(it);
            const problems = issuesAt(issues, index);
            const remove = (): void => onRemove(index);
            return (
              <li key={`${index}:${label}`} className="ra-list-item" data-ra-list-item="">
                {itemRender ? itemRender({ item: it, index, text: label, remove, issues: problems }) : <span className="ra-list-text">{label}</span>}
                {!itemRender ? (
                  <button type="button" className="ra-list-x" aria-label={`${labels.remove} ${label}`} data-action="remove" onClick={remove}>
                    <RaIcon name="x" icons={icons} />
                  </button>
                ) : null}
                {problems.map((p) => (
                  <p key={p.message} className="ra-list-problem" role="alert">
                    {p.message}
                  </p>
                ))}
              </li>
            );
          })}
        </ul>
      ) : (
        (empty ?? null)
      )}
      <div className="ra-list-add">
        <input
          id={id}
          type="text"
          className="ra-field ra-list-entry"
          placeholder={labels.placeholder}
          aria-label={labels.entry}
          list={suggestions.length > 0 ? `${id}-suggest` : undefined}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        {draftExtras}
        <RaButton data-action="add" onClick={add}>
          {labels.add}
        </RaButton>
      </div>
      {below}
      {suggestions.length > 0 ? (
        <datalist id={`${id}-suggest`}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      ) : null}
    </div>
  );
}
