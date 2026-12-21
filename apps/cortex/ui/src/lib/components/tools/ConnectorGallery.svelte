<script lang="ts">
  /**
   * Curated Connector Gallery (`Lab > Tools > Connectors`).
   *
   * Backed exclusively by the single shared `GET /api/connectors` endpoint and
   * existing `/api/mcp-servers` save, enable, test, and OAuth flows.
   * Zero native `<select>`, zero native `title=` attributes, zero raw secrets.
   */
  import { untrack } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { toast } from "$lib/stores/toast-store.js";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import ConnectorCard from "$lib/components/tools/ConnectorCard.svelte";
  import ServerForm from "$lib/components/tools/ServerForm.svelte";
  import {
    CATEGORY_LABELS,
    fetchConnectorGallery,
    filterConnectors,
    presetToMcpDraft,
    summarizeGalleryCounts,
    transportBadgeLabel,
    type ConnectorCategory,
    type ConnectorGalleryItem,
  } from "$lib/connector-gallery.js";
  import {
    refreshServerTools,
    saveServer,
    setServerEnabled,
    testServer,
    type ApiCtx,
  } from "$lib/tools-page-data.js";
  import {
    EMPTY_MCP_DRAFT,
    buildMcpPayload,
    mcpDraftJsonError,
    type McpDraft,
  } from "$lib/tool-workshop.js";

  interface Props {
    ctx: ApiCtx;
    /** Reload parent servers/catalog after adding, enabling, or testing a connector. */
    onChanged: () => void | Promise<void>;
    /** Switch to the Servers sub-tab (optionally focusing a configured server). */
    onOpenServer?: (serverId: string) => void;
  }
  const { ctx, onChanged, onOpenServer }: Props = $props();

  let items = $state<readonly ConnectorGalleryItem[]>([]);
  let categories = $state<readonly ConnectorCategory[]>([
    "engineering",
    "communication",
    "knowledge",
    "automation",
    "analytics",
  ]);
  let loading = $state(true);
  let loadError = $state("");

  let search = $state("");
  let activeCategory = $state<ConnectorCategory | "all">("all");
  let dockerOnly = $state(false);

  let configuringPreset = $state<ConnectorGalleryItem | null>(null);
  let configureUseDocker = $state(false);
  let draft = $state<McpDraft>({ ...EMPTY_MCP_DRAFT });
  let saving = $state(false);
  let busyId = $state<string | null>(null);

  const filtered = $derived(
    filterConnectors(items, { search, category: activeCategory, dockerOnly }),
  );
  const summary = $derived(summarizeGalleryCounts(items));

  async function reloadGallery(signal?: AbortSignal): Promise<void> {
    loading = items.length === 0;
    loadError = "";
    try {
      const res = await fetchConnectorGallery(ctx.base, fetch, signal);
      if (signal?.aborted) return;
      items = res.connectors;
      if (res.categories.length > 0) categories = res.categories;
    } catch (err) {
      if (signal?.aborted) return;
      loadError = err instanceof Error ? err.message : "Could not load connector gallery.";
    } finally {
      if (!signal?.aborted) loading = false;
    }
  }

  $effect(() => {
    const base = ctx.base;
    void base;
    const ctrl = new AbortController();
    untrack(() => void reloadGallery(ctrl.signal));
    return () => ctrl.abort();
  });

  function openAddPreset(item: ConnectorGalleryItem, preferDocker?: boolean): void {
    const useDocker = preferDocker ?? item.recommendedTransport === "docker";
    configuringPreset = item;
    configureUseDocker = useDocker && Boolean(item.dockerDraft);
    draft = presetToMcpDraft(item, { useDocker: configureUseDocker });
  }

  function switchDraftTransport(useDocker: boolean): void {
    if (!configuringPreset) return;
    configureUseDocker = useDocker;
    draft = presetToMcpDraft(configuringPreset, { useDocker });
  }

  function closeConfigure(): void {
    configuringPreset = null;
  }

  async function saveConfiguredPreset(): Promise<void> {
    if (!draft.name.trim()) return void toast.warning("Give the connector a server name");
    const jsonErr = mcpDraftJsonError(draft);
    if (jsonErr) return void toast.error("Invalid JSON", jsonErr);
    saving = true;
    const saved = await saveServer(ctx, buildMcpPayload(draft));
    saving = false;
    if (!saved.ok) return void toast.error("Could not add connector", saved.error);
    toast.success(`${draft.name.trim()} added`, "Probing tools in the background.");
    const newId = saved.value;
    closeConfigure();
    await onChanged();
    await reloadGallery();
    if (newId) {
      void refreshServerTools(ctx, newId).then(async () => {
        await onChanged();
        await reloadGallery();
      });
    }
  }

  async function enableAndConnect(item: ConnectorGalleryItem): Promise<void> {
    if (!item.configuredServerId || busyId !== null) return;
    busyId = item.id;
    const en = await setServerEnabled(ctx, item.configuredServerId, true);
    if (!en.ok) {
      busyId = null;
      toast.error("Could not enable connector", en.error);
      return;
    }
    const probe = await testServer(ctx, item.configuredServerId);
    busyId = null;
    if (probe.ok && probe.value.ok) {
      toast.success(`${item.name} connected`, `${probe.value.toolCount ?? 0} tools ready.`);
    } else {
      const msg = probe.ok ? (!probe.value.ok ? probe.value.error : "Probe failed") : probe.error;
      toast.warning(`${item.name} enabled, connection check failed`, msg);
    }
    await onChanged();
    await reloadGallery();
  }

  async function probeConnector(item: ConnectorGalleryItem): Promise<void> {
    if (!item.configuredServerId || busyId !== null) return;
    busyId = item.id;
    const probe = await testServer(ctx, item.configuredServerId);
    busyId = null;
    if (probe.ok && probe.value.ok) {
      toast.success(`${item.name} reachable`, `${probe.value.toolCount ?? 0} tools available.`);
    } else {
      const msg = probe.ok ? (!probe.value.ok ? probe.value.error : "Probe failed") : probe.error;
      toast.warning(`${item.name} probe failed`, msg);
    }
    await onChanged();
    await reloadGallery();
  }

  async function copyWebhookPath(path: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(path);
      toast.success("Webhook path copied", path);
    } catch {
      toast.warning("Copy unavailable", path);
    }
  }
</script>

<div class="cg-root" data-testid="connector-gallery">
  <div class="cg-toolbar">
    <div class="cg-search-wrap">
      <label class="sr-only" for="cg-search">Search connectors</label>
      <input
        id="cg-search"
        type="search"
        class="cx-control cg-search"
        bind:value={search}
        placeholder="Search connectors, Docker images, or webhook events…"
        data-testid="cg-search-input"
      />
    </div>

    <div class="cg-filters" role="group" aria-label="Filter connectors by category">
      <button
        type="button"
        class="cg-pill"
        class:active={activeCategory === "all"}
        aria-pressed={activeCategory === "all"}
        onclick={() => { activeCategory = "all"; }}
        data-testid="cg-cat-all"
      >
        {CATEGORY_LABELS.all}
      </button>
      {#each categories as cat (cat)}
        <button
          type="button"
          class="cg-pill"
          class:active={activeCategory === cat}
          aria-pressed={activeCategory === cat}
          onclick={() => { activeCategory = cat; }}
          data-testid="cg-cat-{cat}"
        >
          {CATEGORY_LABELS[cat]}
        </button>
      {/each}

      <button
        type="button"
        class="cg-pill cg-pill-docker"
        class:active={dockerOnly}
        aria-pressed={dockerOnly}
        onclick={() => { dockerOnly = !dockerOnly; }}
        use:tooltip={"Show connectors with Docker MCP registry images"}
        data-testid="cg-filter-docker"
      >
        <Icon name="server" size="sm" />
        <span>Docker ({summary.dockerCount})</span>
      </button>
    </div>

    <span class="cg-summary" data-testid="cg-summary">{summary.label}</span>
  </div>

  {#if configuringPreset}
    <div class="cg-config-wrap" data-testid="cg-configure-panel">
      <Panel title="Add {configuringPreset.name} connector">
        {#snippet actions()}
          {#if configuringPreset && configuringPreset.dockerDraft && configuringPreset.defaultDraft.command !== "docker"}
            <div class="cg-mode-switch" role="group" aria-label="Connector transport template">
              <button
                type="button"
                class="cg-pill"
                class:active={!configureUseDocker}
                onclick={() => switchDraftTransport(false)}
              >
                {transportBadgeLabel(configuringPreset.recommendedTransport)}
              </button>
              <button
                type="button"
                class="cg-pill"
                class:active={configureUseDocker}
                onclick={() => switchDraftTransport(true)}
              >
                Docker image
              </button>
            </div>
          {/if}
          <IconButton icon="x" label="Close" onclick={closeConfigure} />
        {/snippet}

        {#if configuringPreset.dockerImage && configureUseDocker}
          <p class="cg-config-note">
            Runs isolated container <code class="cg-mono">{configuringPreset.dockerImage}</code> via MCP transport auto-detection. Stopping or deleting removes the container cleanly.
          </p>
        {:else if configuringPreset.oauthSupported}
          <p class="cg-config-note">
            Supports OAuth 2.1 sign-in. Save the server here, then use Sign in from the Servers tab to authenticate in your browser.
          </p>
        {/if}

        <ServerForm
          bind:draft
          editing={false}
          {saving}
          onSave={saveConfiguredPreset}
          onCancel={closeConfigure}
        />
      </Panel>
    </div>
  {/if}

  {#if loadError}
    <EmptyState icon="alert" title="Could not load connectors" description={loadError}>
      {#snippet actions()}
        <Button size="sm" variant="primary" onclick={() => void reloadGallery()}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading}
    <div class="cg-grid" aria-busy="true">
      {#each [1, 2, 3, 4] as n (n)}
        <div class="cg-skeleton" aria-hidden="true"></div>
      {/each}
    </div>
  {:else if filtered.length === 0}
    <EmptyState
      icon="search"
      title="No matching connectors"
      description="Clear the search query or category filter to view all curated MCP connectors."
    >
      {#snippet actions()}
        <Button
          size="sm"
          variant="ghost"
          onclick={() => {
            search = "";
            activeCategory = "all";
            dockerOnly = false;
          }}
        >
          Reset filters
        </Button>
      {/snippet}
    </EmptyState>
  {:else}
    <div class="cg-grid" data-testid="cg-grid">
      {#each filtered as item (item.id)}
        <ConnectorCard
          {item}
          busy={busyId === item.id}
          onAdd={(preferDocker) => openAddPreset(item, preferDocker)}
          onEnable={() => void enableAndConnect(item)}
          onProbe={() => void probeConnector(item)}
          onCopyWebhookPath={(p) => void copyWebhookPath(p)}
          {onOpenServer}
        />
      {/each}
    </div>
  {/if}
</div>

<style>
  .cg-root { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .cg-toolbar {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel); background: var(--cortex-surface-1);
  }
  .cg-search-wrap { flex: 1 1 240px; min-width: 180px; }
  .cg-search { width: 100%; box-sizing: border-box; }
  .cg-filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .cg-pill {
    display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 10px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2); color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs); font-weight: 500; cursor: pointer;
    transition: background var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .cg-pill:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .cg-pill.active {
    background: var(--cortex-accent-soft, rgba(124, 140, 255, 0.14));
    border-color: var(--cortex-accent); color: var(--cortex-text);
  }
  .cg-summary {
    margin-left: auto; font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs); color: var(--cortex-text-3); white-space: nowrap;
  }
  .cg-config-wrap { min-width: 0; }
  .cg-mode-switch { display: inline-flex; align-items: center; gap: 6px; }
  .cg-config-note { margin: 0 0 12px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); line-height: 1.5; }
  .cg-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); }
  .cg-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 12px; min-width: 0; }
  .cg-skeleton {
    min-height: 200px; border-radius: var(--cortex-r-panel);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); opacity: 0.55;
  }
  @media (max-width: 720px) {
    .cg-grid { grid-template-columns: 1fr; }
    .cg-summary { margin-left: 0; }
  }
</style>
