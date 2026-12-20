<script lang="ts">
  /**
   * The Context tab's "where did the window go" block, on the run inspector and the chat
   * inspector: findings first (pressure, bloat), then the per-loop chart, then the donut
   * for the picked call (the latest main call until one is picked). It builds from the
   * timeline the stores already hold, so a live run updates it as calls land. Everything
   * is attribution from `lib/context-attribution.ts`: estimated until the framework
   * records exact section counts. "Inspect call" hands the call to the host's drawer.
   */
  import type { CallInspection } from "$lib/llm-call-inspection.js";
  import { inspectionsOf } from "$lib/call-inspections-memo.js";
  import { attributeContext, contextFindings, contextTimeline, type ContextFinding, type RecordedContextSource } from "$lib/context-attribution.js";
  import type { TimelineGroup } from "$lib/stores/timeline-store.js";
  import { contextChangeTimeline } from "$lib/recorded-call-data.js";
  import { ContextAttribution, ContextChart, ContextFindings } from "@reactive-agents/svelte/components";
  import { settings } from "$lib/stores/settings.js";
  import ContextChanges from "./ContextChanges.svelte";

  interface Props {
    timeline: readonly TimelineGroup[];
    /** The model's window in tokens, when known. */
    window?: number | undefined;
    /** Exact counts, once the framework records them (the adapter seam). */
    recorded?: RecordedContextSource | undefined;
    /** The run is still loading its trace. */
    loading?: boolean;
    /** The run is live: calls keep arriving. */
    live?: boolean;
    /** Open the LLM call inspector on a call. */
    onInspect: (call: { readonly id: number; readonly iteration: number }) => void;
  }
  const { timeline, window, recorded, loading = false, live = false, onInspect }: Props = $props();

  const built = $derived(inspectionsOf(timeline));
  const tl = $derived(contextTimeline(built.calls, window, recorded));
  const findings = $derived(contextFindings(built.calls, window, recorded));
  let pickedId = $state<number | null>(null);
  /** The picked main call, else the latest one. */
  const picked = $derived.by((): CallInspection | undefined => {
    const mainIds = new Set(tl.points.map((p) => p.callId));
    const id = pickedId !== null && mainIds.has(pickedId) ? pickedId : tl.points.at(-1)?.callId;
    return built.calls.find((c) => c.id === id);
  });
  const attribution = $derived(picked ? attributeContext(picked, window, recorded) : undefined);

  const changeGroups = $derived(contextChangeTimeline(built.calls));

  const inspectFinding = (f: ContextFinding) => onInspect({ id: f.callId, iteration: f.iteration });
</script>

<section class="cw" data-testid="context-window-panel" aria-label="Context window">
  <h3>Where the window went</h3>
  {#if built.error}
    <p class="note" role="alert">Could not read this run's calls: {built.error}</p>
  {:else if loading && built.calls.length === 0}
    <p class="note">Loading the run…</p>
  {:else if tl.points.length === 0 || !attribution || !picked}
    <p class="note" data-testid="context-window-empty">{live ? "No model call yet. This fills in as the run calls the model." : "This run recorded no model calls, so there is no context to break down."}</p>
  {:else}
    <ContextFindings {findings} onInspect={inspectFinding} />
    {#if tl.points.length > 1}
      <ContextChart timeline={tl} selectedId={picked.id} onselect={(id) => (pickedId = id)} />
    {/if}
    <p class="which">
      Call {picked.position}, iteration {picked.iteration}{picked.model ? `, ${picked.model}` : ""}
      <button type="button" class="lnk" onclick={() => onInspect({ id: picked.id, iteration: picked.iteration })}>Inspect call</button>
    </p>
    <ContextAttribution {attribution} tooltipEnabled={() => settings.get().tooltipsEnabled !== false} />
    <ContextChanges groups={changeGroups} {onInspect} />
  {/if}
</section>

<style>
  .cw { display: grid; gap: 10px; container-type: inline-size; min-width: 0; }
  h3 { margin: 0; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .note { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .which { margin: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
  .lnk { margin-left: auto; flex: none; padding: 0; border: 0; background: none; font: inherit; font-family: var(--cortex-font-ui); color: var(--cortex-accent); cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
  .lnk:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 3px; }
</style>
