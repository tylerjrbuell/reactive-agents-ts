<script lang="ts">
  /**
   * One-time dialog for a webhook signing secret that was just generated. The secret lives in
   * `triggersStore.webhookSecretReveal` (memory only); closing the dialog drops it for good.
   * It is never stored, logged or put in a toast. A lost secret is replaced with "Rotate secret".
   */
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";

  const reveal = $derived($triggersStore.webhookSecretReveal);
  let copied = $state(false);

  async function copySecret(): Promise<void> {
    if (!reveal) return;
    try {
      await navigator.clipboard.writeText(reveal.secret);
      copied = true;
      setTimeout(() => { copied = false; }, 1600);
    } catch {
      /* clipboard may be unavailable; the secret is selectable in the box */
    }
  }

  function close(): void {
    copied = false;
    triggersStore.dismissWebhookSecret();
  }
</script>

<Overlay open={Boolean(reveal)} title="Webhook signing secret" kind="modal" width={520} onclose={close}>
  {#if reveal}
    <div class="ws-body" data-testid="webhook-secret-dialog">
      <p class="ws-lead">
        Copy this secret now. Cortex shows it only once; if you lose it, rotate the secret on
        <strong>{reveal.name}</strong>.
      </p>
      <div class="ws-secret">
        <code class="ws-value" data-testid="webhook-secret-value">{reveal.secret}</code>
        <Button size="sm" variant="ghost" icon={copied ? "check" : "copy"} onclick={() => void copySecret()} data-testid="webhook-secret-copy">
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <dl class="ws-facts">
        <dt>URL</dt><dd><code>POST {reveal.path}</code></dd>
        <dt>Header</dt><dd><code>{reveal.header}</code></dd>
        <dt>Signature</dt><dd><code>sha256=&lt;hex HMAC-{reveal.algorithm.toUpperCase()} of the raw body&gt;</code></dd>
      </dl>
      <p class="ws-dim">An unsigned or wrongly signed request is refused with 401.</p>
    </div>
  {/if}
  {#snippet actions()}
    <Button variant="primary" onclick={close} data-testid="webhook-secret-done">I have copied it</Button>
  {/snippet}
</Overlay>

<style>
  .ws-body { display: flex; flex-direction: column; gap: 12px; }
  .ws-lead { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); line-height: 1.5; }
  .ws-secret {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .ws-value { font-family: var(--cortex-font-data); font-size: 12px; color: var(--cortex-text); word-break: break-all; user-select: all; }
  .ws-facts { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0; font-size: 12px; }
  .ws-facts dt { color: var(--cortex-text-3); }
  .ws-facts dd { margin: 0; color: var(--cortex-text-2); }
  .ws-facts code { font-family: var(--cortex-font-data); font-size: 11px; }
  .ws-dim { margin: 0; font-size: 12px; color: var(--cortex-text-3); }
</style>
