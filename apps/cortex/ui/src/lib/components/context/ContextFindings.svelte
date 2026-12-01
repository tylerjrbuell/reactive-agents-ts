<script lang="ts">
  /**
   * What is worth knowing about the run's context: pressure near the window, repeated tool
   * results, one result dominating, a clipped prompt. Inline callouts (no dismiss: they
   * describe the trace, which does not change) each linking to the call that shows them.
   * Dumb: it renders the `ContextFinding[]` it is given.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import type { ContextFinding } from "$lib/context-attribution.js";

  interface Props {
    findings: readonly ContextFinding[];
    onInspect: (finding: ContextFinding) => void;
  }
  const { findings, onInspect }: Props = $props();

  /** Findings arrive worst first; a long run can carry dozens of repeats, so the rest sit behind a disclosure. */
  const SHOWN = 5;
  let all = $state(false);
  const visible = $derived(all ? findings : findings.slice(0, SHOWN));
</script>

{#if findings.length > 0}
  <ul class="fs" data-testid="context-findings" aria-label="Context findings">
    {#each visible as f (f.id)}
      <li class="f" data-severity={f.severity} data-rule={f.rule}>
        <span class="sev">{f.severity === "critical" ? "Critical" : f.severity === "warn" ? "Warning" : "Note"}</span>
        <span class="msg">{f.message}</span>
        <Button size="sm" variant="ghost" onclick={() => onInspect(f)}>Inspect call</Button>
      </li>
    {/each}
  </ul>
  {#if findings.length > SHOWN}
    <Button size="sm" variant="ghost" onclick={() => (all = !all)} aria-expanded={all}>
      {all ? "Show fewer" : `Show all ${findings.length} findings`}
    </Button>
  {/if}
{/if}

<style>
  .fs { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
  .f { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: baseline; gap: 8px; padding: 8px 10px; border: 1px solid var(--cortex-line); border-left-width: 3px; border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); font-size: var(--cortex-t-xs); }
  .f[data-severity="warn"] { border-left-color: var(--cortex-warn); background: var(--cortex-warn-tint); }
  .f[data-severity="critical"] { border-left-color: var(--cortex-bad); background: var(--cortex-bad-tint); }
  .sev { font-weight: 600; color: var(--cortex-text); white-space: nowrap; }
  .f[data-severity="warn"] .sev { color: var(--cortex-warn); }
  .f[data-severity="critical"] .sev { color: var(--cortex-bad); }
  .msg { color: var(--cortex-text); min-width: 0; overflow-wrap: anywhere; }
</style>
