<script lang="ts">
  /**
   * Governed Delegation Plan runner card inside `BotTeamTab.svelte` (Item 185).
   *
   * Shares the exact same canonical backend spine (`POST /api/autonomics/:id/delegate-plan`)
   * as the `delegate_plan` Chat parity tool, rendering live leg status, carved
   * budgets, narrowed posture envelopes, and verified C5 child Receipts.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import FleetDelegationCard from "$lib/components/autonomics/FleetDelegationCard.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    delegationPlanResponseToBatch,
    runDelegationPlanApi,
    type DelegationPlanPatternInput,
    type FleetDelegationBatch,
    type PeerDelegationContract,
    type RunDelegationPlanResponse,
    type TeamworkPattern,
  } from "$lib/fleet-team.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";

  interface Props {
    botId: string;
    defaultPattern: TeamworkPattern;
    enabledPeers: readonly PeerDelegationContract[];
    disabled?: boolean;
    onInspectDelegation?: (batch: FleetDelegationBatch, legId: string | null) => void;
    onNotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let {
    botId,
    defaultPattern,
    enabledPeers,
    disabled = false,
    onInspectDelegation,
    onNotice,
  }: Props = $props();

  const RUN_PATTERN_OPTIONS = [
    { value: "parallel", label: "Parallel fan-out" },
    { value: "sequential", label: "Sequential router" },
    { value: "maker-checker", label: "Maker → Checker" },
  ] as const;

  let task = $state("");
  let mode = $state<DelegationPlanPatternInput>("parallel");
  let running = $state(false);
  let errorMsg = $state("");
  let lastResult = $state<RunDelegationPlanResponse | null>(null);
  let lastBotId = "";

  $effect(() => {
    if (botId !== lastBotId) {
      lastBotId = botId;
      mode =
        defaultPattern === "router"
          ? "sequential"
          : defaultPattern === "maker-checker"
            ? "maker-checker"
            : "parallel";
      lastResult = null;
      errorMsg = "";
    }
  });

  const latestBatch = $derived<FleetDelegationBatch | null>(
    lastResult ? delegationPlanResponseToBatch(lastResult) : null,
  );

  async function handleRun(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const trimmed = task.trim();
    if (!trimmed || running || disabled) return;
    running = true;
    errorMsg = "";
    const res = await runDelegationPlanApi(botId, {
      task: trimmed,
      pattern: mode,
    });
    running = false;
    if (!res.ok) {
      errorMsg = res.error;
      onNotice?.({ tone: "bad", text: res.error });
      return;
    }
    lastResult = res.data;
    const verified = res.data.legs.filter((l) => l.receiptVerified).length;
    onNotice?.({
      tone: "ok",
      text: `Delegation plan ${res.data.status}: ${verified}/${res.data.legs.length} receipts verified.`,
    });
    await autonomicsStore.refresh();
  }
</script>

<section
  class="runner-card"
  aria-label="Run governed delegation plan"
  data-testid="fleet-delegation-runner"
>
  <div class="runner-head">
    <div class="runner-title-row">
      <Icon name="play" size="sm" />
      <h2 class="runner-title">Run delegation plan</h2>
      <span class="runner-count">{enabledPeers.length} {enabledPeers.length === 1 ? "peer" : "peers"}</span>
    </div>
    <div class="runner-mode-wrap">
      <label for="del-plan-mode-{botId}" class="runner-label">Mode</label>
      <Select
        id="del-plan-mode-{botId}"
        value={mode}
        options={RUN_PATTERN_OPTIONS}
        onchange={(v) => {
          mode = v as DelegationPlanPatternInput;
        }}
        data-testid="delegation-plan-mode-select"
      />
    </div>
  </div>

  <form class="runner-form" onsubmit={handleRun}>
    <textarea
      class="cx-control runner-input"
      rows="2"
      placeholder="Describe the objective to delegate across configured peer Bots…"
      aria-label="Delegation plan objective"
      bind:value={task}
      disabled={running || disabled}
      data-testid="delegation-plan-task-input"
    ></textarea>

    <div class="runner-actions">
      <span
        class="runner-hint"
        use:tooltip={"Executes via executeGovernedDelegationPlan with child <= parent narrowing and C5 Receipt verification"}
      >
        Carves child budgets &amp; verifies C5 receipts
      </span>
      <Button
        type="submit"
        size="sm"
        variant="primary"
        icon="play"
        disabled={running || disabled || !task.trim() || enabledPeers.length === 0}
        data-testid="run-delegation-plan-btn"
      >
        {running ? "Running plan…" : "Run delegation plan"}
      </Button>
    </div>
  </form>

  {#if errorMsg}
    <div class="runner-error" role="alert" data-testid="delegation-plan-error">
      <Icon name="alert" size="sm" />
      <span>{errorMsg}</span>
    </div>
  {/if}

  {#if latestBatch}
    <div class="runner-result" data-testid="delegation-plan-result">
      <FleetDelegationCard
        batch={latestBatch}
        onInspectLeg={(batch, legId) => onInspectDelegation?.(batch, legId)}
      />
      {#if lastResult?.synthesizedSummary}
        <div class="runner-summary" data-testid="delegation-plan-summary">
          <span class="summary-label">Synthesized summary</span>
          <p class="summary-copy">{lastResult.synthesizedSummary}</p>
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .runner-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px 18px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .runner-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .runner-title-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .runner-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .runner-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
  }
  .runner-mode-wrap {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .runner-label {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .runner-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .runner-input {
    width: 100%;
    min-height: 54px;
    padding: 8px 10px;
    resize: vertical;
    background: var(--cortex-canvas);
    font-size: var(--cortex-t-xs);
    line-height: 1.45;
    box-sizing: border-box;
  }
  .runner-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .runner-hint {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .runner-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--cortex-bad);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .runner-result {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .runner-summary {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
  }
  .summary-label {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .summary-copy {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
