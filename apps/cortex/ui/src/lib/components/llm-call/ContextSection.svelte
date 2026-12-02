<script lang="ts">
  /** The call's context window: the donut, legend and table for this one call (estimated until the framework records section counts). */
  import { ContextAttribution } from "@reactive-agents/svelte/components";
  import { settings } from "$lib/stores/settings.js";
  import { attributeContext } from "$lib/context-attribution.js";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null; window?: number | undefined }
  const { call, window }: Props = $props();
  const attribution = $derived(attributeContext(call, window));
</script>

<ContextAttribution {attribution} tooltipEnabled={() => settings.get().tooltipsEnabled !== false} />
