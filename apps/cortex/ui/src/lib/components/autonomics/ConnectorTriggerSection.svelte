<script lang="ts">
  /**
   * 1-Click Enabled MCP Connector → Trigger section mounted at the top of
   * `TriggerBuilder.svelte`. Surfaces every enabled MCP server with a green
   * `Ready — no external setup` badge and populates live searchable kit
   * `Select.svelte` dropdowns directly from `/api/connectors/:serverId/resources`.
   */
  import { untrack } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import ConnectorIcon from "$lib/components/tools/ConnectorIcon.svelte";
  import {
    CONNECTOR_CADENCE_OPTIONS,
    CONNECTOR_WATCH_MODE_OPTIONS,
    buildConnectorToolArgs,
    fetchConnectorResourcesApi,
    fetchEnabledConnectorsApi,
    pickDefaultWatchableTool,
    toResourceSelectOptions,
    toToolSelectOptions,
    type ConnectorResourcesResponse,
    type EnabledConnectorSummary,
  } from "$lib/connector-triggers.js";
  import type { TriggerKind } from "$lib/triggers.js";

  interface Props {
    open: boolean;
    kind: TriggerKind;
    defaultConnectorId?: string;
    mcpServerId: string;
    mcpServerName: string;
    mcpToolName: string;
    mcpToolArgsJson: string;
    mcpResourceId: string;
    mcpResourceLabel: string;
    mcpResourceKind: string;
    mcpWatchMode: string;
    mcpIntervalSec: string;
    mcpCoalesceWindowMs: string;
    mcpMaxConsecutiveFailures: string;
    onselectconnector: (connector: EnabledConnectorSummary) => void;
    onupdateeventname?: (eventName: string, suggestedName?: string) => void;
  }

  let {
    open,
    kind,
    defaultConnectorId = "",
    mcpServerId = $bindable(""),
    mcpServerName = $bindable(""),
    mcpToolName = $bindable(""),
    mcpToolArgsJson = $bindable(""),
    mcpResourceId = $bindable(""),
    mcpResourceLabel = $bindable(""),
    mcpResourceKind = $bindable(""),
    mcpWatchMode = $bindable("updates"),
    mcpIntervalSec = $bindable("60"),
    mcpCoalesceWindowMs = $bindable(""),
    mcpMaxConsecutiveFailures = $bindable("3"),
    onselectconnector,
    onupdateeventname,
  }: Props = $props();

  let enabledConnectors = $state<readonly EnabledConnectorSummary[]>([]);
  let loadingConnectors = $state(false);
  let discovery = $state<ConnectorResourcesResponse | null>(null);
  let loadingResources = $state(false);
  let discoveryError = $state("");

  const resourceOptions = $derived(
    discovery ? toResourceSelectOptions(discovery.resources) : [],
  );
  const toolOptions = $derived(
    discovery ? toToolSelectOptions(discovery.watchableTools) : [],
  );
  const activeTool = $derived(
    discovery?.watchableTools.find((t) => t.toolName === mcpToolName || t.rawName === mcpToolName),
  );

  async function loadResources(serverId: string, refresh = false): Promise<void> {
    if (!serverId.trim()) {
      discovery = null;
      discoveryError = "";
      return;
    }
    loadingResources = true;
    discoveryError = "";
    const res = await fetchConnectorResourcesApi(serverId, { refresh });
    loadingResources = false;
    if (!res.ok) {
      discoveryError = res.error;
      return;
    }
    discovery = res.data;
    if (!res.data.ok && res.data.message) {
      discoveryError = res.data.message;
    }
    // Auto-select a default watchable tool if none is set yet (preserves agent-created edits!)
    if (!mcpToolName.trim() && res.data.watchableTools.length > 0) {
      const picked = pickDefaultWatchableTool(res.data.watchableTools, mcpResourceKind || res.data.kinds[0]);
      if (picked) {
        mcpToolName = picked.toolName;
      }
    }
  }

  function handleConnectorClick(conn: EnabledConnectorSummary): void {
    mcpServerId = conn.serverId;
    mcpServerName = conn.name;
    mcpResourceId = "";
    mcpResourceLabel = "";
    mcpResourceKind = "";
    mcpToolName = "";
    mcpToolArgsJson = "";
    onselectconnector(conn);
    onupdateeventname?.(
      `${conn.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}.delta`,
      `${conn.name} updates`,
    );
    void loadResources(conn.serverId);
  }

  function handleResourceChange(nextId: string): void {
    mcpResourceId = nextId;
    const found = discovery?.resources.find((r) => r.id === nextId);
    mcpResourceLabel = found?.label ?? nextId;
    mcpResourceKind = found?.kind ?? "";
    const tool = activeTool ?? pickDefaultWatchableTool(discovery?.watchableTools ?? [], found?.kind);
    if (tool && !mcpToolName.trim()) {
      mcpToolName = tool.toolName;
    }
    const nextArgs = buildConnectorToolArgs(tool, nextId, mcpToolArgsJson);
    if (Object.keys(nextArgs).length > 0) {
      mcpToolArgsJson = JSON.stringify(nextArgs, null, 2);
    }
    if (found && mcpServerName) {
      onupdateeventname?.(
        `${mcpServerName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}.${found.kind}.updated`,
        `${mcpServerName}: ${found.label}`,
      );
    }
  }

  function handleToolChange(nextTool: string): void {
    mcpToolName = nextTool;
    const tool = discovery?.watchableTools.find((t) => t.toolName === nextTool);
    if (mcpResourceId.trim() && tool) {
      const nextArgs = buildConnectorToolArgs(tool, mcpResourceId, mcpToolArgsJson);
      if (Object.keys(nextArgs).length > 0) {
        mcpToolArgsJson = JSON.stringify(nextArgs, null, 2);
      }
    }
  }

  $effect(() => {
    const isOpen = open;
    const preselect = defaultConnectorId;
    const currentServer = mcpServerId;
    if (!isOpen) return;

    untrack(() => {
      loadingConnectors = true;
      void fetchEnabledConnectorsApi().then((res) => {
        loadingConnectors = false;
        if (res.ok) {
          enabledConnectors = res.data.connectors;
          const targetId = preselect || (kind === "mcp_poll" ? currentServer : "");
          if (targetId) {
            const matched = res.data.connectors.find(
              (c) => c.serverId === targetId || c.name.toLowerCase() === targetId.toLowerCase(),
            );
            if (matched) {
              if (preselect && !currentServer) {
                handleConnectorClick(matched);
              } else {
                void loadResources(matched.serverId);
              }
            }
          }
        }
      });
    });
  });
</script>

{#if loadingConnectors || enabledConnectors.length > 0}
  <section class="ct-sec" data-testid="tb-enabled-connectors">
    <div class="ct-head">
      <div class="ct-head-left">
        <span class="ct-label">Connected MCP sources</span>
        <Badge tone="ok" data>Ready — no external setup</Badge>
      </div>
      <span class="ct-hint">0 webhooks · 0 tokens on unchanged polls</span>
    </div>

    {#if loadingConnectors && enabledConnectors.length === 0}
      <p class="ct-muted">Loading enabled connectors…</p>
    {:else}
      <div class="ct-grid">
        {#each enabledConnectors as conn (conn.serverId)}
          {@const selected = kind === "mcp_poll" && mcpServerId === conn.serverId}
          <button
            type="button"
            class="ct-card"
            class:active={selected}
            use:tooltip={conn.tagline}
            onclick={() => handleConnectorClick(conn)}
            data-testid="tb-connector-{conn.serverId}"
          >
            <span class="ct-ico">
              {#if conn.presetId}
                <ConnectorIcon id={conn.presetId} size={15} />
              {:else}
                <Icon name="server" size="sm" />
              {/if}
            </span>
            <span class="ct-card-text">
              <span class="ct-card-name">{conn.name}</span>
              <span class="ct-card-sub">{conn.cachedToolCount} {conn.cachedToolCount === 1 ? "tool" : "tools"}</span>
            </span>
            <Badge tone="ok" data>Ready</Badge>
          </button>
        {/each}
      </div>
    {/if}
  </section>
{/if}

{#if kind === "mcp_poll"}
  <section class="ct-well" data-testid="tb-mcp-poll-config">
    <div class="ct-well-head">
      <div class="ct-head-left">
        <span class="ct-label">
          {mcpServerName ? `${mcpServerName} live watch` : "MCP connector watch"}
        </span>
        {#if discovery?.cached}
          <Badge tone="neutral" data>Cached</Badge>
        {/if}
      </div>
      {#if mcpServerId}
        <IconButton
          icon="retry"
          label="Refresh live connector resources"
          size="sm"
          disabled={loadingResources}
          onclick={() => void loadResources(mcpServerId, true)}
          data-testid="tb-refresh-resources-btn"
        />
      {/if}
    </div>

    {#if discoveryError}
      <div class="ct-warn" role="status" data-testid="tb-resource-warning">
        <Icon name="alert" size="sm" />
        <span>{discoveryError}</span>
      </div>
    {/if}

    <div class="ct-two-col">
      <Field
        id="tb-mcp-resource"
        label="Resource to watch"
        hint={loadingResources ? "Discovering live resources…" : resourceOptions.length > 0 ? `${resourceOptions.length} live resources` : "Optional — or watch tool directly"}
      >
        {#if resourceOptions.length > 0}
          <Select
            id="tb-mcp-resource"
            value={mcpResourceId}
            options={resourceOptions}
            searchable={true}
            placeholder="Select resource…"
            onchange={handleResourceChange}
            data-testid="tb-mcp-resource-select"
          />
        {:else}
          <Input
            id="tb-mcp-resource"
            bind:value={mcpResourceId}
            mono
            placeholder={loadingResources ? "Discovering…" : "Resource ID (optional)"}
            data-testid="tb-mcp-resource-input"
          />
        {/if}
      </Field>

      <Field
        id="tb-mcp-tool"
        label="Read-only MCP tool"
        hint="Invoked on schedule with 0 LLM tokens"
      >
        {#if toolOptions.length > 0}
          <Select
            id="tb-mcp-tool"
            value={mcpToolName}
            options={toolOptions}
            searchable={true}
            placeholder="Choose read tool…"
            onchange={handleToolChange}
            data-testid="tb-mcp-tool-select"
          />
        {:else}
          <Input
            id="tb-mcp-tool"
            bind:value={mcpToolName}
            mono
            placeholder="server/list_items"
            data-testid="tb-mcp-tool-input"
          />
        {/if}
      </Field>
    </div>

    <div class="ct-two-col">
      <Field id="tb-mcp-watch-mode" label="Watch mode">
        <Select
          id="tb-mcp-watch-mode"
          value={mcpWatchMode}
          options={CONNECTOR_WATCH_MODE_OPTIONS}
          onchange={(v) => { mcpWatchMode = v; }}
          data-testid="tb-mcp-watch-mode"
        />
      </Field>
      <Field id="tb-mcp-cadence" label="Poll cadence">
        <Select
          id="tb-mcp-cadence"
          value={mcpIntervalSec}
          options={CONNECTOR_CADENCE_OPTIONS}
          onchange={(v) => { mcpIntervalSec = v; }}
          data-testid="tb-mcp-cadence"
        />
      </Field>
    </div>

    <div class="ct-two-col">
      <Field
        id="tb-mcp-coalesce"
        label="Coalesce window (ms)"
        hint="Optional burst batching window"
      >
        <Input
          id="tb-mcp-coalesce"
          bind:value={mcpCoalesceWindowMs}
          mono
          placeholder="0 (immediate)"
        />
      </Field>
      <Field
        id="tb-mcp-breaker"
        label="Circuit breaker failures"
        hint="Auto-pause after N consecutive errors"
      >
        <Input
          id="tb-mcp-breaker"
          bind:value={mcpMaxConsecutiveFailures}
          mono
          placeholder="3"
        />
      </Field>
    </div>
  </section>
{/if}

<style>
  .ct-sec { display: flex; flex-direction: column; gap: 8px; }
  .ct-head, .ct-well-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  .ct-head-left { display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .ct-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .ct-hint, .ct-muted { margin: 0; font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .ct-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 6px; }
  .ct-card {
    display: flex; align-items: center; gap: 8px; padding: 7px 9px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2); color: var(--cortex-text-2);
    cursor: pointer; text-align: left; min-width: 0;
    transition: border-color var(--cortex-d-fast) ease, background-color var(--cortex-d-fast) ease;
  }
  .ct-card:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .ct-card.active { border-color: var(--cortex-ok); background: var(--cortex-surface-3); color: var(--cortex-text); }
  .ct-ico {
    width: 24px; height: 24px; flex: none; display: inline-flex; align-items: center; justify-content: center;
    border-radius: 5px; border: 1px solid var(--cortex-line); background: var(--cortex-surface-1); color: var(--cortex-text);
  }
  .ct-card-text { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; }
  .ct-card-name {
    font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .ct-card-sub { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .ct-well {
    display: flex; flex-direction: column; gap: 10px; padding: 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .ct-warn {
    display: flex; align-items: center; gap: 7px; padding: 7px 9px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-warn);
    background: var(--cortex-surface-1); color: var(--cortex-warn); font-size: var(--cortex-t-2xs);
  }
  .ct-two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  @media (max-width: 600px) {
    .ct-two-col { grid-template-columns: 1fr; }
  }
</style>
