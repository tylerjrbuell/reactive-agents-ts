<script lang="ts">
  import { formatTurnDuration } from "@reactive-agents/ui-core";
  import { secondClock } from "$lib/stores/clock.js";
  import { turnTiming } from "$lib/chat-turn-meta.js";

  /** Live "Running 12s" counter; mounted only while a turn streams, so idle turns never tick. */
  const { since, bare = false }: { since: number; bare?: boolean } = $props();
  // `bare`: the duration alone ("12s"), for a line that already says what is running.
  const label = $derived(
    bare
      ? formatTurnDuration(Math.max($secondClock, since) - since)
      : (turnTiming({ ts: since, streaming: true }, $secondClock).ran ?? ""),
  );
</script>

<span class="tabular-nums" aria-live="off">{label}</span>
