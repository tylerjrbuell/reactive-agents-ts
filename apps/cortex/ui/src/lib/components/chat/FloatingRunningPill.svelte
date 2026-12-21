<script lang="ts">
  /**
   * Floating `N running ^` pill centered above the chat composer when 1+
   * autonomous runs or delegated legs are active. Clicking opens the active
   * run in the single unified right-side Inspector drawer with zero vertical
   * shelf stealing chat space.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { floatingRunningSummary } from "$lib/floating-running-pill.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
  } from "$lib/stores/inspector-host.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  const botCtx = $derived($botWorkspaceInspectorContext);
  const summary = $derived(
    floatingRunningSummary({
      autonomousRuns: botCtx?.autonomousRuns ?? [],
      delegationBatches: botCtx?.delegationBatches ?? [],
    }),
  );

  function openRunningInInspector() {
    const target = summary.target;
    if (!target) return;
    if (target.kind === "run") {
      inspectedDelegation.set(null);
      inspectedAutonomousRun.set(target.run);
    } else {
      inspectedAutonomousRun.set(null);
      inspectedDelegation.set({ batch: target.batch, selectedLegId: target.legId });
    }
    requestedBotRightTab.set("inspector");
    botInboxStore.setInspectorOpen(true);
  }
</script>

{#if summary.visible}
  <div class="floating-pill-wrap">
    <button
      type="button"
      class="running-pill"
      data-testid="floating-running-pill"
      aria-label="{summary.label}. Open active run in inspector"
      use:tooltip={"Open active autonomous run in Inspector"}
      onclick={openRunningInInspector}
    >
      <span class="live-dot" aria-hidden="true"></span>
      <span class="pill-text">{summary.label}</span>
      <Icon name="chevron-up" size="sm" />
    </button>
  </div>
{/if}

<style>
  .floating-pill-wrap {
    display: flex;
    justify-content: center;
    padding-bottom: 6px;
    pointer-events: none;
  }
  .running-pill {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 24px;
    padding: 0 10px 0 9px;
    border: 1px solid var(--cortex-line-strong);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.16);
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease;
  }
  .running-pill:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    border-color: var(--cortex-line-strong);
  }
  .running-pill:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  .live-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--cortex-warn);
    flex-shrink: 0;
  }
  .pill-text {
    white-space: nowrap;
  }
  @media (prefers-reduced-motion: reduce) {
    .running-pill {
      transition: none;
    }
  }
</style>
