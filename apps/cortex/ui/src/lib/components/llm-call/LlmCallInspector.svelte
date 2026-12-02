<script lang="ts">
  /**
   * One LLM call of a run, in full: purpose, model, tokens and latency, then the
   * registry's sections (response, tools offered, harness signals, system prompt,
   * message thread, tools it ran), each compared with the last comparable call.
   * The shell is data-in: it takes the view model (`lib/llm-call-inspection.ts`)
   * and owns only selection, stepping (J/K or the arrow keys) and which sections
   * are open. The desk Run view and the chat trace drawer both mount it through
   * `LlmCallDrawer`.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import { diffCalls, previousComparable, type CallInspection } from "$lib/llm-call-inspection.js";
  import { allocationChip } from "$lib/tool-allocation.js";
  import { INSPECTOR_SECTIONS, applicableSections, sectionSummary } from "$lib/llm-call-sections.js";
  import { SECTION_COMPONENTS } from "./sections.js";

  interface Props {
    calls: readonly CallInspection[];
    /** The `CallInspection.id` to show. */
    selectedId: number | null;
    onselect: (id: number) => void;
    /** The model's context window in tokens, when known (the Context window section's denominator). */
    contextWindow?: number | undefined;
  }
  const { calls, selectedId, onselect, contextWindow }: Props = $props();

  const uid = $props.id();
  const index = $derived(calls.findIndex((c) => c.id === selectedId));
  const call = $derived(index >= 0 ? calls[index] : undefined);
  const prev = $derived(index >= 0 ? previousComparable(calls, index) : undefined);
  const diff = $derived(call ? diffCalls(prev, call) : null);
  const chip = $derived(call?.toolSurface?.allocation ? allocationChip(call.toolSurface.allocation) : undefined);
  const sections = $derived(call ? applicableSections(INSPECTOR_SECTIONS, call) : []);

  // The user's open/closed choice sticks while stepping between calls.
  let openById = $state<Record<string, boolean>>({});
  const isOpen = (id: string, dflt: boolean): boolean => openById[id] ?? dflt;

  function step(delta: number) {
    const next = calls[index + delta];
    if (next) onselect(next.id);
  }
  function onKeydown(e: KeyboardEvent) {
    if (!call || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.key === "j" || e.key === "ArrowRight") step(1);
    else if (e.key === "k" || e.key === "ArrowLeft") step(-1);
    else return;
    e.preventDefault();
  }

  const num = (n: number | undefined): string => (n === undefined ? "?" : n.toLocaleString());
  const cachePct = $derived(call?.usage.cacheReadTokensIn && call.usage.tokensIn ? Math.round((call.usage.cacheReadTokensIn / call.usage.tokensIn) * 100) : null);
  const comparedPosition = $derived(diff?.comparedTo != null ? (calls.find((c) => c.id === diff.comparedTo)?.position ?? null) : null);
</script>

<!-- Window-level: the overlay opens with focus on its Close button (outside this body), and J/K must step from there too. -->
<svelte:window onkeydown={onKeydown} />

{#if calls.length === 0}
  <p class="empty">This run recorded no LLM calls.</p>
{:else if !call}
  <p class="empty">That call is not in this trace.</p>
{:else}
  <div class="insp" data-testid="llm-call-inspector">
    <header class="head">
      <div class="nav">
        <IconButton icon="skip-back" label="Previous call (K or left arrow)" size="sm" disabled={index <= 0} onclick={() => step(-1)} />
        <span class="pos" aria-live="polite">Call {call.position} of {calls.length}</span>
        <IconButton icon="skip-forward" label="Next call (J or right arrow)" size="sm" disabled={index >= calls.length - 1} onclick={() => step(1)} />
        <span class="loop">Iteration {call.iteration}</span>
      </div>
      <div class="chips">
        <Badge tone={call.lane === "main" ? "accent" : "neutral"}>{call.purpose ?? "purpose not recorded"}</Badge>
        {#if call.lane === "aux"}<Badge>harness call</Badge>{/if}
        <Badge data>{call.model ?? "model not recorded"}</Badge>
        {#if call.provider}<Badge data>{call.provider}</Badge>{/if}
        <Badge data>in {num(call.usage.tokensIn)} / out {num(call.usage.tokensOut)}</Badge>
        {#if cachePct !== null}<Badge data>cached {num(call.usage.cacheReadTokensIn)} ({cachePct}%)</Badge>{/if}
        {#if chip}<span data-testid="allocation-chip"><Badge data tone={chip.over ? "warn" : "neutral"}>{chip.text}</Badge></span>{/if}
        {#if call.usage.durationMs !== undefined}<Badge data>{call.usage.durationMs.toLocaleString()} ms</Badge>{/if}
        {#if call.usage.costUsd !== undefined}<Badge data>${call.usage.costUsd.toFixed(4)}</Badge>{/if}
        {#if call.temperature !== undefined}<Badge data>temp {call.temperature}</Badge>{/if}
      </div>
      {#if diff && comparedPosition !== null}
        {#if diff.changed}
          <p class="chg changed" data-testid="call-changed">Changed since call {comparedPosition}{diff.modelChanged ? " (model switched)" : ""}</p>
        {:else}
          <p class="chg">Same prompt, tools and signals as call {comparedPosition}</p>
        {/if}
      {/if}
    </header>

    {#each sections as s (s.id)}
      {@const open = isOpen(s.id, s.defaultOpen)}
      {@const Body = SECTION_COMPONENTS[s.id]}
      <section class="sec">
        <button type="button" class="sh" aria-expanded={open} aria-controls="{uid}-{s.id}" onclick={() => (openById = { ...openById, [s.id]: !open })}>
          <span class="chev" class:open><Icon name="chevron" size="sm" /></span>
          <span class="st">{s.title}</span>
          <span class="sum">{sectionSummary(s, call, diff)}</span>
        </button>
        {#if open}
          <div class="sb" id="{uid}-{s.id}"><Body {call} {diff} window={contextWindow} /></div>
        {/if}
      </section>
    {/each}
  </div>
{/if}

<style>
  .empty { margin: 0; padding: 24px 0; text-align: center; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
  .insp { display: grid; gap: 4px; min-width: 0; }
  .head { display: grid; gap: 8px; padding-bottom: 12px; border-bottom: 1px solid var(--cortex-line); }
  .nav { display: flex; align-items: center; gap: 6px; }
  .pos { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); }
  .loop { margin-left: auto; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .chg { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .chg.changed { color: var(--cortex-accent); }
  .sec { border-bottom: 1px solid var(--cortex-line); }
  .sh { display: flex; align-items: baseline; gap: 8px; width: 100%; padding: 10px 0; border: 0; background: none; color: var(--cortex-text); font: inherit; text-align: left; cursor: pointer; }
  .sh:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  .chev { display: inline-flex; align-self: center; color: var(--cortex-text-3); transition: transform var(--cortex-d-fast) var(--cortex-ease-out); }
  .chev.open { transform: rotate(90deg); }
  .st { font-size: var(--cortex-t-sm); font-weight: 600; }
  .sum { min-width: 0; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .sb { padding: 0 0 14px 22px; min-width: 0; }
  @media (prefers-reduced-motion: reduce) { .chev { transition: none; } }
</style>
