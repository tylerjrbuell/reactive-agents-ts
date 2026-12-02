<script lang="ts">
  /**
   * One collapsible section of the prompt editor. The header is a button (`aria-expanded`,
   * `aria-controls`) showing the title, a count badge and, while collapsed, a one-line summary of
   * what the section holds. The body mounts on first open and then stays mounted (hidden when
   * collapsed), so the fields keep their state and a reopen costs no reload. Dumb: the registry
   * (`lib/prompt-editor-sections.ts`) decides what the header says.
   */
  import type { Snippet } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    /** Section id: names the panel (`ped-sec-<id>`) and the badge test id. */
    id: string;
    title: string;
    summary: string;
    badge: number;
    open: boolean;
    ontoggle: () => void;
    children: Snippet;
  }
  const { id, title, summary, badge, open, ontoggle, children }: Props = $props();

  let mounted = $state(false);
  $effect(() => {
    if (open) mounted = true;
  });
</script>

<section class="sec" class:open>
  <h3 class="h">
    <button type="button" class="toggle" aria-expanded={open} aria-controls="ped-sec-{id}" id="ped-sec-{id}-h" onclick={ontoggle}>
      <span class="chev" aria-hidden="true"><Icon name="chevron" size="sm" /></span>
      <span class="title">{title}</span>
      {#if badge > 0}<span data-testid="section-badge-{id}"><Badge data tone="io">{badge}</Badge></span>{/if}
      {#if !open}<span class="summary">{summary}</span>{/if}
    </button>
  </h3>
  <div id="ped-sec-{id}" class="panel" role="region" aria-labelledby="ped-sec-{id}-h" hidden={!open}>
    {#if mounted}{@render children()}{/if}
  </div>
</section>

<style>
  .sec { min-width: 0; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel); background: var(--cortex-surface-1); }
  .h { margin: 0; font-size: inherit; }
  .toggle {
    all: unset;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 40px;
    padding: 0 12px;
    cursor: pointer;
    color: var(--cortex-text);
    border-radius: var(--cortex-r-panel);
  }
  .toggle:hover { background: var(--cortex-surface-2); }
  .toggle:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: -2px; }
  .chev { display: inline-flex; flex: none; color: var(--cortex-text-3); transition: transform 120ms ease; }
  .open .chev { transform: rotate(90deg); }
  @media (prefers-reduced-motion: reduce) { .chev { transition: none; } }
  .title { font-size: var(--cortex-t-sm); font-weight: 600; flex: none; }
  .summary { flex: 1; min-width: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
  .panel { padding: 4px 12px 12px; border-top: 1px solid var(--cortex-line); }
  .panel[hidden] { display: none; }
</style>
