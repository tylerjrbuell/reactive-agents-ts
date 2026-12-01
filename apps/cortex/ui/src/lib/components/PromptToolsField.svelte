<script lang="ts">
  /**
   * The prompt editor's "Tools this prompt brings" picker. Same vocabulary and catalog as the chat
   * quick bar (toolsets, built-in tools, MCP servers; `chat-quickbar-data.ts`), so a pick here
   * lands in an agent config exactly as a pick there does (`prompt-attachments.ts`).
   */
  import { onMount } from "svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import McpToolPicker from "$lib/components/McpToolPicker.svelte";
  import type { AttachServer } from "$lib/mcp-attach.js";
  import { EMPTY_CATALOG, loadQuickbarCatalog, type QuickbarCatalog } from "$lib/chat-quickbar-data.js";
  import { toolsetChoice, unlistedTools } from "$lib/chat-quickbar.js";
  import { customToolsetNames } from "$lib/custom-toolsets.js";
  import { toggleAttachedServer, toggleAttachedTools, type PromptAttachments } from "$lib/prompt-attachments.js";

  interface Props {
    value: PromptAttachments;
    /** DOM id prefix, so a page with two editors stays valid. */
    id?: string;
    /** Heading; the prompt editor's by default. */
    label?: string;
    /** One line under the heading. */
    hint?: string;
    /** Offer the user's custom toolsets. The toolset editor turns this off: toolsets do not nest. */
    allowCustom?: boolean;
  }
  let {
    value = $bindable(),
    id = "pt",
    label = "Tools this prompt brings",
    hint = "Picking the prompt adds these to the agent's tools; it never removes the ones already selected.",
    allowCustom = true,
  }: Props = $props();

  let catalog = $state<QuickbarCatalog>(EMPTY_CATALOG);
  let loaded = $state(false);
  onMount(() => {
    void loadQuickbarCatalog().then((c) => {
      catalog = c;
      loaded = true;
    });
  });

  const attachServers = $derived<AttachServer[]>(
    catalog.mcpServers.map((s) => ({
      serverId: s.serverId,
      name: s.name,
      tools: s.details ?? s.tools.map((toolName) => ({ toolName })),
      ...(s.config ? { config: s.config } : {}),
    })),
  );
  const offTools = $derived(new Set((catalog.disabledMcpServers ?? []).flatMap((s) => s.tools)));
  const customNames = $derived(customToolsetNames(catalog));
  // A toolset cannot contain another custom toolset (they do not nest), so the toolset editor hides them.
  const toolsets = $derived(
    Object.entries(catalog.toolsets)
      .filter(([alias]) => allowCustom || !customNames.has(alias))
      .map(([alias, members]) => ({ alias, choice: toolsetChoice(alias, members, catalog.shellPresets, value.tools, customNames) })),
  );
  // An attached name no list offers (a removed or switched-off server's tool, an imported name) stays visible and removable.
  const unlisted = $derived(unlistedTools({ tools: value.tools }, catalog));
  const unknownServers = $derived(value.mcpServerIds.filter((s) => !catalog.mcpServers.some((m) => m.serverId === s)));
</script>

<div class="ptf" role="group" aria-labelledby="{id}-label">
  <span class="lbl" id="{id}-label">{label}</span>
  <p class="hint">{hint}</p>
  {#if !loaded}
    <p class="hint">Loading tools…</p>
  {:else}
    {#if toolsets.length > 0}
      <div class="row" role="group" aria-label="Toolsets">
        {#each toolsets as { alias, choice } (alias)}
          <Chip on={choice.active} icon="tool" title={choice.detail} onclick={() => (value = toggleAttachedTools(value, choice.tokens))}>{alias}</Chip>
        {/each}
      </div>
    {/if}
    {#if catalog.builtinTools.length > 0}
      <div class="row" role="group" aria-label="Built-in tools">
        {#each catalog.builtinTools as t (t.name)}
          <Chip data on={value.tools.includes(t.name)} onclick={() => (value = toggleAttachedTools(value, [t.name]))}>{t.label}</Chip>
        {/each}
      </div>
    {/if}
    {#if catalog.mcpServers.length > 0}
      <!-- The shared picker: whole server or individual tools (`server/tool`), searchable. -->
      <McpToolPicker bind:value servers={attachServers} id="{id}-mcp" />
    {/if}
    {#if unlisted.length > 0 || unknownServers.length > 0}
      <div class="row" role="group" aria-label="Attached, not in the lists">
        {#each unlisted as name (name)}
          <Chip data on icon="x" title={offTools.has(name) ? `${name} is on a switched-off server: kept here, unavailable until it is enabled. Click to remove.` : `Remove ${name}`} onclick={() => (value = toggleAttachedTools(value, [name]))}>{name}{offTools.has(name) ? " (unavailable)" : ""}</Chip>
        {/each}
        {#each unknownServers as sid (sid)}
          <Chip data on icon="x" title="Remove this server (it is switched off or gone)" onclick={() => (value = toggleAttachedServer(value, sid))}>{sid}</Chip>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<style>
  .ptf { display: grid; gap: 6px; }
  .lbl { font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .row { display: flex; flex-wrap: wrap; gap: 6px; }
</style>
