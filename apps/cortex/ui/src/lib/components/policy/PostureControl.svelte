<script lang="ts">
  /**
   * Clean segmented Tool Posture switcher with zero duplicate prose descriptions.
   * Renders the 6 canonical/legacy postures (`Read-only`, `Ask`, `Edits`, `Auto`,
   * `Judge`, `Explicit`), one truthful active/lazy count pill (`11 active · 146 lazy`),
   * and one single canonical summary line from `resolveEffectivePolicyView`.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { TOOL_POSTURE_OPTIONS, type ToolCatalogSummary, type ToolPosture } from "$lib/tool-posture.js";
  import {
    resolveEffectivePolicyView,
    type EffectivePolicyView,
    type PolicySurface,
  } from "$lib/effective-policy.js";

  interface Props {
    value: ToolPosture;
    surface?: PolicySurface;
    /** Optional pre-resolved view (avoids redundant resolution when host already computed it). */
    view?: EffectivePolicyView;
    /** Optional config & summary used when `view` is omitted. */
    config?: Readonly<Record<string, unknown>>;
    summary?: ToolCatalogSummary | null;
    onchange: (posture: ToolPosture) => void;
    /** Hide the single summary line when embedded directly beside an EffectivePolicyStrip. */
    hideSummary?: boolean;
    testId?: string;
  }

  const {
    value,
    surface = "chat",
    view: providedView,
    config = {},
    summary = null,
    onchange,
    hideSummary = false,
    testId = "posture-control",
  }: Props = $props();

  const effectiveView = $derived(
    providedView ??
      resolveEffectivePolicyView({
        surface,
        config: { ...config, toolPosture: value },
        catalogSummary: summary,
      }),
  );

  const iconFor = (p: ToolPosture) => {
    switch (p) {
      case "read-only":
        return "eye" as const;
      case "require-approval":
        return "lock" as const;
      case "edits-only":
        return "edit" as const;
      case "auto":
        return "shield" as const;
      case "answer-for-me":
        return "unlock" as const;
      case "explicit":
        return "tool" as const;
    }
  };
</script>

<div class="pc" data-testid={testId}>
  <div class="pc-row">
    <div class="pc-seg" role="radiogroup" aria-label="Tool posture">
      {#each TOOL_POSTURE_OPTIONS as opt (opt.value)}
        <button
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          class="pc-btn"
          class:active={value === opt.value}
          use:tooltip={opt.tooltip}
          onclick={() => onchange(opt.value)}
          data-testid="{testId}-opt-{opt.value}"
        >
          <Icon name={iconFor(opt.value)} size="sm" />
          <span>{opt.shortLabel}</span>
        </button>
      {/each}
    </div>
    <span class="pc-counts" data-testid="{testId}-counts">{effectiveView.tools.countsLabel}</span>
  </div>
  {#if !hideSummary}
    <p class="pc-desc" data-testid="{testId}-summary">{effectiveView.postureSummary}</p>
  {/if}
</div>

<style>
  .pc {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .pc-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .pc-seg {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    max-width: 100%;
  }
  .pc-btn {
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
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .pc-btn:hover {
    color: var(--cortex-text);
  }
  .pc-btn.active {
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-weight: 500;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
  }
  .pc-btn:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }
  .pc-counts {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--cortex-text-2);
    padding: 2px 7px;
    border-radius: var(--cortex-r-chip);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    white-space: nowrap;
  }
  .pc-desc {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: 1.4;
    color: var(--cortex-text-2);
  }
</style>
