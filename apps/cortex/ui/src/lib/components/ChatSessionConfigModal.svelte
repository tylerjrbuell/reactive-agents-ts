<script lang="ts">
  /**
   * 5-Tab Zero-Scroll Chat Session Config Modal (Wave B2 — Item 342).
   *
   * Replaces the 16-section flat accordion in `ChatSessionList.svelte` with:
   * - Persistent `EffectivePolicyStrip` pinned directly under the title
   * - 5 focused tabs: `General` | `Permissions & Shell` | `Tools & MCP` | `Model & Loop` | `Trust & Judge (N)`
   * - `More ▾` overflow menu for advanced builder sections
   * - Zero modal vertical overflow/scroll at `1280x720` and `1440x900` across all 5 primary tabs
   */
  import { onMount, untrack } from "svelte";
  import { portal } from "$lib/actions/portal.js";
  import { clickOutside } from "$lib/actions/click-outside.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import EffectivePolicyStrip from "$lib/components/policy/EffectivePolicyStrip.svelte";
  import PostureControl from "$lib/components/policy/PostureControl.svelte";
  import WorkspaceShellCard from "$lib/components/policy/WorkspaceShellCard.svelte";
  import ToolsCatalogPanel from "$lib/components/policy/ToolsCatalogPanel.svelte";
  import TrustAndApprovalsPanel from "$lib/components/policy/TrustAndApprovalsPanel.svelte";
  import ConfigModalGeneralTab from "$lib/components/chat/ConfigModalGeneralTab.svelte";
  import ConfigModalModelTab from "$lib/components/chat/ConfigModalModelTab.svelte";
  import AgentConfigPanel from "$lib/components/AgentConfigPanel.svelte";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { settings } from "$lib/stores/settings.js";
  import { loadProviders, PROVIDER_FALLBACK, type ProviderOption } from "$lib/providers.js";
  import { fetchModelsForProvider, type UiModelOption } from "$lib/framework-models.js";
  import { seededModel } from "$lib/export-model.js";
  import { loadCapabilities, type CapabilityManifest } from "$lib/capabilities.js";
  import { builderToolPicks, shellPresetPicks, type CatalogToolRow, type ToolPick } from "$lib/builder-tool-picks.js";
  import { customToolsetPicks } from "$lib/custom-toolsets.js";
  import { fetchToolsets } from "$lib/tools-page-data.js";
  import { fetchToolCatalogSummary, type ToolCatalogSummary, type ToolPosture } from "$lib/tool-posture.js";
  import { disclosureDefaultOf } from "$lib/tool-disclosure.js";
  import { fetchTrustGrants, grantStatusOf, type TrustGrantWire } from "$lib/trust-rules.js";
  import { resolveEffectivePolicyView, selectPosturePatch } from "$lib/effective-policy.js";
  import type { McpCatalogRow, PanelAgentConfig } from "$lib/components/agent-config/types.js";

  export type ConfigModalTab =
    | "general"
    | "permissions"
    | "tools"
    | "model"
    | "trust"
    | `more:${string}`;

  const MORE_SECTIONS: readonly { readonly id: string; readonly label: string }[] = [
    { id: "persona", label: "Persona" },
    { id: "subagents", label: "Sub-agents" },
    { id: "skills", label: "Skills" },
    { id: "memory", label: "Memory" },
    { id: "guardrails", label: "Guardrails" },
    { id: "execution", label: "Execution & Budgets" },
    { id: "outputschema", label: "Output schema" },
    { id: "metatools", label: "Meta tools" },
    { id: "reliability", label: "Reliability" },
    { id: "observability", label: "Observability" },
    { id: "framework", label: "All framework options" },
  ];

  const STRATEGY_FALLBACK = [
    { value: "reactive", label: "ReAct" },
    { value: "plan-execute-reflect", label: "Plan–Execute–Reflect" },
    { value: "tree-of-thought", label: "Tree of Thought" },
    { value: "reflexion", label: "Reflexion" },
    { value: "adaptive", label: "Adaptive" },
  ];

  interface Props {
    open: boolean;
    mode: "create" | "edit";
    name?: string;
    config: PanelAgentConfig;
    autoName?: boolean;
    autoCompact?: boolean;
    enableTools?: boolean;
    selectedRunId?: string;
    fromAgentId?: string;
    runs?: readonly { runId: string; label: string }[];
    savedAgents?: readonly { agentId: string; name: string; config: Record<string, unknown> }[];
    busy?: boolean;
    initialTab?: ConfigModalTab;
    initialCatalogSummary?: ToolCatalogSummary | null;
    initialMcpCatalog?: readonly McpCatalogRow[];
    initialGrants?: readonly TrustGrantWire[];
    skipNetwork?: boolean;
    onRunChange?: (runId: string) => void | Promise<void>;
    onSnapshotAgent?: (agentId: string) => void;
    onChatOnlyChange?: (chatOnly: boolean) => void;
    onCancel: () => void;
    onSubmit: () => void | Promise<void>;
  }

  let {
    open,
    mode,
    name = $bindable(""),
    config = $bindable(),
    autoName = $bindable(true),
    autoCompact = $bindable(true),
    enableTools = true,
    selectedRunId = $bindable(""),
    fromAgentId = $bindable(""),
    runs = [],
    savedAgents = [],
    busy = false,
    initialTab = "general",
    initialCatalogSummary = null,
    initialMcpCatalog = [],
    initialGrants,
    skipNetwork = false,
    onRunChange,
    onSnapshotAgent,
    onChatOnlyChange,
    onCancel,
    onSubmit,
  }: Props = $props();

  let activeTab = $state<ConfigModalTab>(untrack(() => initialTab));
  let moreOpen = $state(false);
  let moreBtnWrap = $state<HTMLElement>();

  let providerList = $state<readonly ProviderOption[]>(PROVIDER_FALLBACK);
  let providerModels = $state<UiModelOption[]>([]);
  let modelsLoading = $state(false);
  let modelsError = $state<string | null>(null);
  let modelsLoadSeq = 0;

  let capManifest = $state<CapabilityManifest | null>(null);
  let availableTools = $state<ToolPick[]>([]);
  let shellPresets = $state<Record<string, string[]>>({});
  let mcpCatalog = $state<McpCatalogRow[]>(untrack(() => [...initialMcpCatalog]));
  let catalogSummary = $state<ToolCatalogSummary | null>(untrack(() => initialCatalogSummary));
  let activeGrantCount = $state<number>(
    untrack(() => (initialGrants ? initialGrants.filter((g) => grantStatusOf(g) === "active").length : 0)),
  );

  $effect(() => {
    if (open) {
      activeTab = initialTab;
      moreOpen = false;
    }
  });

  async function loadMcpCatalog(): Promise<void> {
    if (skipNetwork) return;
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/mcp-servers`);
      if (res.ok) mcpCatalog = (await res.json()) as McpCatalogRow[];
    } catch {
      /* best effort */
    }
  }

  async function loadModelsForProvider(p: string): Promise<void> {
    if (skipNetwork) return;
    const seq = ++modelsLoadSeq;
    const snapshotModel = untrack(() => config.model);
    modelsLoading = true;
    modelsError = null;
    const saved = await settings.ready();
    const { options, default: def, error } = await fetchModelsForProvider(
      p,
      p === "ollama" ? (saved.ollamaEndpoint ?? undefined) : undefined,
    );
    if (seq !== modelsLoadSeq) return;
    providerModels = options;
    modelsError = error ?? null;
    modelsLoading = false;
    if (options.length > 0 && !snapshotModel.trim()) {
      config = { ...config, model: seededModel({ options, default: def }) };
    }
  }

  $effect(() => {
    if (!open || skipNetwork) return;
    void loadModelsForProvider(config.provider);
  });

  onMount(() => {
    if (skipNetwork) return;
    void loadProviders().then((list) => { providerList = list; });
    void loadCapabilities().then((m) => (capManifest = m)).catch(() => undefined);
    void fetchToolCatalogSummary().then((sum) => { if (sum) catalogSummary = sum; });
    void loadMcpCatalog();
    void fetchTrustGrants({ includeExpired: false, includeRevoked: false }).then((res) => {
      if (res.ok) activeGrantCount = res.grants.filter((g) => grantStatusOf(g) === "active").length;
    });
    void (async () => {
      try {
        const [res, custom, presets] = await Promise.all([
          fetch(`${CORTEX_SERVER_URL}/api/tools/catalog`),
          fetchToolsets({ base: CORTEX_SERVER_URL }),
          fetch(`${CORTEX_SERVER_URL}/api/tools/shell-presets`)
            .then(async (r): Promise<Record<string, string[]>> => (r.ok ? ((await r.json()) as Record<string, string[]>) : {}))
            .catch((): Record<string, string[]> => ({})),
        ]);
        shellPresets = presets;
        if (res.ok) {
          availableTools = [
            ...builderToolPicks((await res.json()) as CatalogToolRow[]),
            ...shellPresetPicks(presets),
            ...customToolsetPicks(custom.ok ? custom.value : []),
          ];
        }
      } catch {
        /* best effort */
      }
    })();
  });

  const disclosureDefault = $derived(disclosureDefaultOf(providerModels, config.model.trim()));
  const strategies = $derived(
    capManifest ? capManifest.strategies.map((s) => ({ value: s.name, label: s.label })) : STRATEGY_FALLBACK,
  );
  const effectiveView = $derived(
    resolveEffectivePolicyView({
      surface: "chat",
      config: { ...config, enableTools },
      catalogSummary,
      mcpServers: mcpCatalog
        .filter((s) => s.enabled !== false)
        .map((s) => ({ serverId: s.serverId, name: s.name, enabled: true, toolCount: s.tools.length })),
      modelDisclosureDefault: disclosureDefault,
      activeGrantCount,
    }),
  );

  function handlePostureChange(next: ToolPosture): void {
    const patch = selectPosturePatch(next);
    config = { ...config, toolPosture: next };
    if (patch.enableTools === true) onChatOnlyChange?.(false);
  }

  const activeMoreSection = $derived(activeTab.startsWith("more:") ? activeTab.slice(5) : null);
  const activeMoreLabel = $derived(MORE_SECTIONS.find((s) => s.id === activeMoreSection)?.label ?? "More");

  function handleKeydown(e: KeyboardEvent): void {
    if (open && e.key === "Escape") {
      if (moreOpen) moreOpen = false;
      else onCancel();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div
    use:portal={typeof document !== "undefined" ? document.body : undefined}
    class="ccm-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={mode === "create" ? "New chat session config" : "Edit chat session config"}
    data-testid="chat-session-config-modal"
  >
    <button type="button" class="ccm-scrim" onclick={onCancel} aria-label="Close dialog"></button>

    <div class="ccm-dialog" data-testid="chat-config-dialog">
      <header class="ccm-header">
        <div class="ccm-title-row">
          <h3 class="ccm-title">{mode === "create" ? "New chat" : "Chat settings"}</h3>
          <IconButton icon="x" size="sm" label="Close" onclick={onCancel} />
        </div>
        <EffectivePolicyStrip view={effectiveView} compact testId="chat-config-policy-strip" />
      </header>

      <div class="ccm-tabs-bar" role="tablist" aria-label="Chat configuration sections">
        <button type="button" role="tab" aria-selected={activeTab === "general"} class="ccm-tab" class:active={activeTab === "general"} onclick={() => (activeTab = "general")} data-testid="config-tab-general">General</button>
        <button type="button" role="tab" aria-selected={activeTab === "permissions"} class="ccm-tab" class:active={activeTab === "permissions"} onclick={() => (activeTab = "permissions")} data-testid="config-tab-permissions">Permissions &amp; Shell</button>
        <button type="button" role="tab" aria-selected={activeTab === "tools"} class="ccm-tab" class:active={activeTab === "tools"} onclick={() => (activeTab = "tools")} data-testid="config-tab-tools">Tools &amp; MCP</button>
        <button type="button" role="tab" aria-selected={activeTab === "model"} class="ccm-tab" class:active={activeTab === "model"} onclick={() => (activeTab = "model")} data-testid="config-tab-model">Model &amp; Loop</button>
        <button type="button" role="tab" aria-selected={activeTab === "trust"} class="ccm-tab" class:active={activeTab === "trust"} onclick={() => (activeTab = "trust")} data-testid="config-tab-trust">Trust &amp; Judge ({activeGrantCount})</button>

        <div class="ccm-more-wrap" bind:this={moreBtnWrap}>
          <button type="button" class="ccm-tab ccm-more-btn" class:active={activeMoreSection !== null} aria-haspopup="menu" aria-expanded={moreOpen} onclick={() => (moreOpen = !moreOpen)} data-testid="config-modal-more-btn">
            <span>{activeMoreSection ? activeMoreLabel : "More"}</span>
            <Icon name="down" size="sm" />
          </button>
          {#if moreOpen}
            <div class="ccm-more-menu" role="menu" data-testid="config-modal-more-menu" use:clickOutside={{ onclose: () => (moreOpen = false), ignore: [moreBtnWrap] }}>
              {#each MORE_SECTIONS as sec (sec.id)}
                <button type="button" role="menuitem" class="ccm-more-item" class:active={activeMoreSection === sec.id} onclick={() => { activeTab = `more:${sec.id}`; moreOpen = false; }}>{sec.label}</button>
              {/each}
            </div>
          {/if}
        </div>
      </div>

      <div class="ccm-body" data-testid="chat-config-body">
        {#if activeTab === "general"}
          <ConfigModalGeneralTab
            {mode}
            bind:name
            bind:config
            bind:autoName
            bind:selectedRunId
            bind:fromAgentId
            {runs}
            {savedAgents}
            {providerList}
            {providerModels}
            {modelsLoading}
            {modelsError}
            {onRunChange}
            {onSnapshotAgent}
          />
        {:else if activeTab === "permissions"}
          <div class="ccm-pane" data-testid="config-pane-permissions">
            <PostureControl value={effectiveView.posture} surface="chat" view={effectiveView} onchange={handlePostureChange} testId="chat-modal-posture" />
            <WorkspaceShellCard bind:config surface="chat" view={effectiveView} {shellPresets} compact />
          </div>
        {:else if activeTab === "tools"}
          <div class="ccm-pane" data-testid="config-pane-tools">
            <ToolsCatalogPanel bind:config surface="chat" view={effectiveView} tools={availableTools} {mcpCatalog} {catalogSummary} defaultDisclosureMode={disclosureDefault} onRefreshMcp={loadMcpCatalog} {onChatOnlyChange} compact />
          </div>
        {:else if activeTab === "model"}
          <ConfigModalModelTab bind:config bind:autoCompact {strategies} />
        {:else if activeTab === "trust"}
          <div class="ccm-pane" data-testid="config-pane-trust">
            <TrustAndApprovalsPanel bind:config surface="chat" view={effectiveView} {initialGrants} skipTrustLoad={skipNetwork} compact />
          </div>
        {:else if activeMoreSection}
          <div class="ccm-pane" data-testid="config-pane-more">
            <AgentConfigPanel bind:config surface="chat" navSection={activeMoreSection} />
          </div>
        {/if}
      </div>

      <footer class="ccm-footer" data-testid="chat-config-footer">
        <Button variant="ghost" onclick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={busy} onclick={() => void onSubmit()} data-testid="chat-config-submit">
          {mode === "create" ? (busy ? "Creating…" : "Create chat") : "Save"}
        </Button>
      </footer>
    </div>
  </div>
{/if}

<style>
  .ccm-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgb(var(--cortex-canvas-rgb) / 0.72); backdrop-filter: blur(4px); }
  .ccm-scrim { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: transparent; cursor: default; }
  .ccm-dialog { position: relative; z-index: 10; width: min(880px, calc(100vw - 32px)); max-height: min(676px, calc(100vh - 32px)); display: flex; flex-direction: column; overflow: hidden; border-radius: var(--cortex-r-panel); border: 1px solid var(--cortex-line-strong); background: var(--cortex-surface-1); box-shadow: var(--cortex-shadow-pop); }
  .ccm-header { display: flex; flex-direction: column; gap: 8px; padding: 14px 18px 10px; border-bottom: 1px solid var(--cortex-line); flex-shrink: 0; }
  .ccm-title-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .ccm-title { margin: 0; font-size: 16px; font-weight: 600; color: var(--cortex-text); }
  .ccm-tabs-bar { display: flex; align-items: center; gap: 2px; padding: 0 14px; border-bottom: 1px solid var(--cortex-line); background: var(--cortex-surface-1); flex-shrink: 0; }
  .ccm-tab { display: inline-flex; align-items: center; gap: 5px; height: 36px; padding: 0 11px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--cortex-text-2); font: inherit; font-size: var(--cortex-t-xs); font-weight: 500; white-space: nowrap; cursor: pointer; transition: color var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease; }
  .ccm-tab:hover { color: var(--cortex-text); }
  .ccm-tab.active { color: var(--cortex-text); border-bottom-color: var(--cortex-accent); }
  .ccm-tab:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: -2px; }
  .ccm-more-wrap { position: relative; margin-left: auto; }
  .ccm-more-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 30; min-width: 190px; padding: 4px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line-strong); background: var(--cortex-surface-1); box-shadow: var(--cortex-shadow-pop); display: flex; flex-direction: column; gap: 1px; }
  .ccm-more-item { display: flex; align-items: center; padding: 6px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--cortex-text-2); font: inherit; font-size: var(--cortex-t-xs); text-align: left; cursor: pointer; }
  .ccm-more-item:hover, .ccm-more-item.active { background: var(--cortex-surface-2); color: var(--cortex-text); }
  .ccm-body { flex: 1; min-height: 0; padding: 14px 18px; overflow-y: auto; }
  .ccm-pane { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .ccm-footer { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding: 10px 18px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-1); flex-shrink: 0; }
</style>
