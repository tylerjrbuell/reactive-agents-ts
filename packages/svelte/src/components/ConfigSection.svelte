<script lang="ts">
  /**
   * One section of a settings or config form. Collapsible by default (a header button with the
   * icon, the title and a short summary, then the body while `open`); `flat` makes it a plain
   * panel with a heading that is always open (for layouts where a nav picks what shows), and
   * `hideTitle` keeps that heading for screen readers only. The host owns the open state:
   * pass `open` and handle `onToggle`.
   *
   * Ids for deep links and scrolling: `{idPrefix}-section-{id}` (the section), `{idPrefix}-head-{id}`
   * (the header) and `{idPrefix}-panel-{id}` (the body); `idPrefix` defaults to `ra-config`.
   * Customise with `head` (the summary beside the title), `icon` (the header icon, by id), `icons`
   * and `class`. Hooks: `data-ra-config-section`, `data-open`, `data-flat`.
   */
  import type { Snippet } from "svelte";
  import RaIcon from "./RaIcon.svelte";
  import type { IconRegistry } from "./icons.js";

  interface Props {
    /** Section id: part of the element ids. */
    id: string;
    open: boolean;
    onToggle: () => void;
    title: string;
    /** Icon id (see `RaIcon`) shown before the title in the collapsible header. */
    icon?: string | undefined;
    /** A plain, always-open panel instead of a collapsible one. */
    flat?: boolean;
    /** With `flat`: keep the heading for screen readers only. */
    hideTitle?: boolean;
    idPrefix?: string;
    icons?: IconRegistry | undefined;
    class?: string;
    /** A short summary beside the title (current value, count, on/off). */
    head?: Snippet;
    /** The section body (rendered while open, always when `flat`). */
    children: Snippet;
  }
  const { id, open, onToggle, title, icon, flat = false, hideTitle = false, idPrefix = "ra-config", icons, class: className = "", head, children }: Props = $props();
</script>

{#if flat}
  <section id="{idPrefix}-section-{id}" class="set {className}" aria-labelledby="{idPrefix}-head-{id}" data-ra-config-section data-flat="true" data-open="true">
    {#if hideTitle}
      <h3 id="{idPrefix}-head-{id}" class="sr-only">{title}</h3>
    {:else}
      <div class="set-h">
        <h3 id="{idPrefix}-head-{id}">{title}</h3>
        {#if head}<span class="sum">{@render head()}</span>{/if}
      </div>
    {/if}
    <div id="{idPrefix}-panel-{id}" class="set-body">
      {@render children()}
    </div>
  </section>
{:else}
  <div id="{idPrefix}-section-{id}" class="shell {className}" data-ra-config-section data-flat="false" data-open={open}>
    <button
      type="button"
      id="{idPrefix}-head-{id}"
      class="trigger"
      aria-expanded={open}
      aria-controls={open ? `${idPrefix}-panel-${id}` : undefined}
      onclick={() => onToggle()}
    >
      {#if icon}<span class="icon"><RaIcon name={icon} {icons} /></span>{/if}
      <span class="title">{title}</span>
      {#if head}<span class="sum">{@render head()}</span>{/if}
      <span class="chev" class:open aria-hidden="true"><RaIcon name="down" {icons} /></span>
    </button>
    {#if open}
      <div id="{idPrefix}-panel-{id}" class="body" role="region" aria-labelledby="{idPrefix}-head-{id}">
        {@render children()}
      </div>
    {/if}
  </div>
{/if}

<style>
  .set {
    display: grid;
    gap: 16px;
    padding: 16px;
    border-radius: var(--ra-radius-panel, var(--ra-radius));
    border: 1px solid var(--ra-border);
    background: var(--ra-surface);
    font-family: var(--ra-font);
    scroll-margin-top: 12px;
  }
  .set-h { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .set-h h3 { margin: 0; font-size: var(--ra-text-sm); font-weight: 600; color: var(--ra-fg); }
  .set-body { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
  .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

  .shell {
    border-radius: var(--ra-radius-panel, var(--ra-radius));
    border: 1px solid var(--ra-border);
    background: var(--ra-surface);
    overflow: hidden;
    font-family: var(--ra-font);
    scroll-margin-top: 12px;
  }
  .trigger {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 8px;
    padding: 12px 16px;
    border: 0;
    background: transparent;
    color: var(--ra-fg);
    text-align: left;
    cursor: pointer;
    font: inherit;
    transition: background-color var(--ra-duration) ease-out;
  }
  .trigger:hover { background: var(--ra-surface-raised); }
  .trigger:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: -2px; }
  .icon { display: inline-flex; color: var(--ra-fg-muted); }
  .title { font-size: var(--ra-text-sm); font-weight: 600; }
  .chev { margin-left: auto; display: inline-flex; color: var(--ra-fg-subtle); transform: rotate(-90deg); transition: transform var(--ra-duration) ease-out; }
  .chev.open { transform: none; }
  .body {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 16px;
    border-top: 1px solid var(--ra-border);
  }
  .sum {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
    font-family: var(--ra-font-mono);
    font-size: var(--ra-text-2xs);
    color: var(--ra-fg-subtle);
  }
  @media (prefers-reduced-motion: reduce) { .chev, .trigger { transition: none; } }
</style>
