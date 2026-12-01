<script lang="ts">
  /**
   * Harness-authored text the model saw on this call (recovery nudges, redirects,
   * guard messages): where it came from, whether it reached the window, and what
   * the model did next. This is the section that shows a recovery hint a model
   * never got, or got and ignored.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import type { CallDiff, CallInspection, InspectedSignal } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null }
  const { call, diff }: Props = $props();
  const isNew = (s: InspectedSignal): boolean => diff?.signalsNew.some((n) => n.id === s.id) ?? false;
  const effectTone = (e: string): "ok" | "warn" | "bad" | "neutral" => (e === "remediated" ? "ok" : e === "ignored" ? "warn" : e === "contradicted" ? "bad" : "neutral");
</script>

<ul class="list">
  {#each call.signals as s (s.id)}
    <li class="sig">
      <div class="top">
        <Badge tone="warn">{s.kind}</Badge>
        {#if isNew(s)}<Badge tone="accent">new on this call</Badge>{/if}
        {#if s.targetTool}<Badge tone="io" data>{s.targetTool}</Badge>{/if}
        {#if s.effect}<Badge tone={effectTone(s.effect)}>{s.effect}</Badge>{/if}
        <span class="meta">{s.rendered ? `rendered into ${s.renderedSection ?? "the prompt"}` : "render not recorded"}</span>
      </div>
      <p class="txt">{s.preview}{s.contentLen > s.preview.length ? "…" : ""}</p>
      <code class="origin">{s.origin || "origin not recorded"}</code>
    </li>
  {/each}
</ul>
{#if diff && diff.signalsCleared.length > 0}
  <p class="meta cleared">No longer present since the last call: {diff.signalsCleared.map((s) => s.kind).join(", ")}</p>
{/if}

<style>
  .list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
  .sig { display: grid; gap: 4px; padding: 8px 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); min-width: 0; }
  .top { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
  .txt { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text); white-space: pre-wrap; overflow-wrap: anywhere; }
  .origin { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); overflow-wrap: anywhere; }
  .meta { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .cleared { margin: 8px 0 0; }
</style>
