<script lang="ts">
  /** A send that failed before any turn could show it: sanitized cause, optional Retry and Dismiss. */
  import Icon from "$lib/components/kit/Icon.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import { runErrorLine } from "$lib/run-error.js";

  const {
    error,
    onRetry,
    onDismiss,
  }: { error: string; onRetry?: () => void; onDismiss?: () => void } = $props();

  const displayError = $derived(runErrorLine(error) ?? error.trim());
</script>

<div class="err" role="alert" data-testid="chat-error">
  <Icon name="alert" size="sm" />
  <span class="msg">{displayError}</span>
  <div class="acts">
    {#if onRetry}<Button size="sm" variant="ghost" icon="retry" onclick={onRetry}>Retry</Button>{/if}
    {#if onDismiss}<Button size="sm" variant="ghost" icon="x" aria-label="Dismiss error" data-testid="chat-error-dismiss" onclick={onDismiss}>Dismiss</Button>{/if}
  </div>
</div>

<style>
  .err {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    max-width: var(--cortex-chat-col);
    margin: 0 auto 8px;
    padding: 6px 6px 6px 12px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-sm);
  }
  .msg { flex: 1; min-width: 0; color: var(--cortex-text); overflow-wrap: anywhere; }
  .acts { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
</style>
