<script lang="ts">
  /**
   * Inline Cortex Chat Offer Card for a schema-validated `CortexOp` proposed via
   * `--offer` or `cortex` tool `{ offer: true }`.
   * Renders the header badge (`OFFER · <opId>`), human-readable field preview,
   * and 1-click Create / Dismiss actions calling `/api/ops/offers/:offerId/accept|dismiss`.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    formatOfferFields,
    offerAcceptLabel,
    type CortexOpOfferWire,
  } from "$lib/stores/op-offers.js";

  interface Props {
    offer: CortexOpOfferWire;
    busy?: boolean;
    onAccept?: (offerId: string) => void | Promise<void>;
    onDismiss?: (offerId: string) => void | Promise<void>;
  }

  const { offer, busy = false, onAccept, onDismiss }: Props = $props();

  const fields = $derived(formatOfferFields(offer.input));
  const acceptLabel = $derived(offerAcceptLabel(offer.opId));
  const statusTone = $derived<"accent" | "ok" | "neutral" | "bad">(
    offer.status === "accepted"
      ? "ok"
      : offer.status === "dismissed"
        ? "neutral"
        : offer.error
          ? "bad"
          : "accent",
  );
  const statusLabel = $derived(
    offer.status === "accepted"
      ? "Created"
      : offer.status === "dismissed"
        ? "Dismissed"
        : busy
          ? "Creating…"
          : offer.error
            ? "Failed"
            : "Pending",
  );
</script>

<section
  class="oc-card"
  class:is-settled={offer.status !== "pending"}
  aria-label="Offer card: {offer.opId}"
  aria-busy={busy}
  data-testid="op-offer-card"
  data-offer-id={offer.offerId}
  data-op-id={offer.opId}
  data-status={offer.status}
>
  <header class="oc-head">
    <span class="oc-badge" data-testid="op-offer-badge">
      <Icon name="plus" size="sm" />
      <span class="oc-mono">OFFER · {offer.opId}</span>
    </span>
    <span data-testid="op-offer-status">
      <Badge tone={statusTone}>{statusLabel}</Badge>
    </span>
  </header>

  <div class="oc-body">
    <h4 class="oc-title" data-testid="op-offer-title">{offer.title}</h4>
    <p class="oc-summary" data-testid="op-offer-summary">{offer.summary}</p>
  </div>

  {#if fields.length > 0}
    <dl class="oc-fields" data-testid="op-offer-fields">
      {#each fields as field (field.key)}
        <dt>{field.label}</dt>
        <dd class:oc-mono={field.mono} data-testid="op-offer-field-{field.key}">{field.value}</dd>
      {/each}
    </dl>
  {/if}

  {#if offer.error && offer.status === "pending"}
    <p class="oc-error" role="alert" data-testid="op-offer-error">
      <Icon name="alert" size="sm" />
      <span>{offer.error}</span>
    </p>
  {/if}

  {#if offer.status === "pending"}
    <footer class="oc-actions">
      <Button
        size="sm"
        variant="primary"
        icon="plus"
        disabled={busy}
        onclick={() => void onAccept?.(offer.offerId)}
        data-testid="op-offer-accept-btn"
      >
        {busy ? "Creating…" : offer.error ? "Retry" : acceptLabel}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onclick={() => void onDismiss?.(offer.offerId)}
        data-testid="op-offer-dismiss-btn"
      >
        Dismiss
      </Button>
      <span class="oc-hint">No changes are made until you confirm.</span>
    </footer>
  {/if}
</section>

<style>
  .oc-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-left: 3px solid var(--cortex-accent);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    min-width: 0;
  }

  .oc-card.is-settled {
    border-color: var(--cortex-line);
    border-left-color: var(--cortex-line-strong);
    opacity: 0.85;
  }

  .oc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .oc-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text-2);
    min-width: 0;
  }

  .oc-mono {
    font-family: var(--cortex-font-data);
  }

  .oc-body {
    display: grid;
    gap: 4px;
    min-width: 0;
  }

  .oc-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }

  .oc-summary {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.45;
  }

  .oc-fields {
    margin: 0;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 4px 12px;
    padding: 8px 10px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
  }

  .oc-fields dt {
    color: var(--cortex-text-3);
    white-space: nowrap;
  }

  .oc-fields dd {
    margin: 0;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }

  .oc-error {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-bad);
  }

  .oc-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .oc-hint {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    margin-left: auto;
  }
</style>
