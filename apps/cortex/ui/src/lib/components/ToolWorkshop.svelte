<script lang="ts">
  /**
   * Lab > Tools: three sub-tabs. Servers (MCP servers: status, tools, options, credentials),
   * Custom tools (the Lab's own) and Catalog and test (every tool an agent can get, with a panel
   * to call it). This shell only loads the two shared lists and switches tabs; each tab owns its
   * state (`components/tools/`), every call is in `lib/tools-page-data.ts`.
   */
  import { onMount } from "svelte";
  import Tabs from "$lib/components/kit/Tabs.svelte";
  import CatalogTab from "$lib/components/tools/CatalogTab.svelte";
  import ConnectorGallery from "$lib/components/tools/ConnectorGallery.svelte";
  import CustomToolsTab from "$lib/components/tools/CustomToolsTab.svelte";
  import ServersTab from "$lib/components/tools/ServersTab.svelte";
  import ToolsetsTab from "$lib/components/tools/ToolsetsTab.svelte";
  import { fetchConnectorGallery } from "$lib/connector-gallery.js";
  import { fetchCatalog, fetchServers, fetchToolsets, type ApiCtx } from "$lib/tools-page-data.js";
  import type { CustomToolset } from "$lib/custom-toolsets.js";
  import { tabId, tabPanelId } from "$lib/tablist.js";
  import { customToolsOf, TOOLS_TABS, toolsTabCounts, type ToolsTab } from "$lib/tools-tabs.js";
  import type { CatalogEntry, McpListRow } from "$lib/tool-workshop.js";

  interface Props {
    serverUrl: string;
  }
  const { serverUrl }: Props = $props();

  const ctx: ApiCtx = $derived({ base: serverUrl });
  let tab = $state<ToolsTab>("servers");
  let servers = $state<McpListRow[]>([]);
  let catalog = $state<CatalogEntry[]>([]);
  let toolsets = $state<CustomToolset[]>([]);
  let connectorCount = $state(8);
  let loading = $state(true);

  async function reload() {
    const [s, c, ts, cg] = await Promise.all([
      fetchServers(ctx),
      fetchCatalog(ctx),
      fetchToolsets(ctx),
      fetchConnectorGallery(ctx.base).catch(() => null),
    ]);
    servers = s.ok ? s.value : [];
    catalog = c.ok ? c.value : [];
    toolsets = ts.ok ? ts.value : [];
    if (cg) connectorCount = cg.connectors.length;
    loading = false;
  }

  const items = $derived(toolsTabCounts(TOOLS_TABS, { servers: servers.length, connectors: connectorCount, custom: customToolsOf(catalog).length, toolsets: toolsets.length, catalog: catalog.length }, loading));

  onMount(() => void reload());
</script>

<div class="tw">
  <Tabs {items} bind:value={tab} label="Tools sections" idBase="tw" />
  <div class="tw-panel" role="tabpanel" id={tabPanelId("tw", tab)} aria-labelledby={tabId("tw", tab)}>
    {#if tab === "servers"}
      <ServersTab {ctx} {servers} {loading} onChanged={reload} />
    {:else if tab === "connectors"}
      <ConnectorGallery
        {ctx}
        onChanged={reload}
        onOpenServer={() => { tab = "servers"; }}
      />
    {:else if tab === "custom"}
      <CustomToolsTab {ctx} {catalog} {loading} onChanged={reload} />
    {:else if tab === "toolsets"}
      <ToolsetsTab {ctx} {toolsets} {servers} {loading} onChanged={reload} />
    {:else}
      <CatalogTab {ctx} {catalog} {loading} onChanged={reload} />
    {/if}
  </div>
</div>

<style>
  .tw { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: 8px 32px 24px; overflow-y: auto; }
  .tw-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; }
</style>
