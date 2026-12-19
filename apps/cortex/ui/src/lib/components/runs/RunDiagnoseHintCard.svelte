<script lang="ts">
  /**
   * Compact hairline `rax-diagnose` attribution hint card on `/runs`.
   * Shown only when visible runs include at least one failed or soft-fail
   * (`abstained` / `partial`) run. Uses only existing `RunRow` fields — zero
   * fabricated root causes.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { summarizeDiagnoseHint } from "$lib/run-diagnose-hint.js";
  import type { RunRow } from "$lib/runs-table.js";
  import { toast } from "$lib/stores/toast-store.js";

  interface Props {
    runs: readonly RunRow[];
  }

  const { runs }: Props = $props();
  const hint = $derived(summarizeDiagnoseHint(runs));

  async function copyCommand(cmd: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(cmd);
      toast.success("Copied diagnose command");
    } catch {
      toast.error("Could not copy command");
    }
  }
</script>

{#if hint}
  <section class="diag-card" aria-label="Run diagnosis hint" data-testid="run-diagnose-hint-card">
    <div class="diag-left">
      <Icon name="alert" size="sm" />
      <div class="diag-copy">
        <p class="diag-head">
          <span class="diag-title">{hint.headline}</span>
          <span class="diag-sep" aria-hidden="true">·</span>
          <span class="diag-sub">Latest: {hint.latestLabel}</span>
        </p>
        <p class="diag-hint">
          Run attribution in terminal or open the run trace to inspect what happened:
          <button
            type="button"
            class="diag-cmd"
            use:tooltip={"Copy rax-diagnose command"}
            onclick={() => void copyCommand(hint.command)}
          >
            <code>{hint.command}</code>
          </button>
        </p>
      </div>
    </div>
    <div class="diag-actions">
      <Button size="sm" href={hint.runHref}>Open run</Button>
      <Button size="sm" variant="ghost" href="/runs/failures">Failures</Button>
    </div>
  </section>
{/if}

<style>
  .diag-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 9px 14px;
    border-radius: var(--cortex-r-ctl, 6px);
    border: 1px solid var(--cortex-line);
    border-left: 2px solid var(--cortex-warn, var(--cortex-bad));
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
  }
  .diag-left {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    min-width: 0;
    flex: 1 1 320px;
    color: var(--cortex-text-2);
  }
  .diag-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .diag-head {
    margin: 0;
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
    font-size: var(--cortex-t-xs);
    line-height: 1.35;
  }
  .diag-title {
    font-weight: 600;
    color: var(--cortex-text);
  }
  .diag-sep {
    color: var(--cortex-text-3);
  }
  .diag-sub {
    color: var(--cortex-text-2);
  }
  .diag-hint {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    line-height: 1.4;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .diag-cmd {
    border: 1px solid var(--cortex-line);
    border-radius: 4px;
    background: var(--cortex-surface-0, var(--cortex-canvas));
    color: var(--cortex-text-2);
    padding: 1px 6px;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
    transition: border-color var(--cortex-d-fast, 120ms) ease, color var(--cortex-d-fast, 120ms) ease;
  }
  .diag-cmd:hover {
    border-color: var(--cortex-line-strong);
    color: var(--cortex-text);
  }
  .diag-cmd:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }
  .diag-cmd code {
    font-family: inherit;
    font-size: inherit;
  }
  .diag-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
</style>
