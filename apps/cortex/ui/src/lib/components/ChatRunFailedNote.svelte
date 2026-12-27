<script lang="ts">
  /**
   * The cause of a failed chat turn (e.g. the provider's "400 Your credit balance is too
   * low") in the red ending box, with Retry when the host offers it. Without a cause it
   * still says the run stopped before it could answer.
   */
  import { runErrorHint, runErrorLine } from "$lib/run-error.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Button from "$lib/components/kit/Button.svelte";

  interface Props {
    error: string | undefined;
    /** Retry the turn (the latest one only). */
    onRetry?: () => void;
    /** Compact context then retry (when context >= 70%). */
    onCompactRetry?: () => void;
  }
  const { error, onRetry, onCompactRetry }: Props = $props();
  const line = $derived(runErrorLine(error));
  const hint = $derived(runErrorHint(error));
</script>

<div class="ending" role="note">
  <p class="h"><Icon name="alert" size="sm" /><span>The run stopped before it could answer</span></p>
  {#if line}<p class="line" data-testid="chat-run-error"><span class="lbl">Run error:</span> {line}</p>{/if}
  {#if hint}
    <p class="line" data-testid="chat-run-error-hint" data-hint-kind={hint.kind}>
      {#if hint.kind !== "ollama-auth"}{hint.message}{#if hint.link}&nbsp;{/if}{/if}{#if hint.link}<a class="underline" href={hint.link.href}>{hint.link.label}</a>{/if}
    </p>
  {/if}
  {#if onRetry || onCompactRetry}
    <div class="acts">
      {#if onRetry}<Button size="sm" variant="ghost" icon="retry" onclick={onRetry}>Retry</Button>{/if}
      {#if onCompactRetry}<Button size="sm" variant="default" icon="compress" onclick={onCompactRetry} data-testid="compact-retry-btn">Compact &amp; Retry</Button>{/if}
    </div>
  {/if}
</div>

<style>
  .ending {
    display: grid;
    gap: 6px;
    max-width: var(--cortex-measure);
    padding: 12px 14px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-text);
  }
  .h { display: flex; align-items: center; gap: 6px; margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-bad); }
  .line { margin: 0; font-size: var(--cortex-t-sm); line-height: var(--cortex-lh-ui); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .lbl { color: var(--cortex-text); font-weight: 500; }
  .acts { display: flex; gap: 6px; margin-top: 2px; }
</style>
