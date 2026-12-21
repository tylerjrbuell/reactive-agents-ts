<script lang="ts">
  /**
   * Grouped "Access" card inside `BotSettingsPanel`:
   * - Connectors / MCP (enabled vs connected counts from `/api/mcp-servers`)
   * - Tools (compiled posture & explicit allow/deny/approval rule summary)
   * - Skills (living skills count + confidence & lock badges from `/api/agent-skills/:id`)
   */
  import { confidenceTone, type AgentSkillsListing } from "$lib/agent-skills.js";
  import { policySummaryToPosture, postureLabel, type AutonomicEntry } from "$lib/autonomics.js";
  import {
    summarizeBotConnectors,
    summarizeBotSkills,
    summarizeBotTools,
    type BotMcpServerSummary,
  } from "$lib/bot-settings.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";

  interface Props {
    entry: AutonomicEntry;
    mcpServers: readonly BotMcpServerSummary[];
    skillsListing: AgentSkillsListing | null;
    onnotice?: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let { entry, mcpServers, skillsListing, onnotice }: Props = $props();

  let connectorsOpen = $state(false);
  let toolsOpen = $state(false);
  let skillsOpen = $state(false);
  let savingBindingId = $state<string | null>(null);

  const currentPosture = $derived(entry.toolPosture ?? policySummaryToPosture(entry.policySummary));
  const boundIds = $derived(entry.mcpServerIds ?? []);
  const boundSet = $derived(new Set(boundIds));
  const connectorSummary = $derived(summarizeBotConnectors(mcpServers, boundIds));
  const toolsSummary = $derived(summarizeBotTools(entry));
  const skillsSummary = $derived(summarizeBotSkills(skillsListing));

  async function toggleConnectorBinding(srv: BotMcpServerSummary, nextBound: boolean): Promise<void> {
    if (!entry.configured || savingBindingId !== null) return;
    const nextIds = nextBound
      ? [...new Set([...boundIds, srv.serverId])]
      : boundIds.filter((id) => id !== srv.serverId);
    savingBindingId = srv.serverId;
    const res = await autonomicsStore.update(entry.id, { mcpServerIds: nextIds });
    savingBindingId = null;
    if (!res.ok) {
      onnotice?.({ tone: "bad", text: res.error });
      return;
    }
    onnotice?.({
      tone: "ok",
      text: nextBound
        ? `Bound ${srv.name} to ${entry.id}.`
        : `Unbound ${srv.name} from ${entry.id}.`,
    });
  }
</script>

<section class="bs-group" aria-labelledby="bs-h-access" data-testid="bot-settings-access">
  <h2 id="bs-h-access" class="bs-group-title">Access</h2>
  <div class="bs-card">
    <div class="bs-item">
      <button
        type="button"
        class="bs-row-btn"
        aria-expanded={connectorsOpen}
        onclick={() => { connectorsOpen = !connectorsOpen; }}
        data-testid="bs-row-connectors"
      >
        <span class="bs-ico"><Icon name="server" size="sm" /></span>
        <span class="bs-label-col">
          <span class="bs-row-title">Connectors / MCP</span>
          <span class="bs-row-sub">Workspace MCP servers available to this autonomic</span>
        </span>
        <span class="bs-summary-mono" data-testid="bs-connectors-summary">{connectorSummary.label}</span>
        <span class="bs-chev" class:open={connectorsOpen}><Icon name="chevron" size="sm" /></span>
      </button>
      {#if connectorsOpen}
        <div class="bs-drawer" data-testid="bs-drawer-connectors">
          {#if mcpServers.length === 0}
            <p class="bs-empty">No MCP servers configured yet. Add one from the Connector Gallery in Lab.</p>
          {:else}
            <p class="bs-binding-hint">
              {#if boundIds.length === 0}
                No explicit channel bindings selected — this autonomic uses workspace MCP servers allowed by its posture. Toggle below to pin specific channels.
              {:else}
                Pinned to {boundIds.length} {boundIds.length === 1 ? "connector" : "connectors"} for gateway and scheduled runs.
              {/if}
            </p>
            <ul class="bs-mini-list" data-testid="bs-connector-bindings-list">
              {#each mcpServers as srv (srv.serverId)}
                {@const isBound = boundSet.has(srv.serverId)}
                <li class="bs-mini-row" data-testid="bs-connector-row-{srv.serverId}">
                  <span class="bs-mini-name">{srv.name}</span>
                  <div class="bs-mini-right">
                    <span class="bs-mono-dim">{srv.tools.length} {srv.tools.length === 1 ? "tool" : "tools"}</span>
                    <Badge
                      tone={!srv.enabled
                        ? "neutral"
                        : srv.lastStatus === "ok"
                          ? "ok"
                          : srv.lastStatus === "error"
                            ? "bad"
                            : "io"}
                    >
                      {!srv.enabled
                        ? "Disabled"
                        : srv.lastStatus === "ok"
                          ? "Connected"
                          : srv.lastStatus === "error"
                            ? "Error"
                            : "Enabled"}
                    </Badge>
                    {#if entry.configured}
                      <Switch
                        id="bs-bind-{entry.id}-{srv.serverId}"
                        label={isBound ? "Bound" : "Bind"}
                        checked={isBound}
                        disabled={savingBindingId !== null}
                        onchange={(checked) => void toggleConnectorBinding(srv, checked)}
                      />
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
          <div class="bs-drawer-foot">
            <a class="bs-link" href="/lab#tools">Browse Connector Gallery in Lab</a>
          </div>
        </div>
      {/if}
    </div>

    <div class="bs-item">
      <button
        type="button"
        class="bs-row-btn"
        aria-expanded={toolsOpen}
        onclick={() => { toolsOpen = !toolsOpen; }}
        data-testid="bs-row-tools"
      >
        <span class="bs-ico"><Icon name="tool" size="sm" /></span>
        <span class="bs-label-col">
          <span class="bs-row-title">Tools</span>
          <span class="bs-row-sub">Compiled posture allow, deny, and approval rules</span>
        </span>
        <span class="bs-summary-mono" data-testid="bs-tools-summary">{toolsSummary.label}</span>
        <span class="bs-chev" class:open={toolsOpen}><Icon name="chevron" size="sm" /></span>
      </button>
      {#if toolsOpen}
        <div class="bs-drawer" data-testid="bs-drawer-tools">
          {#if entry.policySummary}
            <div class="bs-rule-groups">
              {#if entry.policySummary.allowedTools.length > 0}
                <div class="bs-rule-row">
                  <span class="bs-rule-label">Allow</span>
                  <div class="bs-chips">
                    {#each entry.policySummary.allowedTools as toolName (toolName)}
                      <Badge tone="ok" data>{toolName}</Badge>
                    {/each}
                  </div>
                </div>
              {/if}
              {#if entry.policySummary.requireApprovalTools.length > 0}
                <div class="bs-rule-row">
                  <span class="bs-rule-label">Approval</span>
                  <div class="bs-chips">
                    {#each entry.policySummary.requireApprovalTools as toolName (toolName)}
                      <Badge tone="warn" data>{toolName}</Badge>
                    {/each}
                  </div>
                </div>
              {/if}
              {#if entry.policySummary.deniedTools.length > 0}
                <div class="bs-rule-row">
                  <span class="bs-rule-label">Deny</span>
                  <div class="bs-chips">
                    {#each entry.policySummary.deniedTools as toolName (toolName)}
                      <Badge tone="bad" data>{toolName}</Badge>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>
          {:else}
            <p class="bs-empty">Tool rules follow the active {postureLabel(null, currentPosture)} posture.</p>
          {/if}
        </div>
      {/if}
    </div>

    <div class="bs-item">
      <button
        type="button"
        class="bs-row-btn"
        aria-expanded={skillsOpen}
        onclick={() => { skillsOpen = !skillsOpen; }}
        data-testid="bs-row-skills"
      >
        <span class="bs-ico"><Icon name="checklist" size="sm" /></span>
        <span class="bs-label-col">
          <span class="bs-row-title">Skills</span>
          <span class="bs-row-sub">Living skills learned or assigned to this autonomic</span>
        </span>
        <span class="bs-summary-mono" data-testid="bs-skills-summary">{skillsSummary.label}</span>
        <span class="bs-chev" class:open={skillsOpen}><Icon name="chevron" size="sm" /></span>
      </button>
      {#if skillsOpen}
        <div class="bs-drawer" data-testid="bs-drawer-skills">
          {#if !skillsListing || skillsListing.skills.length === 0}
            <p class="bs-empty">No living skills recorded for {entry.id} yet.</p>
          {:else}
            <ul class="bs-mini-list">
              {#each skillsListing.skills as sk (sk.id)}
                <li class="bs-mini-row">
                  <span class="bs-mini-name">{sk.name}</span>
                  <div class="bs-mini-right">
                    <Badge tone={confidenceTone(sk.confidence)}>{sk.confidence}</Badge>
                    <Badge tone={sk.evolutionMode === "locked" ? "warn" : "neutral"}>
                      {sk.evolutionMode === "locked" ? "Locked" : sk.evolutionMode === "suggest" ? "Suggest" : "Auto"}
                    </Badge>
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
          <div class="bs-drawer-foot">
            <a class="bs-link" href="/lab#skills">Open Skills in Lab</a>
          </div>
        </div>
      {/if}
    </div>
  </div>
</section>

<style>
  .bs-group { display: flex; flex-direction: column; gap: 8px; }
  .bs-group-title {
    margin: 0; font-size: var(--cortex-t-sm); font-weight: 600;
    color: var(--cortex-text-2); padding-left: 2px;
  }
  .bs-card {
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1); overflow: hidden;
  }
  .bs-item:not(:last-child) { border-bottom: 1px solid var(--cortex-line); }
  .bs-row-btn {
    width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 16px;
    text-align: left; background: transparent; border: 0; color: inherit;
    font-family: var(--cortex-font-ui); cursor: pointer; box-sizing: border-box;
    transition: background var(--cortex-d-fast) ease;
  }
  .bs-row-btn:hover { background: var(--cortex-surface-2); }
  .bs-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .bs-label-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
  .bs-row-title { font-size: var(--cortex-t-sm); font-weight: 500; color: var(--cortex-text); }
  .bs-row-sub { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .bs-summary-mono {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2);
    max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1;
  }
  .bs-chev {
    display: inline-flex; align-items: center; color: var(--cortex-text-3); flex: none;
    transition: transform var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .bs-chev.open { transform: rotate(90deg); color: var(--cortex-text-2); }
  .bs-drawer {
    display: flex; flex-direction: column; gap: 12px;
    padding: 14px 16px 16px 56px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .bs-drawer-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .bs-link { font-size: var(--cortex-t-xs); color: var(--cortex-accent); text-decoration: none; }
  .bs-link:hover { text-decoration: underline; }
  .bs-empty { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .bs-binding-hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); line-height: 1.45; }
  .bs-mini-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .bs-mini-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 7px 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1); font-size: var(--cortex-t-xs);
  }
  .bs-mini-name { font-weight: 500; color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bs-mini-right { display: flex; align-items: center; gap: 8px; flex: none; }
  .bs-mono-dim { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .bs-rule-groups { display: flex; flex-direction: column; gap: 8px; }
  .bs-rule-row { display: flex; align-items: flex-start; gap: 10px; }
  .bs-rule-label { width: 64px; flex: none; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); padding-top: 2px; }
  .bs-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
  @media (max-width: 680px) {
    .bs-drawer { padding: 12px 14px 14px; }
    .bs-summary-mono { max-width: 140px; }
  }
</style>
