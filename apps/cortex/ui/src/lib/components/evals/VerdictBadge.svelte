<script lang="ts">
  /** A verdict as a kit badge: the word and tone come from `lib/eval-cases.ts` (`verdictView`). */
  import Badge from "$lib/components/kit/Badge.svelte";
  import { verdictView, type CheckVerdict, type ResultVerdict } from "$lib/eval-cases.js";

  interface Props {
    verdict: ResultVerdict | CheckVerdict;
  }
  const { verdict }: Props = $props();
  const view = $derived(verdictView(verdict));
</script>

<Badge tone={view.tone}>{view.label}</Badge>
