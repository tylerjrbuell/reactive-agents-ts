<script lang="ts">
  /** The call's context window: the donut, legend and table for this one call (estimated until the framework records section counts). */
  import ContextBreakdown from "$lib/components/context/ContextBreakdown.svelte";
  import { attributeContext } from "$lib/context-attribution.js";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null; window?: number | undefined }
  const { call, window }: Props = $props();
  const attribution = $derived(attributeContext(call, window));
</script>

<ContextBreakdown {attribution} />
