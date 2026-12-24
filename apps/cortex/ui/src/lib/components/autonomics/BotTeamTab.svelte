<script lang="ts">
  /**
   * Live `Team & Routing` tab inside the Bot Workspace (Issue #470, Slice B-2).
   *
   * - One-click Role toggle (`Specialist` / `Orchestrator`).
   * - Built-in governed Teamwork Pattern cards (`Router / Dispatcher`,
   *   `Parallel Fan-Out → Synthesis`, `Maker → Checker`) + max parallel legs.
   * - Fleet Peer Roster composed of `FleetPeerContractCard` items with
   *   monotonic `child ⊆ parent` posture narrowing and carved-out budgets.
   * - Persists via `PATCH /api/autonomics/:id/team` and syncs `autonomicsStore`.
   */
  import { untrack } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import FleetPeerContractCard, {
    type PeerDraft,
  } from "$lib/components/autonomics/FleetPeerContractCard.svelte";
  import FleetDelegationRunner from "$lib/components/autonomics/FleetDelegationRunner.svelte";
  import BotWorkersSection from "$lib/components/autonomics/BotWorkersSection.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    policySummaryToPosture,
    type AutonomicEntry,
    type ToolPosture,
  } from "$lib/autonomics.js";
  import {
    MAX_PARALLEL_LEG_OPTIONS,
    TEAMWORK_PATTERNS,
    isPostureNarrowerOrEqual,
    shortPostureLabel,
    updateBotTeamApi,
    validateTeamDraft,
    type BotRole,
    type BotTeamConfig,
    type DelegationVerb,
    type FleetDelegationBatch,
    type PeerDelegationContract,
    type TeamworkPattern,
  } from "$lib/fleet-team.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";

  interface Props {
    entry: AutonomicEntry;
    peers: readonly AutonomicEntry[];
    onInspectDelegation?: (batch: FleetDelegationBatch, legId: string | null) => void;
    onNotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { entry, peers, onInspectDelegation, onNotice }: Props = $props();

  const parentPosture = $derived<ToolPosture>(
    entry.toolPosture ?? policySummaryToPosture(entry.policySummary),
  );
  const otherBots = $derived(peers.filter((p) => p.id !== entry.id && p.configured));

  let role = $state<BotRole>("specialist");
  let pattern = $state<TeamworkPattern>("fanout-synthesis");
  let maxParallelLegs = $state<string>("3");
  let peerDrafts = $state<Record<string, PeerDraft>>({});
  let saving = $state(false);
  let saveError = $state("");
  let savedBanner = $state("");
  let dirty = $state(false);
  let hydratedKey = "";

  function defaultPostureForChild(parent: ToolPosture, peerPosture: ToolPosture): ToolPosture {
    return isPostureNarrowerOrEqual(parent, peerPosture) ? peerPosture : parent;
  }

  function hydrateFromEntry(bot: AutonomicEntry, allPeers: readonly AutonomicEntry[]): void {
    const pPosture = bot.toolPosture ?? policySummaryToPosture(bot.policySummary);
    const saved = bot.teamConfig;
    role = bot.role ?? "specialist";
    pattern = saved?.pattern ?? "fanout-synthesis";
    maxParallelLegs = String(saved?.maxParallelLegs ?? 3);

    const savedById = new Map<string, PeerDelegationContract>(
      (saved?.peers ?? []).map((p) => [p.peerBotId, p]),
    );
    const nextDrafts: Record<string, PeerDraft> = {};
    for (const peer of allPeers) {
      if (peer.id === bot.id || !peer.configured) continue;
      const existing = savedById.get(peer.id);
      const peerBasePosture = peer.toolPosture ?? policySummaryToPosture(peer.policySummary);
      nextDrafts[peer.id] = {
        enabled: existing !== undefined,
        allowedVerbs: existing ? [...existing.allowedVerbs] : ["ask_bot", "delegate_to_bot"],
        maxCostUsd: existing?.maxCostUsd !== undefined ? String(existing.maxCostUsd) : "0.10",
        toolPosture: existing?.toolPosture ?? defaultPostureForChild(pPosture, peerBasePosture),
        requireApproval: existing?.requireApproval ?? false,
      };
    }
    peerDrafts = nextDrafts;
    dirty = false;
    saveError = "";
  }

  $effect(() => {
    const key = `${entry.id}:${entry.updatedAt ?? 0}:${entry.role ?? "specialist"}:${JSON.stringify(entry.teamConfig ?? null)}:${otherBots.map((b) => b.id).join(",")}`;
    if (key === hydratedKey) return;
    hydratedKey = key;
    untrack(() => {
      hydrateFromEntry(entry, peers);
    });
  });

  function updatePeerDraft(peerId: string, patch: Partial<PeerDraft>): void {
    const current = peerDrafts[peerId];
    if (!current) return;
    peerDrafts = { ...peerDrafts, [peerId]: { ...current, ...patch } };
    dirty = true;
    savedBanner = "";
    saveError = "";
  }

  function toggleVerb(peerId: string, verb: DelegationVerb): void {
    const current = peerDrafts[peerId];
    if (!current) return;
    const has = current.allowedVerbs.includes(verb);
    const nextVerbs = has
      ? current.allowedVerbs.filter((v) => v !== verb)
      : [...current.allowedVerbs, verb];
    if (nextVerbs.length === 0) return;
    updatePeerDraft(peerId, { allowedVerbs: nextVerbs });
  }

  const enabledPeerContracts = $derived.by<PeerDelegationContract[]>(() => {
    const out: PeerDelegationContract[] = [];
    for (const peer of otherBots) {
      const d = peerDrafts[peer.id];
      if (!d?.enabled) continue;
      const parsedCost = Number.parseFloat(d.maxCostUsd);
      out.push({
        peerBotId: peer.id,
        allowedVerbs: [...d.allowedVerbs],
        ...(Number.isFinite(parsedCost) && parsedCost > 0 ? { maxCostUsd: parsedCost } : {}),
        toolPosture: d.toolPosture,
        requireApproval: d.requireApproval,
      });
    }
    return out;
  });

  const draftError = $derived(
    validateTeamDraft({
      role,
      parentPosture,
      pattern,
      maxParallelLegs: Number.parseInt(maxParallelLegs, 10) || 3,
      peers: enabledPeerContracts,
    }),
  );

  async function handleSave(): Promise<void> {
    if (draftError) {
      saveError = draftError;
      return;
    }
    saving = true;
    saveError = "";
    savedBanner = "";
    const teamConfig: BotTeamConfig | null =
      role === "orchestrator"
        ? {
            pattern,
            maxParallelLegs: Number.parseInt(maxParallelLegs, 10) || 3,
            peers: enabledPeerContracts,
          }
        : null;

    const res = await updateBotTeamApi(entry.id, { role, teamConfig });
    saving = false;
    if (!res.ok) {
      saveError = res.error;
      onNotice?.({ tone: "bad", text: res.error });
      return;
    }
    dirty = false;
    savedBanner =
      role === "orchestrator"
        ? `Saved Orchestrator team (${enabledPeerContracts.length} ${enabledPeerContracts.length === 1 ? "peer" : "peers"}).`
        : "Saved as solo Specialist.";
    onNotice?.({ tone: "ok", text: savedBanner });
    await autonomicsStore.refresh();
  }
</script>

<div class="team-tab" data-testid="bot-team-tab" data-bot-role={role}>
  <section class="team-card" aria-label="Dynamic subagent workers">
    <BotWorkersSection {entry} {onNotice} />
  </section>

  <section class="team-card" aria-label="Fleet role">
    <div class="card-head">
      <div class="card-title-row">
        <Icon name="agents" size="sm" />
        <h2 class="card-title">Fleet role</h2>
      </div>
      <div class="head-meta">
        <span
          class="posture-ceiling"
          use:tooltip={"Monotonic narrowing ceiling: peer contracts cannot exceed this Bot's posture"}
          data-testid="parent-posture-ceiling"
        >
          Parent posture: {shortPostureLabel(parentPosture)}
        </span>
        <Badge tone={role === "orchestrator" ? "accent" : "neutral"}>
          {role === "orchestrator" ? "Orchestrator" : "Specialist"}
        </Badge>
      </div>
    </div>

    <div class="role-segment" role="radiogroup" aria-label="Bot fleet role">
      <button
        type="button"
        role="radio"
        aria-checked={role === "specialist"}
        class="role-option"
        class:selected={role === "specialist"}
        onclick={() => {
          if (role !== "specialist") {
            role = "specialist";
            dirty = true;
            savedBanner = "";
            saveError = "";
          }
        }}
        data-testid="role-toggle-specialist"
      >
        <span class="role-name">Specialist</span>
        <span class="role-desc">Runs focused tasks with its own Home Chat, memory, and triggers.</span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={role === "orchestrator"}
        class="role-option"
        class:selected={role === "orchestrator"}
        onclick={() => {
          if (role !== "orchestrator") {
            role = "orchestrator";
            dirty = true;
            savedBanner = "";
            saveError = "";
          }
        }}
        data-testid="role-toggle-orchestrator"
      >
        <span class="role-name">Orchestrator</span>
        <span class="role-desc">Delegates governed slices to peer Bots with carved-out budgets and verified Receipts.</span>
      </button>
    </div>
  </section>

  {#if role === "orchestrator"}
    <section class="team-card" aria-label="Teamwork pattern" data-testid="teamwork-patterns-section">
      <div class="card-head">
        <div class="card-title-row">
          <Icon name="strategy" size="sm" />
          <h2 class="card-title">Teamwork pattern</h2>
        </div>
        <div class="parallel-select-wrap">
          <label for="team-max-parallel" class="select-label">Concurrency</label>
          <Select
            id="team-max-parallel"
            value={maxParallelLegs}
            options={MAX_PARALLEL_LEG_OPTIONS}
            onchange={(v) => {
              maxParallelLegs = v;
              dirty = true;
              savedBanner = "";
            }}
            data-testid="team-max-parallel-select"
          />
        </div>
      </div>

      <div class="pattern-grid" role="radiogroup" aria-label="Governed teamwork pattern">
        {#each TEAMWORK_PATTERNS as item (item.id)}
          <button
            type="button"
            role="radio"
            aria-checked={pattern === item.id}
            class="pattern-card"
            class:selected={pattern === item.id}
            onclick={() => {
              if (pattern !== item.id) {
                pattern = item.id;
                dirty = true;
                savedBanner = "";
              }
            }}
            data-testid="pattern-card-{item.id}"
          >
            <div class="pattern-top">
              <span class="pattern-label">{item.label}</span>
              {#if pattern === item.id}
                <Icon name="check-circle" size="sm" class="pattern-check" />
              {/if}
            </div>
            <p class="pattern-desc">{item.description}</p>
          </button>
        {/each}
      </div>
    </section>

    <section class="team-card" aria-label="Fleet peer roster" data-testid="fleet-peer-roster">
      <div class="card-head">
        <div class="card-title-row">
          <Icon name="daemon" size="sm" />
          <h2 class="card-title">Fleet peer roster</h2>
          <span class="card-count">{enabledPeerContracts.length} / {otherBots.length} enabled</span>
        </div>
        <span class="narrowing-hint" use:tooltip={"Every peer runs under child <= parent ToolPolicyGate narrowing"}>
          Guard: child ⊆ parent
        </span>
      </div>

      {#if otherBots.length === 0}
        <p class="card-copy">
          No other configured Bots in this Cortex workspace yet. Create Specialist Bots to assign them to this Orchestrator.
        </p>
      {:else}
        <ul class="peer-list">
          {#each otherBots as peer (peer.id)}
            {@const draft = peerDrafts[peer.id]}
            {#if draft}
              <FleetPeerContractCard
                {peer}
                {parentPosture}
                {draft}
                onToggle={() => updatePeerDraft(peer.id, { enabled: !draft.enabled })}
                onCostChange={(value) => updatePeerDraft(peer.id, { maxCostUsd: value })}
                onPostureChange={(value) => {
                  if (value === "read-only" || value === "explicit" || value === "auto") {
                    updatePeerDraft(peer.id, { toolPosture: value });
                  }
                }}
                onToggleApproval={() => updatePeerDraft(peer.id, { requireApproval: !draft.requireApproval })}
                onToggleVerb={(verb) => toggleVerb(peer.id, verb)}
              />
            {/if}
          {/each}
        </ul>
      {/if}
    </section>

    {#if enabledPeerContracts.length > 0 && entry.role === "orchestrator" && (entry.teamConfig?.peers?.length ?? 0) > 0}
      <FleetDelegationRunner
        botId={entry.id}
        defaultPattern={pattern}
        enabledPeers={entry.teamConfig?.peers ?? enabledPeerContracts}
        disabled={dirty || saving}
        {onInspectDelegation}
        {onNotice}
      />
    {/if}
  {:else}
    <section class="team-card">
      <div class="card-head">
        <div class="card-title-row">
          <Icon name="daemon" size="sm" />
          <h2 class="card-title">Fleet peers ({otherBots.length})</h2>
        </div>
      </div>
      <p class="card-copy">
        Promote <strong>{entry.name || entry.id}</strong> to an <strong>Orchestrator</strong> above to choose a teamwork pattern and assign governed delegation contracts to peer Bots.
      </p>
    </section>
  {/if}

  {#if saveError || draftError}
    <div class="team-alert" role="alert" data-testid="team-save-error">
      <Icon name="alert" size="sm" />
      <span>{saveError || draftError}</span>
    </div>
  {/if}

  {#if savedBanner && !dirty}
    <div class="team-saved" role="status" data-testid="team-save-status">
      <Icon name="check-circle" size="sm" />
      <span>{savedBanner}</span>
    </div>
  {/if}

  <div class="save-bar">
    <span class="save-hint">
      {#if dirty}
        Unsaved team routing changes
      {:else}
        Synced with Bot Home Chat &amp; fleet tools
      {/if}
    </span>
    <Button
      size="sm"
      variant="primary"
      disabled={saving || Boolean(draftError) || !entry.configured}
      onclick={() => void handleSave()}
      data-testid="save-team-btn"
    >
      {saving ? "Saving…" : "Save team configuration"}
    </Button>
  </div>
</div>

<style>
  .team-tab {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 20px 24px 44px;
    max-width: 900px;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }
  .team-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 16px 18px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .card-title-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .card-title {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .card-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
  }
  .head-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .posture-ceiling,
  .narrowing-hint {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
  }
  .card-copy {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.55;
  }
  .role-segment {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .role-option {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    color: var(--cortex-text);
    text-align: left;
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .role-option:hover {
    border-color: var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .role-option.selected {
    border-color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
  }
  .role-name {
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .role-desc {
    overflow-wrap: anywhere;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.45;
  }
  .parallel-select-wrap {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }
  .select-label {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .pattern-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .pattern-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 13px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    color: var(--cortex-text);
    text-align: left;
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .pattern-card:hover {
    border-color: var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .pattern-card.selected {
    border-color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
  }
  .pattern-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .pattern-label {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .pattern-card :global(.pattern-check) {
    color: var(--cortex-accent);
    flex-shrink: 0;
  }
  .pattern-desc {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    line-height: 1.45;
  }
  .peer-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .team-alert {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-bad);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .team-saved {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-ok);
    font-size: var(--cortex-t-xs);
  }
  .save-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    flex-wrap: wrap;
  }
  .save-hint {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  @media (max-width: 820px) {
    .pattern-grid,
    .role-segment {
      grid-template-columns: minmax(0, 1fr);
    }
    .team-tab {
      padding: 16px 14px 36px;
    }
  }
</style>
