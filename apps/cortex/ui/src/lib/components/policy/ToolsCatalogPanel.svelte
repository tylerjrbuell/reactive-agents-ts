<script lang="ts">
  /**
   * Unified Tools & MCP Catalog panel shared across Chat Session Config, Lab Builder,
   * Saved Agents, and Beacon.
   *
   * - Displays truthful `N active · M lazy` counts (never misleading `155 reachable`).
   * - Offers a truthful `No tools (chat only)` action on chat surfaces (fixing the broken
   *   master Tools toggle under non-explicit postures).
   * - Distinguishes MCP `Mount eagerly` vs `Lazy (1-hop)` clearly.
   * - Collapses tool disclosure into a truthful 1-line summary bar under `Auto`.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import McpDisabledNote from "$lib/components/McpDisabledNote.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { availableMcpServers, disabledInUse } from "$lib/mcp-servers-view.js";
  import { toggleMcpServerAttached } from "$lib/tool-selection.js";
  import { disclosurePatch, unlistedTools } from "$lib/chat-quickbar.js";
  import {
    DISCLOSURE_CHOICES,
    FRAMEWORK_DEFAULT_SCHEMA_BUDGET,
    MIN_SCHEMA_BUDGET,
    disclosureLabel,
    disclosureOptionLabel,
    parseSchemaBudget,
    schemaBudgetOf,
    schemaBudgetPatch,
    type DisclosureChoice,
  } from "$lib/tool-disclosure.js";
  import {
    OPT_IN_TOOLS,
    noToolsChatOnlyPatch,
    resolveEffectivePolicyView,
    selectPosturePatch,
    type EffectivePolicyView,
    type PolicySurface,
  } from "$lib/effective-policy.js";
  import type { ToolCatalogSummary } from "$lib/tool-posture.js";
  import type { ToolPick } from "$lib/builder-tool-picks.js";
  import type { McpCatalogRow, PanelAgentConfig } from "$lib/components/agent-config/types.js";

  interface Props {
    config: PanelAgentConfig;
    surface?: PolicySurface;
    view?: EffectivePolicyView;
    tools?: readonly ToolPick[];
    mcpCatalog?: readonly McpCatalogRow[];
    catalogSummary?: ToolCatalogSummary | null;
    defaultDisclosureMode?: DisclosureChoice;
    onRefreshMcp?: () => void | Promise<void>;
    /** Called when user clicks "No tools (chat only)" or restores tools on chat surfaces. */
    onChatOnlyChange?: (chatOnly: boolean) => void;
    compact?: boolean;
  }

  let {
    config = $bindable(),
    surface = "chat",
    view: providedView,
    tools: availableTools = [],
    mcpCatalog = [],
    catalogSummary = null,
    defaultDisclosureMode,
    onRefreshMcp,
    onChatOnlyChange,
    compact = false,
  }: Props = $props();

  const availableServers = $derived(availableMcpServers([...mcpCatalog]));
  const skippedServers = $derived(disabledInUse([...mcpCatalog], config.mcpServerIds ?? []));
  const unlisted = $derived(
    unlistedTools(
      { tools: config.tools },
      {
        builtinTools: availableTools.map((t) => ({ name: t.id })),
        toolsets: {},
        mcpServers: availableServers.map((s) => ({ tools: s.tools.map((t) => t.toolName) })),
      },
    ).filter((n) => mcpCatalog.length > 0 || !n.includes("/")),
  );

  const effectiveView = $derived(
    providedView ??
      resolveEffectivePolicyView({
        surface,
        config,
        catalogSummary,
        mcpServers: availableServers.map((s) => ({
          serverId: s.serverId,
          name: s.name,
          enabled: s.enabled !== false,
          toolCount: s.tools.length,
        })),
        modelDisclosureDefault: defaultDisclosureMode,
      }),
  );

  const storedBudget = $derived(schemaBudgetOf(config.rawConfig));
  let budgetDraft = $state("");
  $effect(() => {
    budgetDraft = storedBudget === undefined ? "" : String(storedBudget);
  });
  const parsedBudget = $derived(parseSchemaBudget(budgetDraft));

  function handleDisclosureChange(val: string): void {
    const choice = DISCLOSURE_CHOICES.find((c): c is DisclosureChoice => c === val);
    config = {
      ...config,
      rawConfig: disclosurePatch({ rawConfig: config.rawConfig }, choice, defaultDisclosureMode).rawConfig,
    };
  }

  function handleBudgetInput(val: string): void {
    budgetDraft = val;
    const p = parseSchemaBudget(val);
    if (p.error === undefined) {
      config = { ...config, rawConfig: schemaBudgetPatch(config.rawConfig, p.value) };
    }
  }

  /** Auto and Answer for me take an opt-in tool on top of their core; any other pick is an explicit list. */
  const leanPosture = $derived(effectiveView.posture === "auto" || effectiveView.posture === "answer-for-me");
  const addsToPosture = (id: string): boolean => leanPosture && OPT_IN_TOOLS.includes(id);

  function toggleBuiltIn(id: string): void {
    const exists = config.tools.includes(id);
    const nextTools = exists ? config.tools.filter((t) => t !== id) : [...config.tools, id];
    const switchExplicit = effectiveView.tools.managedByPosture && !addsToPosture(id);
    config = switchExplicit
      ? { ...config, tools: nextTools, toolPosture: "explicit" }
      : { ...config, tools: nextTools };
  }

  function toggleEagerMcp(srv: McpCatalogRow): void {
    const patched = toggleMcpServerAttached(
      { tools: config.tools, mcpServerIds: config.mcpServerIds ?? [] },
      { serverId: srv.serverId, tools: srv.tools.map((t) => t.toolName) },
    );
    config = {
      ...config,
      tools: patched.tools,
      mcpServerIds: patched.mcpServerIds,
    };
  }

  function setChatOnly(): void {
    const patch = noToolsChatOnlyPatch();
    config = {
      ...config,
      toolPosture: patch.toolPosture,
      tools: patch.tools,
      mcpServerIds: patch.mcpServerIds,
      terminalTools: patch.terminalTools,
      additionalToolNames: patch.additionalToolNames,
    };
    onChatOnlyChange?.(true);
  }

  function restoreAutoTools(): void {
    const patch = selectPosturePatch("auto");
    config = {
      ...config,
      toolPosture: patch.toolPosture as PanelAgentConfig["toolPosture"],
    };
    onChatOnlyChange?.(false);
  }
</script>

<div class="tcp" class:compact data-testid="tools-catalog-panel">
  <div class="tcp-top">
    <div class="tcp-counts">
      <span data-testid="tools-counts-pill">
        <Badge tone={effectiveView.enableTools ? "io" : "neutral"} data>
          {effectiveView.tools.countsLabel}
        </Badge>
      </span>
      {#if effectiveView.tools.managedByPosture}
        <span class="tcp-scope-note">Managed by {effectiveView.postureLabel} posture</span>
      {:else if !effectiveView.enableTools}
        <span class="tcp-scope-note">Tools disabled for this session</span>
      {/if}
    </div>

    {#if surface === "chat"}
      {#if effectiveView.enableTools}
        <Button
          size="sm"
          variant="ghost"
          icon="ban"
          onclick={setChatOnly}
          data-testid="no-tools-chat-only-btn"
        >
          No tools (chat only)
        </Button>
      {:else}
        <Button
          size="sm"
          variant="primary"
          icon="shield"
          onclick={restoreAutoTools}
          data-testid="restore-auto-tools-btn"
        >
          Restore Auto tools
        </Button>
      {/if}
    {/if}
  </div>

  <!-- Collapsed 1-line truthful disclosure bar -->
  <details class="tcp-disclosure" data-testid="disclosure-bar">
    <summary class="tcp-disclosure-sum" data-testid="disclosure-summary-line">
      <Icon name="eye" size="sm" />
      <span class="tcp-disclosure-text">{effectiveView.disclosure.summaryLine}</span>
      <span class="tcp-disclosure-edit">Configure</span>
    </summary>
    <div class="tcp-disclosure-body">
      <div class="tcp-field">
        <label for="tcp-disclosure-mode" class="tcp-label">Disclosure mode</label>
        <Select
          id="tcp-disclosure-mode"
          value={effectiveView.disclosure.displayMode}
          onchange={handleDisclosureChange}
          options={DISCLOSURE_CHOICES.map((c) => ({
            value: c,
            label: disclosureOptionLabel(c, defaultDisclosureMode),
            description: disclosureLabel[c],
          }))}
        />
      </div>
      <div class="tcp-field">
        <label for="tcp-schema-budget" class="tcp-label">Schema budget (tokens)</label>
        <input
          id="tcp-schema-budget"
          type="text"
          inputmode="numeric"
          class="cx-control tcp-mono"
          placeholder={String(FRAMEWORK_DEFAULT_SCHEMA_BUDGET)}
          value={budgetDraft}
          disabled={effectiveView.disclosure.displayMode === "all"}
          aria-invalid={parsedBudget.error !== undefined}
          oninput={(e) => handleBudgetInput((e.currentTarget as HTMLInputElement).value)}
        />
        {#if parsedBudget.error}
          <span class="tcp-err" role="alert">{parsedBudget.error}</span>
        {:else}
          <span class="tcp-hint">Min {MIN_SCHEMA_BUDGET}; blank uses {FRAMEWORK_DEFAULT_SCHEMA_BUDGET}.</span>
        {/if}
      </div>
    </div>
  </details>

  <!-- MCP Servers: Mount eagerly vs Lazy (1-hop) -->
  <div class="tcp-section" data-testid="mcp-catalog-section">
    <div class="tcp-sec-head">
      <span class="tcp-label">MCP servers</span>
      {#if onRefreshMcp}
        <Button size="sm" variant="ghost" icon="retry" onclick={() => void onRefreshMcp()}>Refresh</Button>
      {/if}
    </div>
    {#if availableServers.length === 0}
      <p class="tcp-hint">No enabled MCP servers. Add servers in Lab · Tools.</p>
    {:else}
      <div class="tcp-mcp-list">
        {#each availableServers as srv (srv.serverId)}
          {@const eager = (config.mcpServerIds ?? []).includes(srv.serverId)}
          <div class="tcp-mcp-row" data-server={srv.serverId} data-testid="mcp-server-row-{srv.serverId}">
            <div class="tcp-mcp-info">
              <Icon name="server" size="sm" />
              <span class="tcp-mcp-name">{srv.name}</span>
              <span class="tcp-mcp-count">{srv.tools.length} {srv.tools.length === 1 ? "tool" : "tools"}</span>
            </div>
            <div class="tcp-mcp-actions">
              <span data-testid="mcp-mode-{srv.serverId}">
                <Badge tone={eager ? "accent" : "neutral"}>
                  {#if eager}
                    Mounted eagerly
                  {:else if effectiveView.tools.managedByPosture}
                    Lazy (1-hop)
                  {:else}
                    Not attached
                  {/if}
                </Badge>
              </span>
              <Button
                size="sm"
                variant={eager ? "default" : "ghost"}
                disabled={!effectiveView.enableTools}
                onclick={() => toggleEagerMcp(srv)}
                data-testid="mcp-toggle-{srv.serverId}"
              >
                {eager ? "Switch to Lazy" : "Mount eagerly"}
              </Button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
    <McpDisabledNote servers={skippedServers} onChanged={() => void onRefreshMcp?.()} />
  </div>

  <!-- Built-in tools & additional allowed tools -->
  <div class="tcp-section" class:dim={!effectiveView.enableTools}>
    <div class="tcp-sec-head">
      <span class="tcp-label">
        {effectiveView.tools.managedByPosture ? "Active core & custom picks" : "Built-in tools"}
      </span>
      {#if effectiveView.tools.managedByPosture}
        <span class="tcp-hint">
          {leanPosture
            ? "HTTP and price lookups add to this posture; any other pick switches to Explicit."
            : "Picking individual tools switches to Explicit posture."}
        </span>
      {/if}
    </div>
    {#if availableTools.length > 0}
      <div class="tcp-chips" role="group" aria-label="Built-in tools">
        {#each availableTools as tool (tool.id)}
          {@const inCore =
            effectiveView.tools.managedByPosture && effectiveView.tools.coreTools.includes(tool.id)}
          {@const selected = inCore || config.tools.includes(tool.id)}
          <button
            type="button"
            class="tcp-chip"
            class:selected
            class:core={inCore}
            aria-pressed={selected}
            disabled={!effectiveView.enableTools}
            use:tooltip={tool.tooltip}
            onclick={() => toggleBuiltIn(tool.id)}
          >
            <Icon name={tool.icon} size="sm" />
            <span>{tool.label}</span>
          </button>
        {/each}
      </div>
    {/if}

    {#if unlisted.length > 0}
      <div class="tcp-field">
        <span class="tcp-label">Also selected</span>
        <div class="tcp-chips" role="group" aria-label="Selected tools not in the lists">
          {#each unlisted as name (name)}
            <button type="button" class="tcp-chip selected" aria-pressed="true" use:tooltip={`Remove ${name}`} onclick={() => toggleBuiltIn(name)}>
              <Icon name="x" size="sm" />
              <span>{name}</span>
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <div class="tcp-field">
      <label for="tcp-additional-tools" class="tcp-label">Additional allowed tools</label>
      <input
        id="tcp-additional-tools"
        type="text"
        class="cx-control tcp-mono"
        placeholder="e.g. crypto-price, http-get, server/tool"
        disabled={!effectiveView.enableTools}
        bind:value={config.additionalToolNames}
      />
    </div>
  </div>
</div>

<style>
  .tcp {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .tcp-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tcp-counts {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .tcp-scope-note {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .tcp-disclosure {
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .tcp-disclosure-sum {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 10px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    cursor: pointer;
    list-style: none;
    user-select: none;
  }
  .tcp-disclosure-sum::-webkit-details-marker {
    display: none;
  }
  .tcp-disclosure-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tcp-disclosure-edit {
    color: var(--cortex-accent);
    font-weight: 500;
    flex-shrink: 0;
  }
  .tcp-disclosure-body {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    padding: 10px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    border-radius: 0 0 var(--cortex-r-ctl) var(--cortex-r-ctl);
  }
  .tcp-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .tcp-section.dim {
    opacity: 0.45;
    pointer-events: none;
  }
  .tcp-sec-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .tcp-label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .tcp-hint {
    margin: 0;
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .tcp-err {
    font-size: 11px;
    color: var(--cortex-bad);
  }
  .tcp-mcp-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
    max-height: 150px;
    overflow-y: auto;
  }
  .tcp-mcp-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .tcp-mcp-info {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .tcp-mcp-name {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text);
  }
  .tcp-mcp-count {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .tcp-mcp-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .tcp-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .tcp-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 8px;
    border-radius: var(--cortex-r-chip);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .tcp-chip:hover:not(:disabled) {
    border-color: var(--cortex-line-strong);
    color: var(--cortex-text);
  }
  .tcp-chip.selected {
    background: var(--cortex-accent-tint);
    border-color: color-mix(in srgb, var(--cortex-accent) 45%, var(--cortex-line));
    color: var(--cortex-accent);
    font-weight: 500;
  }
  .tcp-chip.core {
    background: var(--cortex-ok-tint);
    border-color: color-mix(in srgb, var(--cortex-ok) 35%, var(--cortex-line));
    color: var(--cortex-ok);
  }
  .tcp-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .tcp-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
  }
  @media (max-width: 680px) {
    .tcp-disclosure-body {
      grid-template-columns: 1fr;
    }
  }
</style>
