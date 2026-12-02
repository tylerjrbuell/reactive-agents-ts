<script lang="ts">
  /**
   * The menu above a composer: slash commands, or the choices of one command. A listbox of rows
   * (`SlashMenuItem` from ui-core) with keyboard state owned by the host: it renders `selected`,
   * reports hover through `onHover`, runs the clicked row, and calls `onDismiss` on a pointer
   * press outside it. The composer's textarea keeps focus and drives the highlight with
   * `aria-activedescendant` (row ids are `menuOptionId(id, index)`), so rows are never focusable.
   * Multi rows show a check box and keep the menu open when clicked.
   *
   * Customize: `--ra-*` variables (`--ra-surface`, `--ra-shadow-pop`, `--ra-radius-panel`,
   * `--ra-z-menu`, `--ra-composer-width`); `class`; the `icons` registry (rows carry string icon
   * ids); `header` (a Back row naming the panel), `footer` (text, or `false` to hide the key
   * hints), the `row` snippet (replaces a row's content) and the `empty` snippet (shown when there
   * are no rows). Extra attributes pass to the list. Hooks: `data-ra-slash-menu`,
   * `data-ra-menu-row`, `data-selected`, `data-active`, `data-disabled`.
   */
  import type { Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import { menuFooterHint, menuOptionId, menuRowIcon, startsGroup, type SlashMenuItem } from "@reactive-agents/ui-core";
  import RaIcon from "./RaIcon.svelte";
  import type { IconRegistry } from "./icons.js";

  interface Props extends Omit<HTMLAttributes<HTMLUListElement>, "class" | "children"> {
    items: readonly SlashMenuItem[];
    /** The highlighted row. */
    selected: number;
    onHover: (index: number) => void;
    onDismiss: () => void;
    /** Set inside a command's panel: a Back row, naming the panel and its slash alias. */
    header?: { readonly title: string; readonly alias: string; readonly onBack: () => void } | undefined;
    /** Base for the listbox and row ids (default `ra-slash-menu`). */
    id?: string;
    /** Accessible name of the list. */
    label?: string;
    /** Accessible name of the Back button. */
    backLabel?: string;
    /** Accessible name of a row's badge icon. */
    badgeLabel?: string;
    /** Hint text under the rows; `false` hides it. Default: the key hints for the menu kind. */
    footer?: string | false;
    /** A press on an element matching this selector (or inside the list) is not "outside". */
    keepSelector?: string;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
    /** Replaces the content of one row. */
    row?: Snippet<[SlashMenuItem, { index: number; selected: boolean }]>;
    /** Shown instead of the list when there are no rows. */
    empty?: Snippet;
  }
  const {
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
    class: className = "",
    row,
    empty,
    ...rest
  }: Props = $props();

  let listEl = $state<HTMLUListElement | undefined>();
  /** More rows below the fold: a fade at the bottom edge says "scroll" (a thin scrollbar is easy to miss). */
  let moreBelow = $state(false);
  const measure = () => {
    if (listEl) moreBelow = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight > 2;
  };
  $effect(() => {
    void items.length;
    queueMicrotask(measure);
  });
  // Keep the highlighted row in view as the keyboard moves it.
  $effect(() => {
    const el = listEl?.querySelector<HTMLElement>(`[data-selected="true"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  });
  const multi = $derived(items.some((i) => i.multi));
  const hint = $derived(footer === undefined ? menuFooterHint({ multi, inPanel: header !== undefined }) : footer);

  $effect(() => {
    const onPointer = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (listEl?.contains(t) || t.closest(keepSelector)) return;
      onDismiss();
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  });
</script>

<ul
  {...rest}
  bind:this={listEl}
  {id}
  role="listbox"
  aria-label={label}
  aria-multiselectable={multi ? true : undefined}
  class="ra-menu {className}"
  data-ra-slash-menu
  onscroll={measure}
>
  {#if header}
    <li class="head" role="presentation">
      <!-- tabindex -1 and no focus steal, like the rows: the composer keeps the keyboard (Esc does the same as Back). -->
      <button type="button" tabindex="-1" class="back" aria-label={backLabel} onmousedown={(e) => e.preventDefault()} onclick={header.onBack}><RaIcon name="back" {icons} />Back</button>
      <span class="gtitle">{header.title}</span>
      <span class="galias">{header.alias}</span>
    </li>
  {/if}
  {#if items.length === 0 && empty}
    <li class="empty" role="presentation">{@render empty()}</li>
  {/if}
  {#each items as item, i (item.key)}
    {#if startsGroup(items, i)}
      <li class="grp" role="presentation">{item.group}</li>
    {/if}
    <li id={menuOptionId(id, i)} role="option" aria-selected={item.multi ? item.active === true : i === selected} aria-disabled={item.disabled !== undefined ? true : undefined}>
      <button
        type="button"
        tabindex="-1"
        class="row"
        class:sel={i === selected}
        class:active={item.active}
        class:off={item.disabled !== undefined}
        data-ra-menu-row
        data-selected={i === selected ? "true" : undefined}
        data-active={item.active ? "true" : undefined}
        data-disabled={item.disabled !== undefined ? "true" : undefined}
        aria-disabled={item.disabled !== undefined}
        onmousedown={(e) => e.preventDefault()}
        onmouseenter={() => onHover(i)}
        onclick={() => void item.run()}
      >
        {#if row}
          {@render row(item, { index: i, selected: i === selected })}
        {:else}
          <span class="ico"><RaIcon name={menuRowIcon(item)} {icons} /></span>
          <span class="label">{item.label}</span>
          {#if item.badge}<span class="badge" role="img" aria-label={badgeLabel}><RaIcon name={item.badge} {icons} /></span>{/if}
          {#if item.hint}<span class="hint">{item.hint}</span>{/if}
          {#if item.detail}<span class="detail">{item.detail}</span>{/if}
        {/if}
      </button>
    </li>
  {/each}
  {#if hint !== false && items.length > 0}
    <li class="foot" class:fade={moreBelow} aria-hidden="true">{hint}</li>
  {/if}
</ul>

<style>
  .ra-menu {
    position: absolute;
    bottom: 100%;
    left: 0;
    right: 0;
    z-index: var(--ra-z-menu, 30);
    /* The composer's own column and edges, never wider than its container. */
    box-sizing: border-box;
    width: min(var(--ra-composer-width, 48rem), 100%);
    max-height: min(22rem, 55dvh);
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--ra-border-strong) transparent;
    margin: 0 auto 6px;
    border: 1px solid var(--ra-border-strong);
    padding: 4px;
    list-style: none;
    border-radius: var(--ra-radius-panel, 10px);
    background: var(--ra-surface);
    box-shadow: var(--ra-shadow-pop, none);
    font-family: var(--ra-font);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 6px 8px;
    border: 0;
    border-radius: var(--ra-radius);
    background: none;
    color: var(--ra-fg-muted);
    font: inherit;
    font-size: var(--ra-text-sm);
    text-align: left;
    cursor: pointer;
  }
  .head { display: flex; align-items: center; gap: 8px; padding: 0 0 4px; margin-bottom: 2px; border-bottom: 1px solid var(--ra-border); }
  .back { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px 4px 6px; border: 0; border-radius: var(--ra-radius); background: none; color: var(--ra-fg-muted); font: inherit; font-size: var(--ra-text-sm); cursor: pointer; }
  .back:hover { background: var(--ra-surface-raised); color: var(--ra-fg); }
  .gtitle { font-size: var(--ra-text-sm); font-weight: 600; color: var(--ra-fg); }
  .galias { font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
  .empty { padding: 8px; font-size: var(--ra-text-sm); color: var(--ra-fg-subtle); }
  .row.sel { background: var(--ra-surface-raised); color: var(--ra-fg); }
  .row.off, .row.off .label { cursor: not-allowed; color: var(--ra-fg-subtle); }
  .ico { display: inline-flex; color: var(--ra-fg-subtle); }
  .row.sel .ico, .row.active .ico, .badge { color: var(--ra-accent); }
  .badge { display: inline-flex; }
  .label { flex-shrink: 0; max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ra-fg); font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); }
  .hint { flex: 0 1 auto; min-width: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
  .detail { min-width: 0; flex: 1; padding-left: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
  .grp { padding: 6px 8px 2px; font-size: var(--ra-text-xs); font-weight: 600; color: var(--ra-fg-muted); }
  /* Sticks to the bottom edge; while rows are hidden below it fades the last visible one out. */
  .foot { position: sticky; bottom: -4px; padding: 6px 8px 4px; margin: 0 -4px -4px; background: var(--ra-surface); font-size: var(--ra-text-2xs, 11px); color: var(--ra-fg-subtle); }
  .foot.fade { box-shadow: 0 -10px 10px -4px var(--ra-surface); }
</style>
