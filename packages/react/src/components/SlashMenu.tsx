import * as React from "react";
import { menuFooterHint, menuOptionId, menuRowIcon, startsGroup, type IconRegistry, type SlashMenuItem } from "@reactive-agents/ui-core";
import { RaIcon } from "./icons.js";

/** Props of {@link SlashMenu}. Extra attributes pass to the list. */
export interface SlashMenuProps extends Omit<React.HTMLAttributes<HTMLUListElement>, "className" | "children" | "id"> {
  readonly items: readonly SlashMenuItem[];
  /** The highlighted row. */
  readonly selected: number;
  readonly onHover: (index: number) => void;
  readonly onDismiss: () => void;
  /** Set inside a command's panel: a Back row, naming the panel and its slash alias. */
  readonly header?: { readonly title: string; readonly alias: string; readonly onBack: () => void } | undefined;
  /** Base for the listbox and row ids (default `ra-slash-menu`). */
  readonly id?: string;
  /** Accessible name of the list. */
  readonly label?: string;
  /** Accessible name of the Back button. */
  readonly backLabel?: string;
  /** Accessible name of a row's badge icon. */
  readonly badgeLabel?: string;
  /** Hint text under the rows; `false` hides it. Default: the key hints for the menu kind. */
  readonly footer?: string | false;
  /** A press on an element matching this selector (or inside the list) is not "outside". */
  readonly keepSelector?: string;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
  /** Replaces the content of one row. */
  readonly row?: (item: SlashMenuItem, state: { readonly index: number; readonly selected: boolean }) => React.ReactNode;
  /** Shown instead of the list when there are no rows. */
  readonly empty?: React.ReactNode;
}

/**
 * The menu above a composer: slash commands, or the choices of one command. A listbox of rows
 * (`SlashMenuItem` from ui-core) with keyboard state owned by the host: it renders `selected`,
 * reports hover through `onHover`, runs the clicked row, and calls `onDismiss` on a pointer press
 * outside it. The composer's textarea keeps focus and drives the highlight with
 * `aria-activedescendant` (row ids are `menuOptionId(id, index)`), so rows are never focusable.
 * Multi rows show a check box and keep the menu open when clicked.
 *
 * Hooks: `data-ra-slash-menu`, `data-ra-menu-row`, `data-selected`, `data-active`, `data-disabled`.
 */
export function SlashMenu({
  items,
  selected,
  onHover,
  onDismiss,
  header,
  id = "ra-slash-menu",
  label = "Slash commands",
  backLabel = "Back to all commands",
  badgeLabel = "Badge",
  footer,
  keepSelector = "[data-ra-menu-keep]",
  icons,
  className = "",
  row,
  empty,
  ...rest
}: SlashMenuProps): React.ReactElement {
  const listRef = React.useRef<HTMLUListElement | null>(null);
  // More rows below the fold: a fade at the bottom edge says "scroll" (a thin scrollbar is easy to miss).
  const [moreBelow, setMoreBelow] = React.useState(false);
  const measure = React.useCallback(() => {
    const el = listRef.current;
    if (el) setMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
  }, []);
  React.useEffect(() => {
    queueMicrotask(measure);
  }, [items.length, measure]);
  // Keep the highlighted row in view as the keyboard moves it.
  React.useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-selected="true"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [selected, items]);

  const onDismissRef = React.useRef(onDismiss);
  onDismissRef.current = onDismiss;
  React.useEffect(() => {
    const onPointer = (e: PointerEvent): void => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (listRef.current?.contains(t) || t.closest(keepSelector)) return;
      onDismissRef.current();
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [keepSelector]);

  const multi = items.some((i) => i.multi);
  const hint = footer === undefined ? menuFooterHint({ multi, inPanel: header !== undefined }) : footer;

  return (
    <ul
      {...rest}
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={label}
      aria-multiselectable={multi ? true : undefined}
      className={`ra-menu ${className}`.trim()}
      data-ra-slash-menu=""
      onScroll={measure}
    >
      {header ? (
        <li className="ra-menu-head" role="presentation">
          {/* tabIndex -1 and no focus steal, like the rows: the composer keeps the keyboard (Esc does the same as Back). */}
          <button type="button" tabIndex={-1} className="ra-menu-back" aria-label={backLabel} onMouseDown={(e) => e.preventDefault()} onClick={header.onBack}>
            <RaIcon name="back" icons={icons} />
            Back
          </button>
          <span className="ra-menu-gtitle">{header.title}</span>
          <span className="ra-menu-galias">{header.alias}</span>
        </li>
      ) : null}
      {items.length === 0 && empty ? (
        <li className="ra-menu-empty" role="presentation">
          {empty}
        </li>
      ) : null}
      {items.map((item, i) => (
        <React.Fragment key={item.key}>
          {startsGroup(items, i) ? (
            <li className="ra-menu-grp" role="presentation">
              {item.group}
            </li>
          ) : null}
          <li id={menuOptionId(id, i)} role="option" aria-selected={item.multi ? item.active === true : i === selected} aria-disabled={item.disabled !== undefined ? true : undefined}>
            <button
              type="button"
              tabIndex={-1}
              className={`ra-menu-row${i === selected ? " sel" : ""}${item.active ? " active" : ""}${item.disabled !== undefined ? " off" : ""}`}
              data-ra-menu-row=""
              data-selected={i === selected ? "true" : undefined}
              data-active={item.active ? "true" : undefined}
              data-disabled={item.disabled !== undefined ? "true" : undefined}
              aria-disabled={item.disabled !== undefined}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => onHover(i)}
              onClick={() => void item.run()}
            >
              {row ? (
                row(item, { index: i, selected: i === selected })
              ) : (
                <>
                  <span className="ra-menu-ico">
                    <RaIcon name={menuRowIcon(item)} icons={icons} />
                  </span>
                  <span className="ra-menu-label">{item.label}</span>
                  {item.badge ? (
                    <span className="ra-menu-badge" role="img" aria-label={badgeLabel}>
                      <RaIcon name={item.badge} icons={icons} />
                    </span>
                  ) : null}
                  {item.hint ? <span className="ra-menu-hint">{item.hint}</span> : null}
                  {item.detail ? <span className="ra-menu-detail">{item.detail}</span> : null}
                </>
              )}
            </button>
          </li>
        </React.Fragment>
      ))}
      {hint !== false && items.length > 0 ? (
        <li className={`ra-menu-foot${moreBelow ? " fade" : ""}`} aria-hidden="true">
          {hint}
        </li>
      ) : null}
    </ul>
  );
}
