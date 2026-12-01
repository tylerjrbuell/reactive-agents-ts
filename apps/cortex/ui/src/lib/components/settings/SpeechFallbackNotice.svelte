<script lang="ts">
  /**
   * Settings · Voice: shown for as long as the local speech server runs on the CPU image because its
   * GPU container would not start. Says why, shows the fix with the command copyable, and offers
   * Retry on GPU. Pure view: the parent owns the retry call and the clipboard. Rules: `lib/voice/local-speech.ts`.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import { fixCommand, type LocalSpeechFallback } from "$lib/voice/local-speech.js";

  interface Props {
    fallback: LocalSpeechFallback;
    /** Hide the button while a retry is not possible (work in progress). */
    canRetry: boolean;
    busy: boolean;
    onretry: () => void;
    oncopy: (command: string) => void;
  }
  let { fallback, canRetry, busy, onretry, oncopy }: Props = $props();
  const command = $derived(fixCommand(fallback.fix));
</script>

<div class="fb" role="status" data-testid="local-speech-fallback">
  <p class="fb-reason">{fallback.reason}</p>
  <p class="fb-fix">Fix: {fallback.fix}</p>
  <div class="fb-actions">
    {#if canRetry}<Button size="sm" disabled={busy} onclick={onretry}>Retry on GPU</Button>{/if}
    {#if command !== null}<Button size="sm" variant="ghost" onclick={() => oncopy(command)}>Copy command</Button>{/if}
  </div>
</div>

<style>
  .fb { display: grid; gap: 6px; padding: 8px 12px; border: 1px solid var(--cortex-warn); border-radius: 8px; }
  .fb p { margin: 0; font-size: var(--cortex-t-xs); line-height: var(--cortex-lh-ui); overflow-wrap: anywhere; }
  .fb-reason { color: var(--cortex-warn); font-weight: 500; }
  .fb-fix { color: var(--cortex-text-2); }
  .fb-actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
