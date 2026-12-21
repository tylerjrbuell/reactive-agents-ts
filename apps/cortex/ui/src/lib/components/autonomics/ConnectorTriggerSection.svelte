<script lang="ts">
  /**
   * Compact Connector trigger section for `TriggerBuilder.svelte`.
   * Happy path exposes just 3 clean inputs:
   *   1. Searchable `Connector` Select (with green ready dot & tool count)
   *   2. Searchable `Resource to watch` Select (populated from `/api/connectors/:serverId/resources`)
   *   3. `When` Select (`New or updated items`, etc.)
   * Advanced overrides (`Read-only MCP tool`, `Poll cadence`, `Coalesce window`,
   * `Circuit breaker`) are exposed via `ontoolschange` / `ConnectorAdvancedFields`
   * inside `TriggerBuilder`'s collapsed-by-default `Advanced` disclosure.
   */
  import { untrack } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import {
    CONNECTOR_WATCH_MODE_OPTIONS,
    buildConnectorToolArgs,
    fetchConnectorResourcesApi,
    fetchEnabledConnectorsApi,
    pickDefaultWatchableTool,
    toConnectorSelectOptions,
    toResourceSelectOptions,
    toToolSelectOptions,
    type ConnectorResourcesResponse,
    type EnabledConnectorSummary,
    type WatchableMcpTool,
  } from "$lib/connector-triggers.js";
  import type { SelectOption } from "$lib/select.js";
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
    onselectconnector: (connector: EnabledConnectorSummary) => void;
    onupdateeventname?: (eventName: string, suggestedName?: string) => void;
    ontoolschange?: (tools: readonly WatchableMcpTool[], options: readonly SelectOption[]) => void;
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
    onselectconnector,
    onupdateeventname,
    ontoolschange,
  }: Props = $props();

  let enabledConnectors = $state<readonly EnabledConnectorSummary[]>([]);
  let loadingConnectors = $state(false);
  let discovery = $state<ConnectorResourcesResponse | null>(null);
  let loadingResources = $state(false);
  let discoveryError = $state("");

  const connectorOptions = $derived(toConnectorSelectOptions(enabledConnectors));
  const resourceOptions = $derived(
    discovery ? toResourceSelectOptions(discovery.resources) : [],
  );
  const toolOptions = $derived(
    discovery ? toToolSelectOptions(discovery.watchableTools) : [],
  );
  const activeTool = $derived(
    discovery?.watchableTools.find((t) => t.toolName === mcpToolName || t.rawName === mcpToolName),
  );

  $effect(() => {
    ontoolschange?.(discovery?.watchableTools ?? [], toolOptions);
  });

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

  function applyConnector(conn: EnabledConnectorSummary): void {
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

  function handleConnectorSelect(serverId: string): void {
    const conn = enabledConnectors.find((c) => c.serverId === serverId);
    if (conn) {
      applyConnector(conn);
    } else {
      mcpServerId = serverId;
      void loadResources(serverId);
    }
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
                applyConnector(matched);
              } else {
                void loadResources(matched.serverId);
              }
            }
          } else if (kind === "mcp_poll" && !currentServer && res.data.connectors.length > 0) {
            // Auto-select the first ready connector so the 3-input happy path is immediately populated.
            applyConnector(res.data.connectors[0]!);
          }
        }
      });
    });
  });
</script>

{#if kind === "mcp_poll"}
  <section class="ct-well" data-testid="tb-mcp-poll-config">
    <div class="ct-well-head">
      <div class="ct-head-left">
        <span class="ct-label">Connector source</span>
        <Badge tone="ok" data>Ready — no external setup</Badge>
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

    <Field
      id="tb-mcp-connector"
      label="Connector"
      hint={loadingConnectors ? "Loading enabled MCP connectors…" : enabledConnectors.length === 0 ? "Enable an MCP connector in Tools to watch it here" : "0 webhooks · 0 tokens on unchanged polls"}
    >
      <Select
        id="tb-mcp-connector"
        value={mcpServerId}
        options={connectorOptions}
        searchable={true}
        disabled={loadingConnectors && connectorOptions.length === 0}
        placeholder={loadingConnectors ? "Loading connectors…" : "Choose connected MCP source…"}
        onchange={handleConnectorSelect}
        data-testid="tb-mcp-connector-select"
      />
    </Field>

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

      <Field id="tb-mcp-watch-mode" label="When">
        <Select
          id="tb-mcp-watch-mode"
          value={mcpWatchMode}
          options={CONNECTOR_WATCH_MODE_OPTIONS}
          onchange={(v) => { mcpWatchMode = v; }}
          data-testid="tb-mcp-watch-mode"
        />
      </Field>
    </div>
  </section>
{/if}

<style>
  .ct-well {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .ct-well-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .ct-head-left {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .ct-label {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .ct-warn {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 7px 9px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-warn);
    background: var(--cortex-surface-1);
    color: var(--cortex-warn);
    font-size: var(--cortex-t-xs);
  }
  .ct-two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .ct-two-col > :global(*) {
    min-width: 0;
  }
  @media (max-width: 600px) {
    .ct-two-col {
      grid-template-columns: 1fr;
    }
  }
</style>
