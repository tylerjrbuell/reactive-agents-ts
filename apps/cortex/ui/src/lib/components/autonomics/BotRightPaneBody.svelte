<script lang="ts">
  /**
   * Body renderer for the Bot Workspace tabs inside the single unified 3rd
   * right pane (`Home` | `Settings` | `Triggers` | `Team`).
   *
   * Keeps every tab scannable, vertically scrollable, and strictly 0px
   * horizontal overflow inside the resizable right panel.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import BotInspectorOverview from "$lib/components/autonomics/BotInspectorOverview.svelte";
  import BotSettingsPanel from "$lib/components/autonomics/BotSettingsPanel.svelte";
  import TriggersPanel from "$lib/components/autonomics/TriggersPanel.svelte";
  import BotTeamTab from "$lib/components/autonomics/BotTeamTab.svelte";
  import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";
  import type { BotInspectorContext, BotRightPaneTab } from "$lib/stores/inspector-host.js";

  interface Props {
    tab: Exclude<BotRightPaneTab, "inspector">;
    context: BotInspectorContext | null | undefined;
    onInspectRun: (run: BotAutonomousRunCard) => void;
    onInspectDelegation: (batch: FleetDelegationBatch, legId: string | null) => void;
    onSwitchTab: (tab: BotRightPaneTab) => void;
  }

  const { tab, context, onInspectRun, onInspectDelegation, onSwitchTab }: Props = $props();
  let confirmingDelete = $state(false);
</script>

{#if !context || !context.entry}
  <div class="rp-scroll">
    <p class="rp-empty">Loading bot details…</p>
  </div>
{:else if tab === "home"}
  <BotInspectorOverview
    {context}
    {onInspectRun}
    {onInspectDelegation}
    onOpenTriggers={() => onSwitchTab("triggers")}
    onOpenSettings={() => onSwitchTab("settings")}
  />
{:else if tab === "settings"}
  <div class="rp-scroll" data-testid="bot-right-tab-settings">
    {#if context.entry.configured}
      <BotSettingsPanel
        entry={context.entry}
        triggers={context.triggers}
        firings={context.firings}
        busy={context.busy}
        triggersBusyById={context.triggersBusyById}
        autonomicNames={context.autonomicNames}
        hideTriggers={true}
        onnotice={context.onNotice}
      />
      <section class="rp-danger" aria-label="Danger zone">
        <div class="rp-danger-copy">
          <h3 class="rp-danger-title">Delete autonomic</h3>
          <p class="rp-danger-desc">Stops active schedules and removes this Bot configuration.</p>
        </div>
        <div class="rp-danger-actions">
          {#if confirmingDelete}
            <Button size="sm" variant="danger" disabled={context.busy} onclick={context.onDelete}>
              Confirm delete
            </Button>
            <Button size="sm" variant="ghost" onclick={() => { confirmingDelete = false; }}>
              Cancel
            </Button>
          {:else}
            <Button size="sm" variant="ghost" icon="trash" onclick={() => { confirmingDelete = true; }}>
              Delete
            </Button>
          {/if}
        </div>
      </section>
    {:else}
      <p class="rp-empty">External RunLedger agent — create a configured Bot to edit settings.</p>
    {/if}
  </div>
{:else if tab === "triggers"}
  <div class="rp-scroll" data-testid="bot-right-tab-triggers">
    <TriggersPanel
      triggers={context.triggers}
      firings={context.firings}
      scopedAutonomicId={context.entry.id}
      busyById={context.triggersBusyById}
      autonomicNames={context.autonomicNames}
      onnotice={context.onNotice}
    />
  </div>
{:else if tab === "team"}
  <div class="rp-scroll rp-team-wrap" data-testid="bot-right-tab-team">
    <BotTeamTab
      entry={context.entry}
      peers={context.allEntries}
      {onInspectDelegation}
      onNotice={context.onNotice}
    />
  </div>
{/if}

<style>
  .rp-scroll {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 14px 14px 28px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .rp-team-wrap {
    padding: 0;
  }
  .rp-empty {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    line-height: 1.45;
  }
  .rp-danger {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-canvas);
  }
  .rp-danger-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rp-danger-title {
    margin: 0;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .rp-danger-desc {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
  }
  .rp-danger-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
