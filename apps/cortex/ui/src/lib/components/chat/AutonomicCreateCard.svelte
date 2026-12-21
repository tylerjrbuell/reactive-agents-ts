<script lang="ts">
  /**
   * Inline Cortex Chat card for creating a proposed Autonomic (`BotHome`).
   * Calls the shared `/api/autonomics` (+ optional `/api/triggers`) backend via
   * `createAutonomicFromProposal` and stays live-synced via `cortex.resource.changed`.
   */
  import { onMount } from "svelte";
  import { get } from "svelte/store";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { slugifyAutonomicId, type AutonomicEntry } from "$lib/autonomics.js";
  import { TOOL_POSTURE_OPTIONS } from "$lib/tool-posture.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import {
    approvalPostureLabel,
    autonomicProposalToPrefill,
    createAutonomicFromProposal,
    formatAutonomicProposalTrigger,
    type AutonomicCreateProposal,
    type AutonomicDraftPrefill,
  } from "$lib/chat-inline-cards.js";
  import type { CortexResourceChangedEvent } from "$lib/resource-sync.js";

  export type AutonomicCardState = "proposed" | "creating" | "created" | "error" | "dismissed";

  interface Props {
    proposal: AutonomicCreateProposal;
    fallbackProvider?: string;
    fallbackModel?: string;
    /** Optional initial state override (used by SSR unit tests). */
    initialStatus?: AutonomicCardState;
    /** Optional initial error text (used by SSR unit tests). */
    initialError?: string;
    /** Optional created id override when `initialStatus === "created"`. */
    createdIdOverride?: string;
    /** Opens `CreateAutonomicModal` prefilled with the proposed config. */
    onEdit?: (prefill: AutonomicDraftPrefill, onSaved: (entry: AutonomicEntry) => void) => void;
    onCreated?: (entry: AutonomicEntry) => void;
    onDismiss?: () => void;
  }

  const {
    proposal,
    fallbackProvider = "anthropic",
    fallbackModel = "",
    initialStatus,
    initialError = "",
    createdIdOverride,
    onEdit,
    onCreated,
    onDismiss,
  }: Props = $props();

  const resolvedId = $derived(proposal.id?.trim() || slugifyAutonomicId(proposal.name) || "autonomic");
  const resolvedProvider = $derived(proposal.provider?.trim() || fallbackProvider);
  const resolvedModel = $derived(proposal.model?.trim() || fallbackModel);
  const resolvedPosture = $derived(proposal.toolPosture ?? "read-only");
  const resolvedPostureLabel = $derived(
    TOOL_POSTURE_OPTIONS.find((o) => o.value === resolvedPosture)?.label ?? resolvedPosture,
  );
  const postureTone = $derived<"accent" | "io" | "neutral">(
    resolvedPosture === "auto" ? "accent" : resolvedPosture === "read-only" ? "io" : "neutral",
  );
  const goalText = $derived(proposal.description?.trim() || proposal.prompt?.trim() || "");
  const triggerSummary = $derived(formatAutonomicProposalTrigger(proposal));
  const approvalSummary = $derived(approvalPostureLabel(proposal));

  let statusOverride = $state<AutonomicCardState | null>(null);
  let errorOverride = $state<string | null>(null);
  let createdIdLocal = $state<string | null>(null);

  const status = $derived<AutonomicCardState>(
    statusOverride ?? initialStatus ?? (proposal.createdId ? "created" : "proposed"),
  );
  const errorMsg = $derived(errorOverride ?? initialError);
  const createdId = $derived(createdIdLocal ?? createdIdOverride ?? proposal.createdId ?? resolvedId);

  const openHref = $derived(`/autonomics?agentId=${encodeURIComponent(createdId || resolvedId)}`);

  function markCreated(entry: AutonomicEntry): void {
    createdIdLocal = entry.id;
    errorOverride = "";
    statusOverride = "created";
    onCreated?.(entry);
  }

  async function handleCreate(): Promise<void> {
    if (status === "creating" || status === "created") return;
    statusOverride = "creating";
    errorOverride = "";
    const res = await createAutonomicFromProposal(proposal, {
      fallbackProvider: resolvedProvider,
      fallbackModel: resolvedModel,
    });
    if (!res.ok) {
      errorOverride = res.error;
      statusOverride = "error";
      return;
    }
    markCreated(res.entry);
  }

  function handleEdit(): void {
    const prefill = autonomicProposalToPrefill(proposal, resolvedProvider, resolvedModel);
    onEdit?.(prefill, markCreated);
  }

  function handleDismiss(): void {
    statusOverride = "dismissed";
    errorOverride = "";
    onDismiss?.();
  }

  function handleUndoDismiss(): void {
    statusOverride = "proposed";
  }

  onMount(() => {
    const onResourceChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<CortexResourceChangedEvent>).detail;
      if (!detail || detail.resource !== "autonomics") return;
      if (status === "created" || status === "dismissed") return;
      const existing = get(autonomicsStore).items.find((item) => item.id === resolvedId);
      if (existing) {
        createdIdLocal = existing.id;
        statusOverride = "created";
      }
    };
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    return () => window.removeEventListener("cortex:resource-changed", onResourceChanged);
  });
</script>

{#if status === "dismissed"}
  <div class="ac-card ac-row" data-testid="autonomic-create-card" data-status="dismissed">
    <Icon name="daemon" size="sm" class="ac-muted-icon" />
    <span class="ac-row-text">
      <span class="ac-row-name">{proposal.name}</span>
      <span class="ac-row-state">Dismissed</span>
    </span>
    <Button size="sm" variant="ghost" onclick={handleUndoDismiss} data-testid="autonomic-card-undo">Undo</Button>
  </div>
{:else if status === "created"}
  <div class="ac-card ac-created" data-testid="autonomic-create-card" data-status="created">
    <div class="ac-created-left">
      <span class="ac-ok-icon"><Icon name="check-circle" size="sm" /></span>
      <span class="ac-created-name">{proposal.name}</span>
      <Badge tone="ok" data>{createdId || resolvedId}</Badge>
    </div>
    <a class="ac-open-link" href={openHref} data-testid="autonomic-card-open-link">
      Created — Open in Autonomics →
    </a>
  </div>
{:else}
  <section
    class="ac-card"
    class:is-error={status === "error"}
    aria-label="Autonomic proposal: {proposal.name}"
    aria-busy={status === "creating"}
    data-testid="autonomic-create-card"
    data-status={status}
  >
    <header class="ac-head">
      <span class="ac-kind">
        <Icon name="daemon" size="sm" />
        <span>Autonomic proposal</span>
      </span>
      <div class="ac-badges">
        <span data-testid="autonomic-card-posture"><Badge tone={postureTone}>{resolvedPostureLabel}</Badge></span>
      </div>
    </header>

    <div class="ac-title-block">
      <h4 class="ac-name" data-testid="autonomic-card-name">{proposal.name}</h4>
      {#if goalText}
        <p class="ac-goal" data-testid="autonomic-card-goal">{goalText}</p>
      {/if}
    </div>

    <dl class="ac-meta">
      <dt>Model</dt>
      <dd class="ac-mono" data-testid="autonomic-card-model">
        {resolvedProvider}{resolvedModel ? ` / ${resolvedModel}` : ""}
      </dd>
      <dt>Trigger</dt>
      <dd data-testid="autonomic-card-trigger">{triggerSummary}</dd>
      <dt>Approvals</dt>
      <dd data-testid="autonomic-card-approvals">{approvalSummary}</dd>
    </dl>

    {#if status === "error" && errorMsg}
      <p class="ac-err" role="alert" data-testid="autonomic-card-error">
        <Icon name="alert" size="sm" />
        <span>{errorMsg}</span>
      </p>
    {/if}

    <footer class="ac-actions">
      <Button
        size="sm"
        variant="primary"
        icon="plus"
        disabled={status === "creating"}
        onclick={() => void handleCreate()}
        data-testid="autonomic-card-create-btn"
      >
        {status === "creating" ? "Creating…" : status === "error" ? "Retry" : "Create"}
      </Button>
      <Button
        size="sm"
        variant="default"
        icon="edit"
        disabled={status === "creating"}
        onclick={handleEdit}
        data-testid="autonomic-card-edit-btn"
      >
        Edit
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={status === "creating"}
        onclick={handleDismiss}
        data-testid="autonomic-card-dismiss-btn"
      >
        Dismiss
      </Button>
      <span class="ac-hint" use:tooltip={"Creates a persistent autonomic via /api/autonomics"}>
        Nothing starts until you create it.
      </span>
    </footer>
  </section>
{/if}

<style>
  .ac-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    max-width: var(--cortex-measure);
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-left: 3px solid var(--cortex-accent);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    min-width: 0;
  }
  .ac-card.is-error {
    border-color: var(--cortex-bad);
    border-left-color: var(--cortex-bad);
  }
  .ac-card.ac-created {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    border-left-color: var(--cortex-ok);
  }
  .ac-card.ac-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px 6px 12px;
    border-left-color: var(--cortex-line-strong);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
  }
  .ac-row-text {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .ac-row-name {
    font-weight: 500;
    color: var(--cortex-text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ac-row-state {
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .ac-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ac-kind {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .ac-kind :global(.cx-icon) {
    color: var(--cortex-accent);
  }
  .ac-badges {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .ac-title-block {
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .ac-name {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    line-height: var(--cortex-lh-tight);
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .ac-goal {
    margin: 0;
    font-size: var(--cortex-t-sm);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
  }
  .ac-meta {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
    padding: 8px 10px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
  }
  .ac-meta dt {
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .ac-meta dd {
    margin: 0;
    color: var(--cortex-text);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .ac-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
  }
  .ac-err {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    padding: 6px 8px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .ac-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding-top: 2px;
  }
  .ac-hint {
    margin-left: auto;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .ac-created-left {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .ac-ok-icon {
    display: inline-flex;
    color: var(--cortex-ok);
  }
  .ac-created-name {
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .ac-open-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-ok);
    text-decoration: none;
    white-space: nowrap;
  }
  .ac-open-link:hover {
    text-decoration: underline;
  }
  .ac-open-link:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
    border-radius: var(--cortex-r-chip);
  }
</style>
