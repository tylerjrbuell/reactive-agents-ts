<script lang="ts">
  /**
   * Inline Cortex Chat Offer Card for a schema-validated `CortexOp` proposed via
   * `--offer` or `cortex` tool `{ offer: true }`.
   * Renders Orca-style inline editable fields (including nested `config` groups)
   * and submits the edited payload to `POST /api/ops/offers/:offerId/accept`.
   */
  import { untrack } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import type { IconName } from "$lib/icons.js";
  import {
    applyDraftFieldChange,
    buildOfferEditorLayout,
    buildOfferSubmitInput,
    cloneOfferDraft,
    formatDraftControlValue,
    parseDraftControlValue,
    readDraftPath,
    type OfferFieldDescriptor,
  } from "$lib/op-offer-editor.js";
  import {
    offerAcceptLabel,
    type CortexOpOfferWire,
  } from "$lib/stores/op-offers.js";

  interface Props {
    offer: CortexOpOfferWire;
    busy?: boolean;
    onAccept?: (
      offerId: string,
      input: Record<string, unknown>,
    ) => void | Promise<void>;
    onDismiss?: (offerId: string) => void | Promise<void>;
  }

  const { offer, busy = false, onAccept, onDismiss }: Props = $props();

  let draftOfferId = untrack(() => offer.offerId);
  let draft = $state<Record<string, unknown>>(untrack(() => cloneOfferDraft(offer.input)));

  // Re-initialize draft only when a different offer is mounted, preserving user edits across retry errors.
  $effect(() => {
    const nextId = offer.offerId;
    if (nextId !== draftOfferId) {
      draftOfferId = nextId;
      draft = cloneOfferDraft(offer.input);
    }
  });

  const layout = $derived(buildOfferEditorLayout(draft, offer.opId));
  const acceptLabel = $derived(offerAcceptLabel(offer.opId));
  const acceptIcon = $derived<IconName>(
    acceptLabel === "Create" ? "plus" : acceptLabel === "Run" ? "play" : "check",
  );
  const busyLabel = $derived(
    acceptLabel === "Create" ? "Creating…" : acceptLabel === "Run" ? "Running…" : "Applying…",
  );
  const acceptedLabel = $derived(
    acceptLabel === "Create" ? "Created" : acceptLabel === "Run" ? "Started" : "Applied",
  );
  const isEditable = $derived(offer.status === "pending" && !busy);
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
      ? acceptedLabel
      : offer.status === "dismissed"
        ? "Dismissed"
        : busy
          ? busyLabel
          : offer.error
            ? "Needs fix"
            : "Pending",
  );

  function controlId(field: OfferFieldDescriptor): string {
    return `oc-${offer.offerId}-${field.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  }

  function updateField(field: OfferFieldDescriptor, nextValue: unknown): void {
    draft = applyDraftFieldChange(draft, offer.opId, field.path, nextValue);
  }

  function handleSubmit(event?: Event): void {
    event?.preventDefault();
    if (busy || offer.status !== "pending") return;
    void onAccept?.(offer.offerId, buildOfferSubmitInput(draft));
  }
</script>

{#snippet renderField(field: OfferFieldDescriptor)}
  {@const inputId = controlId(field)}
  {@const rawVal = readDraftPath(draft, field.path)}
  <div
    class="oc-field"
    class:is-full={field.control === "textarea"}
    class:is-checkbox={field.control === "checkbox"}
    data-testid="op-offer-field-{field.id}"
  >
    {#if field.control === "checkbox"}
      <label class="oc-check-label" for={inputId}>
        <input
          id={inputId}
          type="checkbox"
          class="oc-checkbox"
          checked={Boolean(rawVal)}
          disabled={!isEditable}
          onchange={(e) => updateField(field, e.currentTarget.checked)}
          data-testid="op-offer-input-{field.id}"
        />
        <span>{field.label}</span>
      </label>
    {:else if field.control === "segmented" && field.options}
      {@const currentVal = formatDraftControlValue(rawVal)}
      <span id="{inputId}-label" class="oc-label">{field.label}</span>
      <div
        id={inputId}
        class="oc-segmented"
        role="radiogroup"
        aria-labelledby="{inputId}-label"
        data-testid="op-offer-input-{field.id}"
      >
        {#each field.options as opt (opt.value)}
          {@const selected = currentVal === opt.value}
          <button
            type="button"
            class="oc-pill"
            class:is-selected={selected}
            aria-pressed={selected}
            disabled={!isEditable}
            onclick={() => updateField(field, opt.value)}
            data-testid="op-offer-option-{field.id}-{opt.value}"
          >
            {opt.label}
          </button>
        {/each}
      </div>
    {:else}
      <label class="oc-label" for={inputId}>{field.label}</label>
      {#if field.control === "textarea"}
        <textarea
          id={inputId}
          class="oc-control oc-textarea"
          rows={field.rows ?? 3}
          placeholder={field.placeholder ?? ""}
          disabled={!isEditable}
          value={formatDraftControlValue(rawVal, field.isArray)}
          oninput={(e) => updateField(field, parseDraftControlValue(e.currentTarget.value, field))}
          data-testid="op-offer-input-{field.id}"
        ></textarea>
      {:else if field.control === "select" && field.options}
        <Select
          id={inputId}
          value={formatDraftControlValue(rawVal)}
          options={field.options}
          disabled={!isEditable}
          onchange={(next) => updateField(field, next)}
          class={field.mono ? "oc-mono" : ""}
          data-testid="op-offer-input-{field.id}"
        />
      {:else if field.control === "number"}
        <input
          id={inputId}
          type="number"
          class="oc-control oc-mono"
          placeholder={field.placeholder ?? ""}
          disabled={!isEditable}
          value={formatDraftControlValue(rawVal)}
          oninput={(e) => updateField(field, parseDraftControlValue(e.currentTarget.value, field))}
          data-testid="op-offer-input-{field.id}"
        />
      {:else}
        <input
          id={inputId}
          type="text"
          class="oc-control"
          class:oc-mono={field.mono}
          placeholder={field.placeholder ?? ""}
          disabled={!isEditable}
          value={formatDraftControlValue(rawVal, field.isArray)}
          oninput={(e) => updateField(field, parseDraftControlValue(e.currentTarget.value, field))}
          data-testid="op-offer-input-{field.id}"
        />
      {/if}
    {/if}
  </div>
{/snippet}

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
      <Icon name={acceptIcon} size="sm" />
      <span>Offer · <span class="oc-mono">{offer.opId}</span></span>
    </span>
    <span data-testid="op-offer-status">
      <Badge tone={statusTone}>{statusLabel}</Badge>
    </span>
  </header>

  <div class="oc-body">
    <h4 class="oc-title" data-testid="op-offer-title">{offer.title}</h4>
    {#if offer.summary}
      <p class="oc-summary" data-testid="op-offer-summary">{offer.summary}</p>
    {/if}
  </div>

  <form class="oc-form" onsubmit={handleSubmit}>
    {#if layout.topFields.length > 0}
      <div class="oc-fields" data-testid="op-offer-fields">
        {#each layout.topFields as field (field.id)}
          {@render renderField(field)}
        {/each}
      </div>
    {/if}

    {#each layout.groups as group (group.key)}
      {@const groupTitleId = `oc-${offer.offerId}-group-${group.key}`}
      <div
        class="oc-group"
        role="group"
        aria-labelledby={groupTitleId}
        data-testid="op-offer-group-{group.key}"
      >
        <div id={groupTitleId} class="oc-group-title">{group.label}</div>
        <div class="oc-group-grid">
          {#each group.fields as field (field.id)}
            {@render renderField(field)}
          {/each}
        </div>
      </div>
    {/each}

    {#if offer.error && offer.status === "pending"}
      <p class="oc-error" role="alert" data-testid="op-offer-error">
        <Icon name="alert" size="sm" />
        <span>{offer.error}</span>
      </p>
    {/if}

    {#if offer.status === "pending"}
      <footer class="oc-actions">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          icon={acceptIcon}
          disabled={busy}
          data-testid="op-offer-accept-btn"
        >
          {busy ? busyLabel : offer.error ? "Retry" : acceptLabel}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="default"
          disabled={busy}
          onclick={() => void onDismiss?.(offer.offerId)}
          data-testid="op-offer-dismiss-btn"
        >
          Dismiss
        </Button>
        <span class="oc-hint">Edit any field above before confirming.</span>
      </footer>
    {/if}
  </form>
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
    font-weight: 500;
    color: var(--cortex-text-2);
    min-width: 0;
  }

  .oc-mono {
    font-family: var(--cortex-font-data);
  }

  .oc-body {
    display: grid;
    gap: 3px;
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

  .oc-form {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    min-width: 0;
  }

  .oc-fields,
  .oc-group-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 8px 10px;
    min-width: 0;
  }

  .oc-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .oc-field.is-full {
    grid-column: 1 / -1;
  }

  .oc-field.is-checkbox {
    justify-content: flex-end;
    padding-bottom: 4px;
  }

  .oc-label {
    font-size: 11px;
    font-weight: 500;
    color: var(--cortex-text-2);
  }

  .oc-control {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 6px 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    line-height: 1.4;
    transition: border-color var(--cortex-d-fast) ease;
  }

  .oc-control.oc-mono {
    font-family: var(--cortex-font-data);
  }

  .oc-control:hover:not(:disabled) {
    border-color: var(--cortex-line-strong);
  }

  .oc-control:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -1px;
    border-color: var(--cortex-accent);
  }

  .oc-control:disabled {
    opacity: 0.65;
    cursor: not-allowed;
  }

  .oc-textarea {
    resize: vertical;
    min-height: 64px;
  }

  .oc-check-label {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    cursor: pointer;
    user-select: none;
  }

  .oc-checkbox {
    width: 14px;
    height: 14px;
    accent-color: var(--cortex-accent);
    cursor: pointer;
  }

  .oc-checkbox:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }

  .oc-segmented {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    padding: 3px;
    width: fit-content;
    max-width: 100%;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
  }

  .oc-pill {
    appearance: none;
    border: 1px solid transparent;
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    line-height: 1;
    padding: 6px 12px;
    cursor: pointer;
    transition:
      background-color var(--cortex-d-fast) var(--cortex-ease-out),
      color var(--cortex-d-fast) var(--cortex-ease-out),
      border-color var(--cortex-d-fast) var(--cortex-ease-out);
  }

  .oc-pill:hover:not(:disabled):not(.is-selected) {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }

  .oc-pill.is-selected {
    background: var(--cortex-accent-tint);
    border-color: var(--cortex-accent);
    color: var(--cortex-accent);
    font-weight: 600;
  }

  .oc-pill:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }

  .oc-pill:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .oc-group {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
    margin: 0;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    min-width: 0;
  }

  .oc-group-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--cortex-text-2);
    padding-bottom: 6px;
    border-bottom: 1px solid var(--cortex-line);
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
    font-size: 11px;
    color: var(--cortex-text-3);
    margin-left: auto;
  }

  @media (prefers-reduced-motion: reduce) {
    .oc-control,
    .oc-pill {
      transition: none;
    }
  }
</style>
