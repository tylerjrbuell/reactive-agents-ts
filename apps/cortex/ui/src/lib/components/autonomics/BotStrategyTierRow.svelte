<script lang="ts">
  /**
   * Collapsible Strategy & Model Tier Profile row for `BotSettingsPanel` -> Agent.
   * Persists `strategy` and `tierProfile` directly via `autonomicsStore.update`.
   */
  import type { AutonomicEntry, AutonomicTierProfile } from "$lib/autonomics.js";
  import {
    BOT_STRATEGY_OPTIONS,
    BOT_TIER_PROFILE_OPTIONS,
    TIER_PROFILE_SPECS,
    formatStrategyTierSummary,
  } from "$lib/bot-policy.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";

  interface Props {
    entry: AutonomicEntry;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { entry, onnotice }: Props = $props();

  let open = $state(false);
  let draftStrategy = $state("");
  let draftTier = $state("");
  let saving = $state(false);

  const summary = $derived(formatStrategyTierSummary(entry));
  const activeTierSpec = $derived(
    draftTier === "local" || draftTier === "mid" || draftTier === "large" || draftTier === "frontier"
      ? TIER_PROFILE_SPECS[draftTier]
      : null,
  );

  function toggle(): void {
    const next = !open;
    open = next;
    if (next) {
      draftStrategy = entry.strategy ?? "";
      draftTier = entry.tierProfile ?? "";
    }
  }

  async function save(): Promise<void> {
    saving = true;
    const tierPayload: AutonomicTierProfile | null =
      draftTier === "local" || draftTier === "mid" || draftTier === "large" || draftTier === "frontier"
        ? draftTier
        : null;
    const res = await autonomicsStore.update(entry.id, {
      strategy: draftStrategy.trim() || null,
      tierProfile: tierPayload,
    });
    saving = false;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    open = false;
    onnotice?.({
      tone: "ok",
      text: `Updated strategy & tier profile to ${formatStrategyTierSummary(res.data.autonomic)}.`,
    });
  }
</script>

<div class="st-item" data-testid="bs-item-strategy-tier">
  <button
    type="button"
    class="st-row-btn"
    aria-expanded={open}
    onclick={toggle}
    data-testid="bs-row-strategy-tier"
  >
    <span class="st-ico"><Icon name="strategy" size="sm" /></span>
    <span class="st-label-col">
      <span class="st-row-title">Strategy &amp; tier profile</span>
      <span class="st-row-sub">Reasoning loop strategy and context-economy model tier</span>
    </span>
    <span class="st-summary-mono" use:tooltip={summary}>{summary}</span>
    <span class="st-chev" class:open><Icon name="chevron" size="sm" /></span>
  </button>

  {#if open}
    <div class="st-drawer" data-testid="bs-drawer-strategy-tier">
      <div class="st-two-col">
        <Field id="bs-strategy-{entry.id}" label="Reasoning strategy">
          <Select
            id="bs-strategy-{entry.id}"
            bind:value={draftStrategy}
            options={BOT_STRATEGY_OPTIONS}
            data-testid="bs-strategy-select"
          />
        </Field>
        <Field id="bs-tier-{entry.id}" label="Model tier profile">
          <Select
            id="bs-tier-{entry.id}"
            bind:value={draftTier}
            options={BOT_TIER_PROFILE_OPTIONS}
            data-testid="bs-tier-select"
          />
        </Field>
      </div>

      {#if activeTierSpec}
        <div class="st-spec" data-testid="bs-tier-spec">
          <Badge tone="accent" data>{activeTierSpec.label} tier</Badge>
          <Badge tone="neutral" data>disclosure: {activeTierSpec.disclosure}</Badge>
          <span class="st-spec-note">{activeTierSpec.note}</span>
        </div>
      {/if}

      <div class="st-actions">
        <Button size="sm" variant="ghost" onclick={() => { open = false; }}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="check"
          disabled={saving}
          onclick={() => void save()}
          data-testid="bs-save-strategy-tier"
        >
          {saving ? "Saving…" : "Save profile"}
        </Button>
      </div>
    </div>
  {/if}
</div>

<style>
  .st-item { border-bottom: 1px solid var(--cortex-line); }
  .st-row-btn {
    width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 16px;
    text-align: left; background: transparent; border: 0; color: inherit;
    font-family: var(--cortex-font-ui); box-sizing: border-box; cursor: pointer;
    transition: background var(--cortex-d-fast) ease;
  }
  .st-row-btn:hover { background: var(--cortex-surface-2); }
  .st-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .st-label-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
  .st-row-title { font-size: var(--cortex-t-sm); font-weight: 500; color: var(--cortex-text); }
  .st-row-sub { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .st-summary-mono {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2);
    max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1;
  }
  .st-chev {
    display: inline-flex; align-items: center; color: var(--cortex-text-3); flex: none;
    transition: transform var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .st-chev.open { transform: rotate(90deg); color: var(--cortex-text-2); }
  .st-drawer {
    display: flex; flex-direction: column; gap: 12px;
    padding: 14px 16px 16px 56px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .st-two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .st-spec {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    padding: 8px 10px; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-1);
  }
  .st-spec-note { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .st-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  @media (max-width: 680px) {
    .st-drawer { padding: 12px 14px 14px; }
    .st-two-col { grid-template-columns: 1fr; }
    .st-summary-mono { max-width: 140px; }
  }
</style>
