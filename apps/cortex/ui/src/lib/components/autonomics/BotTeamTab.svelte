<script lang="ts">
  /**
   * Read-only Team & Fleet Roster preview inside the Bot Workspace (Issue #470,
   * Slice A). Shows the Bot's current role (`Specialist`) and the live fleet
   * peer roster with zero fake actions; governed Orchestrator delegation
   * contracts and teamwork presets land in Slice B.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { postureLabel, type AutonomicEntry } from "$lib/autonomics.js";

  interface Props {
    entry: AutonomicEntry;
    peers: readonly AutonomicEntry[];
  }

  const { entry, peers }: Props = $props();
  const otherBots = $derived(peers.filter((p) => p.id !== entry.id && p.configured));
</script>

<div class="team-tab" data-testid="bot-team-tab">
  <section class="team-card">
    <div class="card-head">
      <div class="card-title-row">
        <Icon name="daemon" size="sm" />
        <h2 class="card-title">Fleet role</h2>
      </div>
      <Badge tone="neutral">Specialist</Badge>
    </div>
    <p class="card-copy">
      <strong>{entry.name || entry.id}</strong> currently runs as a solo Specialist with
      its own Home Chat, persistent memory namespace, and policy posture
      ({postureLabel(entry.policySummary, entry.toolPosture)}).
    </p>
    <p class="card-note">
      Orchestrator promotion, per-peer delegation contracts (carved-out cost budgets,
      monotonic <code>child ⊆ parent</code> tool narrowing, and verified child Receipts),
      and governed presets (Router, Parallel Fan-Out, Maker-Checker) arrive in Slice B.
    </p>
  </section>

  <section class="team-card">
    <div class="card-head">
      <div class="card-title-row">
        <h2 class="card-title">Available peer bots</h2>
        <span class="card-count">{otherBots.length}</span>
      </div>
    </div>

    {#if otherBots.length === 0}
      <p class="card-copy">
        No other configured Bots in this Cortex workspace yet. Create additional Specialist
        Bots to compose a fleet in Slice B.
      </p>
    {:else}
      <ul class="peer-list">
        {#each otherBots as peer (peer.id)}
          <li>
            <a class="peer-row" href="/autonomics?agentId={encodeURIComponent(peer.id)}">
              <div class="peer-main">
                <span class="peer-name">{peer.name || peer.id}</span>
                <span class="peer-mono">{peer.model || peer.provider || "default"}</span>
              </div>
              <div class="peer-meta">
                <Badge tone="neutral">{postureLabel(peer.policySummary, peer.toolPosture)}</Badge>
                <Badge tone={peer.status === "paused" ? "neutral" : "ok"}>
                  {peer.status === "paused" ? "Paused" : "Active"}
                </Badge>
              </div>
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>

<style>
  .team-tab {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 20px 24px 40px;
    max-width: 820px;
    width: 100%;
  }
  .team-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px 18px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .card-title-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .card-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .card-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .card-copy {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.55;
  }
  .card-note {
    margin: 0;
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.5;
  }
  .peer-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .peer-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    color: inherit;
    text-decoration: none;
  }
  .peer-row:hover {
    border-color: var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .peer-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .peer-name {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .peer-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .peer-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
</style>
