<script lang="ts">
  /**
   * Unified Tools section for Lab Builder, Saved Agents, and Beacon (`surface="desk"` default).
   * Composes the 5 shared policy components (`EffectivePolicyStrip`, `PostureControl`,
   * `WorkspaceShellCard`, `ToolsCatalogPanel`, `TrustAndApprovalsPanel`) over the single
   * `resolveEffectivePolicyView` truth resolver — zero duplicate posture prose, zero
   * inaccurate Lab lean-core copy, and zero yellow host-shell warnings under Auto.
   */
  import { onMount } from "svelte";
  import ConfigSection from "../ConfigSection.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import EffectivePolicyStrip from "$lib/components/policy/EffectivePolicyStrip.svelte";
  import PostureControl from "$lib/components/policy/PostureControl.svelte";
  import WorkspaceShellCard from "$lib/components/policy/WorkspaceShellCard.svelte";
  import ToolsCatalogPanel from "$lib/components/policy/ToolsCatalogPanel.svelte";
  import TrustAndApprovalsPanel from "$lib/components/policy/TrustAndApprovalsPanel.svelte";
  import WebSearchProvidersField from "$lib/components/WebSearchProvidersField.svelte";
  import { disclosureDefaultOf, schemaBudgetOf } from "$lib/tool-disclosure.js";
  import { fetchToolCatalogSummary, type ToolCatalogSummary, type ToolPosture } from "$lib/tool-posture.js";
  import {
    resolveEffectivePolicyView,
    selectPosturePatch,
    type PolicySurface,
  } from "$lib/effective-policy.js";
  import type { UiModelOption } from "$lib/framework-models.js";
  import type { ToolPick } from "$lib/builder-tool-picks.js";
  import type { McpCatalogRow, PanelAgentConfig } from "../types.js";

  interface Props {
    config: PanelAgentConfig;
    surface?: PolicySurface;
    open: boolean;
    onToggle: () => void;
    toolsToggle?: { enabled: boolean; auto: boolean; onChange: (enabled: boolean) => void };
    tools: ToolPick[];
    shellPresets: Record<string, string[]>;
    mcpCatalog: McpCatalogRow[];
    loadMcpCatalog: () => void | Promise<void>;
    splitShell?: boolean;
    onShowSection?: (sectionId: string) => void;
    providerModels?: UiModelOption[];
  }
  let {
    config = $bindable(),
    surface,
    open,
    onToggle,
    toolsToggle,
    tools: AVAILABLE_TOOLS,
    shellPresets,
    mcpCatalog,
    loadMcpCatalog,
    splitShell = false,
    onShowSection,
    providerModels = [],
  }: Props = $props();

  const resolvedSurface = $derived<PolicySurface>(surface ?? (toolsToggle ? "chat" : "desk"));
  let catalogSummary = $state<ToolCatalogSummary | null>(null);
  onMount(() => {
    void fetchToolCatalogSummary().then((sum) => {
      if (sum) catalogSummary = sum;
    });
  });

  const disclosureDefault = $derived(disclosureDefaultOf(providerModels, config.model.trim()));
  const view = $derived(
    resolveEffectivePolicyView({
      surface: resolvedSurface,
      config: {
        ...config,
        ...(toolsToggle ? { enableTools: toolsToggle.enabled } : {}),
      },
      catalogSummary,
      mcpServers: mcpCatalog
        .filter((s) => s.enabled !== false)
        .map((s) => ({
          serverId: s.serverId,
          name: s.name,
          enabled: true,
          toolCount: s.tools.length,
        })),
      modelDisclosureDefault: disclosureDefault,
    }),
  );

  function handlePostureChange(next: ToolPosture): void {
    const patch = selectPosturePatch(next);
    config = { ...config, toolPosture: next };
    if (patch.enableTools === true) toolsToggle?.onChange(true);
  }
</script>

<ConfigSection id="tools" icon="tool" title="Tools" {open} {onToggle}>
  {#snippet head()}
    <Badge tone={!view.enableTools ? "neutral" : "io"}>{view.tools.countsLabel}</Badge>
    {#if view.disclosure.explicitOverride !== undefined}
      <Badge tone="neutral">Disclosure: {view.disclosure.explicitOverride}</Badge>
    {/if}
    {#if schemaBudgetOf(config.rawConfig) !== undefined}
      <Badge tone="neutral" data>Schema budget: {schemaBudgetOf(config.rawConfig)}</Badge>
    {/if}
  {/snippet}

  <div class="acp-stack">
    <EffectivePolicyStrip {view} compact testId="tools-section-policy-strip" />

    <PostureControl
      value={view.posture}
      surface={resolvedSurface}
      {view}
      onchange={handlePostureChange}
      testId="tools-section-posture"
    />

    {#if !splitShell}
      <WorkspaceShellCard bind:config surface={resolvedSurface} {view} {shellPresets} />
    {/if}

    <ToolsCatalogPanel
      bind:config
      surface={resolvedSurface}
      {view}
      tools={AVAILABLE_TOOLS}
      {mcpCatalog}
      {catalogSummary}
      defaultDisclosureMode={disclosureDefault}
      onRefreshMcp={loadMcpCatalog}
      onChatOnlyChange={(chatOnly) => toolsToggle?.onChange(!chatOnly)}
    />

    <WebSearchProvidersField bind:rawConfig={config.rawConfig} />

    <TrustAndApprovalsPanel
      bind:config
      surface={resolvedSurface}
      {view}
      hideTrustRules={resolvedSurface === "desk"}
    />

    <p class="acp-hint" data-testid="approval-durable-note">
      With durable execution on (the default) a run that needs your approval pauses and waits for your answer, even across a restart. Turn it off under
      {#if onShowSection}<button type="button" class="acp-linkbtn" onclick={() => onShowSection("execution")}>Execution</button>{:else}Execution{/if} to make it wait live in the chat instead.
    </p>
  </div>
</ConfigSection>
