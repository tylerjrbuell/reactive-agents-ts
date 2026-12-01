<script lang="ts">
  /**
   * The right-side drawer that hosts `LlmCallInspector` on both the desk Run view
   * and the chat trace drawer (mounted by `TracePanel`, which both use). It builds
   * the inspections only while open, from the timeline the stores already hold, so
   * a live run pays nothing for it until someone inspects a call. Esc, the scrim
   * and the close button dismiss it (the kit Overlay). Reparented to `body` because
   * the chat drawer's slide-in transform would otherwise trap `position: fixed`.
   */
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import { portal } from "$lib/actions/portal.js";
  import { buildCallInspections, tracedEventsOf, type CallInspection } from "$lib/llm-call-inspection.js";
  import type { TimelineGroup } from "$lib/stores/timeline-store.js";
  import LlmCallInspector from "./LlmCallInspector.svelte";

  interface Props {
    timeline: readonly TimelineGroup[];
    /** The call to show (`CallInspection.id`); `null` closes the drawer. */
    openId: number | null;
    /** The run is still loading its trace. */
    loading?: boolean;
    onselect: (id: number) => void;
    onclose: () => void;
    /** The model's context window in tokens, when known. */
    contextWindow?: number | undefined;
  }
  const { timeline, openId, loading = false, onselect, onclose, contextWindow }: Props = $props();

  const built = $derived.by((): { calls: readonly CallInspection[]; error: string } => {
    if (openId === null) return { calls: [], error: "" };
    try {
      return { calls: buildCallInspections(tracedEventsOf(timeline)), error: "" };
    } catch (e) {
      return { calls: [], error: e instanceof Error ? e.message : String(e) };
    }
  });
  const at = $derived(built.calls.find((c) => c.id === openId));
  const title = $derived(at ? `LLM call ${at.position} of ${built.calls.length}` : "LLM call");
</script>

{#if openId !== null}
  <div use:portal={typeof document !== "undefined" ? document.body : undefined}>
    <Overlay open kind="drawer" {title} width={640} {onclose}>
      {#if built.error}
        <p class="note" role="alert">Could not read this run's calls: {built.error}</p>
      {:else if loading && built.calls.length === 0}
        <p class="note">Loading the run…</p>
      {:else}
        <LlmCallInspector calls={built.calls} selectedId={openId} {onselect} {contextWindow} />
      {/if}
    </Overlay>
  </div>
{/if}

<style>
  .note { margin: 0; padding: 24px 0; text-align: center; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
</style>
