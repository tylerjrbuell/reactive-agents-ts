<script lang="ts">
  /**
   * Signing controls of a webhook Reflex, inside the Reflex Studio stimulus panel.
   * A webhook is signed by default: Cortex generates a secret on save and shows it once
   * (`WebhookSecretDialog`). The only ways around that are the user's own secret name or the
   * explicit, warned "Allow unsigned requests" switch. Editing a Reflex with a generated secret
   * offers "Rotate secret".
   */
  import type { TriggerBuilderDraft } from "$lib/trigger-builder-draft.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import { DEFAULT_WEBHOOK_SIGNATURE_HEADER, hasGeneratedWebhookSecret } from "$lib/webhook-signing.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";

  interface Props {
    draft: TriggerBuilderDraft;
    /** Id of the Reflex being edited; empty for a new one. */
    editingTriggerId?: string;
  }

  let { draft, editingTriggerId = "" }: Props = $props();

  let rotating = $state(false);
  let rotateError = $state("");

  const saved = $derived($triggersStore.items.find((t) => t.id === editingTriggerId));
  const hasGenerated = $derived(Boolean(saved && hasGeneratedWebhookSecret(saved)));
  const usesGenerated = $derived(!draft.webhookAllowUnsigned && !draft.webhookSecretRef.trim());
  const header = $derived(draft.webhookSignatureHeader.trim() || DEFAULT_WEBHOOK_SIGNATURE_HEADER);

  async function rotate(): Promise<void> {
    rotateError = "";
    rotating = true;
    const res = await triggersStore.rotateWebhookSecret(editingTriggerId);
    rotating = false;
    if (!res.ok) rotateError = res.error;
  }
</script>

<div class="wh-sign" data-testid="webhook-signing">
  {#if usesGenerated}
    <p class="wh-note" data-testid="webhook-sign-note">
      <Icon name="lock" size="sm" />
      <span>
        {#if editingTriggerId}
          Requests must carry an HMAC of the body in <code>{header}</code>, signed with this Reflex's secret.
        {:else}
          Cortex generates a signing secret when you save and shows it once. Requests must carry an HMAC of the body in <code>{header}</code>.
        {/if}
      </span>
    </p>
    {#if editingTriggerId}
      <div class="wh-rotate">
        <Button size="sm" variant="ghost" icon="retry" onclick={() => void rotate()} disabled={rotating} data-testid="webhook-rotate-secret">
          {rotating ? "Rotating…" : hasGenerated ? "Rotate secret" : "Generate secret"}
        </Button>
        <span class="wh-dim">{hasGenerated ? "The old secret stops working at once." : "This Reflex has no secret yet."}</span>
      </div>
      {#if rotateError}<p class="wh-err" role="alert">{rotateError}</p>{/if}
    {/if}
  {/if}

  <Switch
    id="tb-wh-unsigned"
    bind:checked={draft.webhookAllowUnsigned}
    label="Allow unsigned requests"
    hint="Off by default. Accepts a POST with no signature."
  />
  {#if draft.webhookAllowUnsigned}
    <p class="wh-warn" role="note" data-testid="webhook-unsigned-warning">
      <Icon name="alert" size="sm" />
      <span>
        Anyone who can reach this server can POST to this URL and start a run. Use this only on a
        loopback or private network, or behind your own authentication.
      </span>
    </p>
  {:else}
    <Field id="tb-wh-secret" label="Use your own secret (optional)">
      <Input id="tb-wh-secret" bind:value={draft.webhookSecretRef} mono placeholder="WEBHOOK_SECRET" />
    </Field>
  {/if}
</div>

<style>
  .wh-sign { display: flex; flex-direction: column; gap: 8px; }
  .wh-note, .wh-warn {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin: 0;
    padding: 7px 9px;
    border-radius: var(--cortex-r-ctl);
    font-size: 12px;
    line-height: 1.45;
    color: var(--cortex-text-2);
  }
  .wh-note { border: 1px solid var(--cortex-line); background: var(--cortex-surface-1); }
  .wh-warn {
    border: 1px solid color-mix(in oklab, var(--cortex-warn) 45%, transparent);
    background: color-mix(in oklab, var(--cortex-warn) 10%, transparent);
  }
  .wh-note code { font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text); }
  .wh-rotate { display: flex; align-items: center; gap: 8px; }
  .wh-dim { font-size: 12px; color: var(--cortex-text-3); }
  .wh-err { margin: 0; font-size: 12px; color: var(--cortex-bad); }
</style>
