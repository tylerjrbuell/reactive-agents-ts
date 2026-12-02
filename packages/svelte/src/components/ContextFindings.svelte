<script lang="ts">
  /**
   * What is worth knowing about the run's context: pressure near the window, repeated tool
   * results, one result dominating, a clipped prompt. Inline callouts (no dismiss: they
   * describe the record, which does not change), each with an action that hands the finding
   * to the host (`onInspect`, usually "open the call"). The severity is a word, never colour
   * alone. A long run can carry dozens of repeats, so only the worst `limit` show and the
   * rest sit behind a disclosure. Draws the ui-core `ContextFinding[]` it is given.
   *
   * Hooks: `data-ra-context-findings`, `data-severity`, `data-rule`.
   */
  import type { ContextFinding } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import { DEFAULT_CONTEXT_LABELS, fillLabel, type ContextLabels } from "@reactive-agents/ui-core";

  interface Props {
    findings: readonly ContextFinding[];
    /** Called with the finding whose action was pressed. Omit to draw no action. */
    onInspect?: (finding: ContextFinding) => void;
    /** How many show before the disclosure. Default 5. */
    limit?: number;
    labels?: Partial<ContextLabels>;
    class?: string;
  }
  const { findings, onInspect, limit = 5, labels, class: className = "" }: Props = $props();

  const L = $derived({ ...DEFAULT_CONTEXT_LABELS, ...labels });
  let all = $state(false);
  const visible = $derived(all ? findings : findings.slice(0, limit));
  const word = (s: ContextFinding["severity"]): string => (s === "critical" ? L.critical : s === "warn" ? L.warning : L.note);
</script>

{#if findings.length > 0}
  <ul class="fs {className}" data-ra-context-findings aria-label={L.findingsLabel}>
    {#each visible as f (f.id)}
      <li class="f" data-severity={f.severity} data-rule={f.rule}>
        <span class="sev">{word(f.severity)}</span>
        <span class="msg">{f.message}</span>
        {#if onInspect}<RaButton size="sm" variant="ghost" onclick={() => onInspect(f)}>{L.inspect}</RaButton>{/if}
      </li>
    {/each}
  </ul>
  {#if findings.length > limit}
    <RaButton size="sm" variant="ghost" onclick={() => (all = !all)} aria-expanded={all}>
      {all ? L.showFewer : fillLabel(L.showAll, { n: findings.length })}
    </RaButton>
  {/if}
{/if}

<style>
  .fs { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
  .f { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: baseline; gap: 8px; padding: 8px 10px; border: 1px solid var(--ra-border); border-left-width: 3px; border-radius: var(--ra-radius); background: var(--ra-surface-raised); font-size: var(--ra-text-xs); }
  .f[data-severity="warn"] { border-left-color: var(--ra-warn); background: color-mix(in srgb, var(--ra-warn) 9%, var(--ra-surface-raised)); }
  .f[data-severity="critical"] { border-left-color: var(--ra-bad); background: color-mix(in srgb, var(--ra-bad) 9%, var(--ra-surface-raised)); }
  .sev { font-weight: 600; color: var(--ra-fg); white-space: nowrap; }
  .f[data-severity="warn"] .sev { color: var(--ra-warn); }
  .f[data-severity="critical"] .sev { color: var(--ra-bad); }
  .msg { color: var(--ra-fg); min-width: 0; overflow-wrap: anywhere; }
</style>
