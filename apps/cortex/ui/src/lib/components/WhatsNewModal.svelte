<script lang="ts">
  /**
   * Version-bumped "What's New" modal (Bench design tokens).
   * Grouped badges (New / Improved / Fixed), scrollable body, single "Got it"
   * dismiss button + Escape close. Never stacks with Onboarding.
   */
  import { onMount, tick } from "svelte";
  import { releaseForVersion, releaseMatchesVersion, type WhatsNewEntry, type WhatsNewKind } from "$lib/whats-new.js";
  import { normalizeVersion } from "$lib/first-run.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    /** Current Cortex version from `/api/health` (e.g. `0.22.0`). */
    version: string | null;
    /** Called when dismissed via "Got it", Escape, or scrim click. */
    onDismiss: () => void;
  }

  let { version, onDismiss }: Props = $props();
  let panelEl = $state<HTMLDivElement>();

  const release = $derived(releaseForVersion(version));
  // The badge names the notes' own version; when they are a fallback, the running version is said separately.
  const displayVersion = $derived(release.version);
  const runningVersion = $derived(normalizeVersion(version));
  const isFallback = $derived(!releaseMatchesVersion(version) && runningVersion !== null);

  const GROUPS: readonly { readonly kind: WhatsNewKind; readonly label: string }[] = [
    { kind: "new", label: "New" },
    { kind: "improved", label: "Improved" },
    { kind: "fixed", label: "Fixed" },
  ];

  const grouped = $derived(
    GROUPS.map((g) => ({
      ...g,
      items: release.entries.filter((e): e is WhatsNewEntry => e.kind === g.kind),
    })).filter((g) => g.items.length > 0),
  );

  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    }
  }

  onMount(() => {
    void tick().then(() => panelEl?.focus());
  });
</script>

<svelte:window onkeydowncapture={onKeydown} />

<div
  class="wn-backdrop"
  data-testid="whats-new-modal"
  role="dialog"
  aria-modal="true"
  aria-labelledby="whats-new-title"
>
  <button
    type="button"
    class="wn-scrim"
    tabindex="-1"
    aria-label="Close what's new dialog"
    onclick={onDismiss}
  ></button>

  <div class="wn-panel" bind:this={panelEl} tabindex="-1">
    <header class="wn-head">
      <div class="wn-head-left">
        <span class="wn-version" data-testid="whats-new-version">v{displayVersion}</span>
        <h2 id="whats-new-title" class="wn-title">What's new in Cortex</h2>
      </div>
      <Button variant="ghost" size="sm" onclick={onDismiss} aria-label="Close what's new">
        <Icon name="x" size="sm" />
      </Button>
    </header>

    <div class="wn-body">
      {#if isFallback}
        <p class="wn-headline" data-testid="whats-new-fallback">
          No notes for v{runningVersion} yet; these are the latest notes, for v{release.version}.
        </p>
      {/if}
      <p class="wn-headline">{release.headline}</p>

      {#each grouped as group (group.kind)}
        <section class="wn-group" aria-label={group.label}>
          <div class="wn-group-head">
            <span class="wn-badge wn-badge-{group.kind}">{group.label}</span>
          </div>
          <ul class="wn-list">
            {#each group.items as item (item.title)}
              <li class="wn-item">
                <div class="wn-item-title">{item.title}</div>
                <p class="wn-item-detail">{item.detail}</p>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>

    <footer class="wn-foot">
      <Button variant="primary" onclick={onDismiss} data-testid="whats-new-dismiss">
        Got it
      </Button>
    </footer>
  </div>
</div>

<style>
  .wn-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--cortex-z-modal);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    box-sizing: border-box;
  }
  .wn-scrim {
    position: absolute;
    inset: 0;
    border: 0;
    padding: 0;
    background: rgb(var(--cortex-canvas-rgb) / 0.72);
    backdrop-filter: blur(4px);
    cursor: default;
  }
  .wn-panel {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    width: min(580px, calc(100vw - 32px));
    max-height: min(640px, calc(100vh - 32px));
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    box-shadow: var(--cortex-shadow-pop);
    border: 1px solid var(--cortex-line-strong);
    outline: none;
    overflow: hidden;
    box-sizing: border-box;
    animation: wn-in var(--cortex-d-fast) var(--cortex-ease-out);
  }
  @keyframes wn-in {
    from { opacity: 0; transform: translateY(6px) scale(0.99); }
    to { opacity: 1; transform: none; }
  }
  .wn-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px;
    border-bottom: 1px solid var(--cortex-line);
    flex-shrink: 0;
  }
  .wn-head-left {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .wn-version {
    display: inline-flex;
    align-self: flex-start;
    padding: 2px 8px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
  }
  .wn-title {
    margin: 0;
    font-family: var(--cortex-font-ui);
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: var(--cortex-text);
  }
  .wn-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .wn-headline {
    margin: 0;
    font-size: var(--cortex-t-sm);
    line-height: 1.55;
    color: var(--cortex-text-2);
  }
  .wn-group {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .wn-group-head {
    display: flex;
    align-items: center;
  }
  .wn-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: var(--cortex-r-chip);
    font-size: var(--cortex-t-xs);
    font-weight: 600;
  }
  .wn-badge-new {
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
  }
  .wn-badge-improved {
    background: var(--cortex-io-tint);
    color: var(--cortex-io);
  }
  .wn-badge-fixed {
    background: var(--cortex-ok-tint);
    color: var(--cortex-ok);
  }
  .wn-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .wn-item {
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
  }
  .wn-item-title {
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    color: var(--cortex-text);
  }
  .wn-item-detail {
    margin: 3px 0 0;
    font-size: var(--cortex-t-xs);
    line-height: 1.5;
    color: var(--cortex-text-2);
  }
  .wn-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    padding: 12px 20px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    flex-shrink: 0;
  }
  @media (max-width: 640px) {
    .wn-head, .wn-body, .wn-foot { padding-left: 16px; padding-right: 16px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .wn-panel { animation: none; }
  }
  :global(html[data-motion="reduce"]) .wn-panel { animation: none; }
</style>
