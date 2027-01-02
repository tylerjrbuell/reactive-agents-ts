<script lang="ts">
  /**
   * Reusable 5-posture Tool Posture picker (`Read-only` | `Ask` | `Edits` | `Auto` | `Judge`,
   * plus legacy `Explicit`) shared across Cortex Chat (`variant="compact"`), Settings, and
   * Autonomics (`variant="inline"`).
   *
   * - Uses `use:tooltip` (zero native `title=` attributes).
   * - Uses a segmented / radio control (zero native `<select>` elements).
   * - Uses `position: fixed` popover coordinates so `ChatQuickBar` never wraps or clips.
   * - Shows real live catalog counts from `GET /api/tools/catalog/summary`.
   */
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    TOOL_POSTURE_OPTIONS,
    computePosturePopoverPosition,
    fetchToolCatalogSummary,
    formatMcpSummaryLabel,
    toolPostureBadgeText,
    toolPostureMeta,
    type PosturePopoverPosition,
    type ToolCatalogSummary,
    type ToolPosture,
  } from "$lib/tool-posture.js";

  interface Props {
    value: ToolPosture;
    /** Number of explicitly checked tools (shown when `value === "explicit"`). */
    explicitCount?: number;
    /** Tools the session adds to the lean core (`addedToolCount`). */
    addedCount?: number;
    /** `"compact"` renders a quick-bar pill with popover; `"inline"` renders the segmented control directly. */
    variant?: "compact" | "inline";
    /** Optional preloaded catalog summary (skips fetch when passed). */
    summary?: ToolCatalogSummary | null;
    /** Called when user picks a posture. */
    onchange: (posture: ToolPosture) => void;
    /** Optional callback to open the explicit `/tools` picker from compact mode. */
    onPickExplicitTools?: () => void;
    /** Test identifier prefix. */
    testId?: string;
  }

  let {
    value,
    explicitCount = 0,
    addedCount = 0,
    variant = "inline",
    summary: externalSummary = undefined,
    onchange,
    onPickExplicitTools,
    testId = "tool-posture-picker",
  }: Props = $props();

  let loadedSummary = $state<ToolCatalogSummary | null>(null);
  let open = $state(false);
  let rootEl = $state<HTMLDivElement | null>(null);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let popoverPos = $state<PosturePopoverPosition | null>(null);

  const summary = $derived(externalSummary !== undefined ? externalSummary : loadedSummary);
  const meta = $derived(toolPostureMeta(value));
  const badge = $derived(toolPostureBadgeText(value, summary, explicitCount, addedCount));

  const iconFor = (p: ToolPosture) => {
    switch (p) {
      case "read-only":
        return "eye";
      case "require-approval":
        return "lock";
      case "edits-only":
        return "edit";
      case "auto":
        return "shield";
      case "answer-for-me":
        return "unlock";
      case "explicit":
        return "tool";
    }
  };

  function updatePopoverPosition(): void {
    if (!triggerEl || typeof window === "undefined") return;
    const rect = triggerEl.getBoundingClientRect();
    popoverPos = computePosturePopoverPosition(
      { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
  }

  function togglePopover(): void {
    const next = !open;
    if (next) updatePopoverPosition();
    open = next;
  }

  function selectPosture(next: ToolPosture): void {
    onchange(next);
    if (variant === "compact" && next !== "explicit") {
      open = false;
    }
  }

  function handleWindowPointerDown(e: PointerEvent): void {
    if (!open || !rootEl) return;
    if (!rootEl.contains(e.target as Node)) open = false;
  }

  function handleWindowKeyDown(e: KeyboardEvent): void {
    if (open && e.key === "Escape") open = false;
  }

  function handleWindowLayoutChange(): void {
    if (open) updatePopoverPosition();
  }

  onMount(() => {
    if (externalSummary === undefined) {
      void fetchToolCatalogSummary().then((res) => {
        if (res) loadedSummary = res;
      });
    }
  });
</script>

<svelte:window
  onpointerdown={handleWindowPointerDown}
  onkeydown={handleWindowKeyDown}
  onresize={handleWindowLayoutChange}
  onscroll={handleWindowLayoutChange}
/>

{#if variant === "compact"}
  <div class="posture-pop-wrap" bind:this={rootEl} data-testid={testId}>
    <button
      bind:this={triggerEl}
      type="button"
      class="posture-pill"
      class:open
      class:is-readonly={value === "read-only"}
      class:is-explicit={value === "explicit"}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label="Tool posture: {meta.label}"
      use:tooltip={meta.tooltip}
      onclick={togglePopover}
      data-testid="{testId}-trigger"
    >
      <Icon name={iconFor(value)} size="sm" />
      <span class="pill-label">{meta.shortLabel}</span>
      <span class="pill-badge">{badge}</span>
    </button>

    {#if open}
      <div
        class="posture-popover"
        role="dialog"
        aria-label="Tool posture"
        data-testid="{testId}-popover"
        style:left={popoverPos ? `${popoverPos.left}px` : undefined}
        style:bottom={popoverPos?.bottom !== undefined ? `${popoverPos.bottom}px` : undefined}
        style:top={popoverPos?.top !== undefined ? `${popoverPos.top}px` : undefined}
      >
        <div class="pop-head">
          <span class="pop-title">Tool posture</span>
          <span class="pop-badge" data-testid="{testId}-badge">{badge}</span>
        </div>

        <div class="pop-list" role="radiogroup" aria-label="Tool posture mode">
          {#each TOOL_POSTURE_OPTIONS as opt (opt.value)}
            <button
              type="button"
              role="radio"
              aria-checked={value === opt.value}
              class="pop-opt"
              class:active={value === opt.value}
              use:tooltip={opt.tooltip}
              onclick={() => selectPosture(opt.value)}
              data-testid="{testId}-opt-{opt.value}"
            >
              <span class="pop-opt-head">
                <Icon name={iconFor(opt.value)} size="sm" />
                <span class="pop-opt-label">{opt.label}</span>
                <span class="pop-opt-short">{opt.shortLabel}</span>
              </span>
              <span class="pop-opt-desc">{opt.description}</span>
            </button>
          {/each}
        </div>

        {#if value === "explicit" && onPickExplicitTools}
          <button
            type="button"
            class="explicit-btn"
            onclick={() => {
              open = false;
              onPickExplicitTools();
            }}
            data-testid="{testId}-choose-tools"
          >
            <Icon name="tool" size="sm" />
            <span>Choose explicit tools ({explicitCount})</span>
          </button>
        {:else if summary}
          <div class="pop-stats">
            <span>{summary.readOnlyTools} read-only</span>
            <span class="sep">·</span>
            <span>{summary.mutatingTools} gated</span>
            {#if summary.mcpServersAvailable > 0}
              <span class="sep">·</span>
              <span data-testid="{testId}-mcp-status">{formatMcpSummaryLabel(summary)}</span>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{:else}
  <div class="posture-inline" data-testid={testId}>
    <div class="inline-head">
      <div class="seg-group" role="radiogroup" aria-label="Tool posture mode">
        {#each TOOL_POSTURE_OPTIONS as opt (opt.value)}
          <button
            type="button"
            role="radio"
            aria-checked={value === opt.value}
            class="seg-btn"
            class:active={value === opt.value}
            use:tooltip={opt.tooltip}
            onclick={() => selectPosture(opt.value)}
            data-testid="{testId}-opt-{opt.value}"
          >
            <Icon name={iconFor(opt.value)} size="sm" />
            <span>{opt.shortLabel}</span>
          </button>
        {/each}
      </div>
      <span class="pop-badge" data-testid="{testId}-badge">{badge}</span>
    </div>
    <p class="posture-desc">{meta.description}</p>
  </div>
{/if}

<style>
  .posture-pop-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .posture-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    padding: 0 7px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: var(--cortex-text-2);
    font: inherit;
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
    white-space: nowrap;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .posture-pill:hover,
  .posture-pill.open {
    background: var(--cortex-surface-3);
    color: var(--cortex-text);
    border-color: var(--cortex-line-strong, var(--cortex-line));
  }
  .posture-pill:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  .posture-pill.is-readonly {
    border-color: var(--cortex-warn, var(--cortex-line));
  }
  .pill-label {
    font-weight: 500;
  }
  .pill-badge {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
    padding-left: 4px;
    border-left: 1px solid var(--cortex-line);
  }

  .posture-popover {
    position: fixed;
    z-index: 60;
    width: 320px;
    max-width: min(320px, calc(100vw - 24px));
    max-height: calc(100vh - 24px);
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel, 10px);
    background: var(--cortex-surface-1);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
  }
  .pop-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .pop-opt {
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 100%;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: 7px;
    background: transparent;
    color: var(--cortex-text-2);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .pop-opt:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .pop-opt.active {
    background: var(--cortex-surface-2);
    border-color: var(--cortex-line-strong, var(--cortex-line));
    color: var(--cortex-text);
  }
  .pop-opt:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }
  .pop-opt-head {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .pop-opt-label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text);
  }
  .pop-opt-short {
    margin-left: auto;
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .pop-opt-desc {
    font-size: 11px;
    line-height: 1.35;
    color: var(--cortex-text-3);
    padding-left: 20px;
  }
  .pop-head,
  .inline-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .pop-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .pop-badge {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-2);
    padding: 2px 6px;
    border-radius: var(--cortex-r-chip);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    white-space: nowrap;
  }

  .posture-inline {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .seg-group {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px;
    padding: 2px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    width: fit-content;
    max-width: 100%;
  }
  .seg-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 9px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--cortex-text-2);
    font: inherit;
    font-size: var(--cortex-t-xs);
    cursor: pointer;
    white-space: nowrap;
    transition: background 120ms ease, color 120ms ease;
  }
  .seg-btn:hover {
    color: var(--cortex-text);
  }
  .seg-btn.active {
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-weight: 500;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
  }
  .seg-btn:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }

  .posture-desc {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: 1.4;
    color: var(--cortex-text-3);
  }
  .pop-stats {
    display: flex;
    align-items: center;
    gap: 6px;
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .sep {
    opacity: 0.5;
  }
  .explicit-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl, 8px);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    font: inherit;
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
  .explicit-btn:hover {
    background: var(--cortex-surface-3);
  }
</style>
