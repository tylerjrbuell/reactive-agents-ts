<script lang="ts">
  /**
   * StimulusPipeline Trigger Inspector section inside `ChatLedgerInspector.svelte`.
   * Displays recent C1 `StimulusEvaluated` outcomes cleanly using the shared
   * `InspectorSection` container and lets the user run a zero-token dry-run
   * simulation via `POST /api/bot-inbox/triggers/simulate`.
   */
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import InspectorSection from "$lib/components/kit/InspectorSection.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import {
    formatInboxTimestamp,
    stimulusOutcomeLabel,
    stimulusOutcomeTone,
    type BotInboxStimulus,
  } from "$lib/bot-inbox.js";
  import {
    formatSimulationSummary,
    formatTriggerCountsPill,
    simulateTriggers,
    stimulusRuleIds,
    type SimulateTriggerResponse,
  } from "$lib/trigger-simulation.js";
  import { triggerOutcomeLabel, triggerOutcomeTone } from "$lib/triggers.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";

  interface Props {
    stimuli: readonly BotInboxStimulus[];
    allStimuli: readonly BotInboxStimulus[];
    firedCount: number;
    skippedCount: number;
    totalCount: number;
  }

  let { stimuli, allStimuli, firedCount, skippedCount, totalCount }: Props = $props();

  let selectedRuleId = $state("");
  let simulating = $state(false);
  let simError = $state("");
  let simResult = $state<SimulateTriggerResponse | null>(null);

  const uid = $props.id();
  const ruleIds = $derived(stimulusRuleIds(allStimuli));
  const ruleOptions = $derived([
    { value: "", label: "All rules" },
    ...ruleIds.map((id) => ({ value: id, label: id })),
  ]);
  const simSummary = $derived(simResult ? formatSimulationSummary(simResult) : null);

  const trigState = $derived($triggersStore);
  const recentFirings = $derived(trigState.firings.slice(0, 6));

  onMount(() => {
    void triggersStore.loadFirings({ limit: 12 });
  });

  async function runSimulate(): Promise<void> {
    if (simulating) return;
    simulating = true;
    simError = "";
    const res = await simulateTriggers(selectedRuleId ? { ruleId: selectedRuleId } : {});
    simulating = false;
    if (res.ok) {
      simResult = res.data;
    } else {
      simError = res.error;
    }
  }
</script>

<InspectorSection
  title="Triggers"
  ariaLabel="StimulusPipeline trigger evaluations"
  count={formatTriggerCountsPill(firedCount, skippedCount)}
>
  <div class="trig-controls" data-testid="trigger-inspector-controls">
    {#if ruleIds.length > 0}
      <Select
        id="{uid}-rule"
        class="trig-select"
        aria-label="Filter simulation by trigger rule"
        options={ruleOptions}
        bind:value={selectedRuleId}
      />
    {/if}
    <Button
      size="sm"
      disabled={simulating}
      onclick={() => void runSimulate()}
      data-testid="trigger-simulate-btn"
    >
      {simulating ? "Simulating…" : "Simulate"}
    </Button>
  </div>

  {#if simError}
    <p class="trig-error" role="alert" data-testid="trigger-simulate-error">{simError}</p>
  {:else if simSummary}
    <div class="trig-sim" role="status" data-testid="trigger-simulate-result">
      <div class="trig-sim-counts">
        <span class="trig-stat" use:tooltip={"Simulated outcomes that would fire"}>
          <span class="trig-num trig-fire">{simSummary.wouldFire}</span>
          <span class="trig-lbl">would fire</span>
        </span>
        <span class="trig-sep" aria-hidden="true">·</span>
        <span class="trig-stat" use:tooltip={"Simulated outcomes suppressed by pipeline rules"}>
          <span class="trig-num trig-sup">{simSummary.suppressed}</span>
          <span class="trig-lbl">suppressed</span>
        </span>
        <span class="trig-zero">zero-token</span>
      </div>
      {#if simSummary.empty}
        <p class="trig-sim-detail">{simSummary.headline}</p>
      {:else if simSummary.breakdownText}
        <p class="trig-sim-detail">{simSummary.breakdownText}</p>
      {/if}
    </div>
  {/if}

  {#if stimuli.length === 0 && recentFirings.length === 0}
    <p class="sec-none">No recorded trigger events yet.</p>
  {:else}
    {#if recentFirings.length > 0}
      <ul class="fact-list" data-testid="inspector-trigger-firings">
        {#each recentFirings as f (f.id)}
          <li>
            <a class="fact-row" href="/autonomics?agentId={encodeURIComponent(f.autonomicId)}">
              <div class="fact-top">
                <Badge tone={triggerOutcomeTone(f.outcome)}>{triggerOutcomeLabel(f.outcome)}</Badge>
                <span class="fact-time">{formatInboxTimestamp(f.createdAt)}</span>
              </div>
              <p class="fact-text mono">{f.triggerName || f.triggerId}</p>
              <span class="fact-meta">{f.reason}</span>
            </a>
          </li>
        {/each}
      </ul>
    {/if}
    {#if stimuli.length > 0}
    <ul class="fact-list">
      {#each stimuli as stim (stim.evaluationId)}
        <li>
          <a class="fact-row" href="/inbox">
            <div class="fact-top">
              <Badge tone={stimulusOutcomeTone(stim.outcome)}>{stimulusOutcomeLabel(stim.outcome)}</Badge>
              <span class="fact-time">{formatInboxTimestamp(stim.timestamp)}</span>
            </div>
            <p class="fact-text mono">{stim.ruleId}</p>
            <span class="fact-meta">{stim.reason}</span>
          </a>
        </li>
      {/each}
    </ul>
    {/if}
    {#if totalCount > stimuli.length}
      <a class="sec-more" href="/inbox">View all {totalCount} stimuli in Inbox</a>
    {/if}
  {/if}
</InspectorSection>

<style>
  .trig-controls {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    padding: 6px 0 4px;
  }
  :global(.trig-select) {
    flex: 1 1 auto;
    min-width: 0;
  }
  .trig-sim {
    margin: 4px 0 6px;
    padding: 7px 9px;
    border-radius: var(--cortex-r-ctl, 6px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-0, var(--cortex-canvas));
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .trig-sim-counts {
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
  }
  .trig-stat {
    display: inline-flex;
    align-items: baseline;
    gap: 3px;
  }
  .trig-num {
    font-family: var(--cortex-font-data);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .trig-fire {
    color: var(--cortex-ok, var(--cortex-text));
  }
  .trig-sup {
    color: var(--cortex-text-2);
  }
  .trig-sep {
    color: var(--cortex-text-3);
  }
  .trig-zero {
    margin-left: auto;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .trig-sim-detail {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    line-height: 1.35;
    color: var(--cortex-text-3);
  }
  .trig-error {
    margin: 4px 0 6px;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-bad);
  }
  .sec-none {
    margin: 6px 2px 2px;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .fact-list {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .fact-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 7px 9px;
    border-radius: var(--cortex-r-ctl, 6px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-0, var(--cortex-canvas));
    color: inherit;
    text-decoration: none;
    transition: border-color var(--cortex-d-fast, 120ms) ease;
  }
  .fact-row:hover {
    border-color: var(--cortex-line-strong);
  }
  .fact-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .fact-time {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .fact-text {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    line-height: 1.35;
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fact-text.mono {
    font-family: var(--cortex-font-data);
  }
  .fact-meta {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    line-height: 1.3;
  }
  .sec-more {
    display: inline-block;
    margin: 6px 2px 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-accent);
    text-decoration: none;
  }
  .sec-more:hover {
    text-decoration: underline;
  }
</style>
