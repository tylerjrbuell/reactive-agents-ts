<script lang="ts">
  /**
   * "Loading model · 1m 39s": a call is out and no token is back yet (ui-core
   * `foldModelWait`). The caller picks the label (live-phase.ts); the tooltip keeps
   * the wait's full wording (loading or queued). `since` is the turn's start, so the
   * time survives rejoining a live run. Mounted only while the turn waits.
   */
  import { formatTurnDuration, modelWaitLabel } from "@reactive-agents/ui-core";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { secondClock } from "$lib/stores/clock.js";
  import Icon from "$lib/components/kit/Icon.svelte";

  const { since, label, provider, stepLine }: { since: number; label: string; provider?: string; stepLine?: string } = $props();
  const elapsed = $derived(formatTurnDuration(Math.max($secondClock, since) - since));
</script>

<p class="wait" data-testid="model-wait" use:tooltip={modelWaitLabel(provider)}>
  <Icon name="clock" size="sm" />{label}
  <span class="meta">{#if stepLine}{stepLine} · {/if}<span class="tabular-nums">{elapsed}</span></span>
  <span class="chat-dots" aria-hidden="true"><i></i><i></i><i></i></span>
</p>

<style>
  .wait { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .meta { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .chat-dots { display: inline-flex; align-items: center; gap: 2px; }
</style>
