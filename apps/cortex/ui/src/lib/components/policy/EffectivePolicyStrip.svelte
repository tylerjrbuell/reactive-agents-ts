<script lang="ts">
  /**
   * Persistent summary strip showing the true effective policy for any Cortex config surface:
   * Posture · Tools (`11 active · 146 lazy`, never `155 reachable`) · Shell (`Active (Classified)`) ·
   * Approvals / Judge state. Driven exclusively by `EffectivePolicyView`.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import type { EffectivePolicyView } from "$lib/effective-policy.js";

  interface Props {
    view: EffectivePolicyView;
    /** Tighter padding for modal headers and prompt bars. */
    compact?: boolean;
    testId?: string;
  }

  const { view, compact = false, testId = "effective-policy-strip" }: Props = $props();
</script>

<div class="eps" class:compact data-testid={testId} role="status" aria-label="Effective policy summary">
  <span class="eps-item" data-testid="{testId}-posture" use:tooltip={view.postureSummary}>
    <Icon name="shield" size="sm" />
    <span class="eps-k">Posture</span>
    <span class="eps-v">{view.postureLabel}</span>
  </span>

  <span class="eps-sep" aria-hidden="true">·</span>

  <span class="eps-item" data-testid="{testId}-tools" use:tooltip={view.disclosure.summaryLine}>
    <Icon name="tool" size="sm" />
    <span class="eps-v mono">{view.tools.countsLabel}</span>
  </span>

  <span class="eps-sep" aria-hidden="true">·</span>

  <span
    class="eps-item"
    data-tone={view.shell.tone}
    data-testid="{testId}-shell"
    use:tooltip={view.shell.summary}
  >
    <Icon name="shell" size="sm" />
    <span class="eps-k">Shell</span>
    <span class="eps-pill" data-tone={view.shell.tone}>{view.shell.label}</span>
  </span>

  <span class="eps-sep" aria-hidden="true">·</span>

  <span class="eps-item" data-testid="{testId}-approval" use:tooltip={view.approval.detail}>
    <Icon name={view.approval.judgeEnabled ? "goal" : "lock"} size="sm" />
    <span class="eps-v">{view.approval.label}</span>
    {#if view.approval.activeGrantCount > 0}
      <span class="eps-grants mono" data-testid="{testId}-grants">
        {view.approval.activeGrantCount} {view.approval.activeGrantCount === 1 ? "rule" : "rules"}
      </span>
    {/if}
  </span>
</div>

<style>
  .eps {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: 8px 12px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    min-width: 0;
  }
  .eps.compact {
    padding: 6px 10px;
    gap: 4px 7px;
  }
  .eps-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    white-space: nowrap;
  }
  .eps-k {
    color: var(--cortex-text-3);
  }
  .eps-v {
    color: var(--cortex-text);
    font-weight: 500;
  }
  .mono {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
  }
  .eps-sep {
    color: var(--cortex-line-strong);
  }
  .eps-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: var(--cortex-r-chip);
    font-size: 11px;
    font-weight: 500;
    background: var(--cortex-surface-1);
    border: 1px solid var(--cortex-line);
    color: var(--cortex-text);
  }
  .eps-pill[data-tone="ok"] {
    background: var(--cortex-ok-tint);
    border-color: color-mix(in srgb, var(--cortex-ok) 35%, var(--cortex-line));
    color: var(--cortex-ok);
  }
  .eps-pill[data-tone="io"] {
    background: var(--cortex-surface-1);
    border-color: color-mix(in srgb, var(--cortex-io) 35%, var(--cortex-line));
    color: var(--cortex-io);
  }
  .eps-pill[data-tone="warn"] {
    background: var(--cortex-warn-tint);
    border-color: color-mix(in srgb, var(--cortex-warn) 35%, var(--cortex-line));
    color: var(--cortex-warn);
  }
  .eps-grants {
    padding: 1px 6px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
  }
</style>
