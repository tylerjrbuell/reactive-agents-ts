<script lang="ts">
  /**
   * Inline Cortex Chat card offered when a turn needs an unconnected or disabled
   * MCP server (e.g. `notion`, `airbnb`, `github`, `slack`, `playwright`, `umami`).
   * Calls the shared `/api/mcp-servers` endpoints and stays live-synced via
   * `cortex.resource.changed`.
   */
  import { onMount } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { fetchServers } from "$lib/tools-page-data.js";
  import {
    connectorStatusMeta,
    enableAndConnectServer,
    formatCachedToolCount,
    formatConnectorTransport,
    type ConnectorOfferProposal,
    type ConnectorOfferStatus,
  } from "$lib/chat-inline-cards.js";
  import type { CortexResourceChangedEvent } from "$lib/resource-sync.js";

  export type ConnectorCardState = ConnectorOfferStatus | "connecting" | "error" | "skipped";

  interface Props {
    offer: ConnectorOfferProposal;
    /** Optional initial state override (used by SSR unit tests). */
    initialStatus?: ConnectorCardState;
    /** Optional initial error message (used by SSR unit tests). */
    initialError?: string;
    onConnected?: (info: { serverId: string; toolCount: number }) => void;
    onConfigure?: (href: string) => void;
    onSkip?: () => void;
  }

  const {
    offer,
    initialStatus,
    initialError = "",
    onConnected,
    onConfigure,
    onSkip,
  }: Props = $props();

  let statusOverride = $state<ConnectorCardState | null>(null);
  let errorOverride = $state<string | null>(null);
  let toolCountOverride = $state<number | null>(null);
  let serverIdOverride = $state<string | undefined>(undefined);

  const status = $derived<ConnectorCardState>(statusOverride ?? initialStatus ?? offer.status);
  const errorMsg = $derived(errorOverride ?? initialError);
  const toolCount = $derived(toolCountOverride ?? offer.toolCount ?? 0);
  const resolvedServerId = $derived(serverIdOverride ?? offer.serverId);

  const configureHref = $derived(offer.configureHref?.trim() || "/lab#tools");
  const transportLabel = $derived(formatConnectorTransport(offer.transport));
  const toolCountLabel = $derived(formatCachedToolCount(toolCount));
  const pillMeta = $derived(
    status === "connecting"
      ? { label: "Connecting…", tone: "io" as const }
      : status === "error"
        ? { label: "Connection failed", tone: "bad" as const }
        : status === "skipped"
          ? { label: "Skipped", tone: "neutral" as const }
          : connectorStatusMeta(status),
  );

  async function handleEnableAndConnect(): Promise<void> {
    if (status === "connecting" || status === "connected") return;
    statusOverride = "connecting";
    errorOverride = "";
    const out = await enableAndConnectServer({
      ...offer,
      ...(resolvedServerId ? { serverId: resolvedServerId } : {}),
    });
    if (out.serverId) serverIdOverride = out.serverId;
    if (out.ok) {
      toolCountOverride = out.toolCount;
      statusOverride = "connected";
      onConnected?.({ serverId: out.serverId, toolCount: out.toolCount });
      return;
    }
    errorOverride = out.error;
    statusOverride = out.status === "needs-sign-in" ? "needs-sign-in" : "error";
  }

  function handleSkip(): void {
    statusOverride = "skipped";
    errorOverride = "";
    onSkip?.();
  }

  function handleUndoSkip(): void {
    statusOverride = offer.status;
  }

  onMount(() => {
    const onResourceChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<CortexResourceChangedEvent>).detail;
      if (!detail || detail.resource !== "mcp") return;
      if (status === "skipped" || status === "connecting") return;
      void fetchServers({ base: CORTEX_SERVER_URL }).then((res) => {
        if (!res.ok) return;
        const lower = offer.name.trim().toLowerCase();
        const match = res.value.find(
          (s) =>
            (resolvedServerId && s.serverId === resolvedServerId) ||
            s.name.toLowerCase() === lower,
        );
        if (!match) return;
        serverIdOverride = match.serverId;
        toolCountOverride = match.tools?.length ?? toolCount;
        if (match.enabled && match.lastStatus === "ok") {
          statusOverride = "connected";
          errorOverride = "";
        } else if (!match.enabled) {
          statusOverride = "disabled";
        }
      });
    };
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    return () => window.removeEventListener("cortex:resource-changed", onResourceChanged);
  });
</script>

{#if status === "skipped"}
  <div class="co-card co-row" data-testid="connector-offer-card" data-status="skipped">
    <Icon name="server" size="sm" />
    <span class="co-row-text">
      <span class="co-row-name">{offer.name}</span>
      <span class="co-row-state">Skipped</span>
    </span>
    <Button size="sm" variant="ghost" onclick={handleUndoSkip} data-testid="connector-card-undo">Undo</Button>
  </div>
{:else if status === "connected"}
  <div class="co-card co-connected" data-testid="connector-offer-card" data-status="connected">
    <div class="co-connected-left">
      <span class="co-ok-icon"><Icon name="check-circle" size="sm" /></span>
      <span class="co-name">{offer.name}</span>
      <span data-testid="connector-card-status"><Badge tone="ok">Connected</Badge></span>
      <span class="co-count" data-testid="connector-card-tools">{toolCountLabel}</span>
    </div>
    {#if onConfigure}
      <Button size="sm" variant="ghost" icon="settings" onclick={() => onConfigure(configureHref)} data-testid="connector-card-configure-btn">
        Configure
      </Button>
    {:else}
      <Button size="sm" variant="ghost" icon="settings" href={configureHref} data-testid="connector-card-configure-btn">
        Configure
      </Button>
    {/if}
  </div>
{:else}
  <section
    class="co-card"
    class:is-warn={status === "disabled"}
    class:is-error={status === "error"}
    aria-label="Connector offer: {offer.name}"
    aria-busy={status === "connecting"}
    data-testid="connector-offer-card"
    data-status={status}
  >
    <header class="co-head">
      <span class="co-kind">
        <Icon name="server" size="sm" />
        <span>Connector needed</span>
      </span>
      <div class="co-badges">
        <span data-testid="connector-card-transport"><Badge tone="neutral" data>{transportLabel}</Badge></span>
        <span data-testid="connector-card-status"><Badge tone={pillMeta.tone}>{pillMeta.label}</Badge></span>
      </div>
    </header>

    <div class="co-body">
      <div class="co-title-row">
        <h4 class="co-name" data-testid="connector-card-name">{offer.name}</h4>
        <span class="co-count" data-testid="connector-card-tools">{toolCountLabel}</span>
      </div>
      {#if offer.reason}
        <p class="co-reason">{offer.reason}</p>
      {/if}
    </div>

    {#if errorMsg}
      <p class="co-err" role="alert" data-testid="connector-card-error">
        <Icon name="alert" size="sm" />
        <span>{errorMsg}</span>
      </p>
    {/if}

    <footer class="co-actions">
      <Button
        size="sm"
        variant="primary"
        icon="power"
        disabled={status === "connecting"}
        onclick={() => void handleEnableAndConnect()}
        data-testid="connector-card-enable-btn"
      >
        {status === "connecting" ? "Connecting…" : "Enable & Connect"}
      </Button>
      {#if onConfigure}
        <Button
          size="sm"
          variant="default"
          icon="settings"
          disabled={status === "connecting"}
          onclick={() => onConfigure(configureHref)}
          data-testid="connector-card-configure-btn"
        >
          Configure
        </Button>
      {:else}
        <a
          href={configureHref}
          class="co-cfg-link"
          data-testid="connector-card-configure-btn"
        >
          <Icon name="settings" size="sm" />
          Configure
        </a>
      {/if}
      <Button
        size="sm"
        variant="ghost"
        disabled={status === "connecting"}
        onclick={handleSkip}
        data-testid="connector-card-skip-btn"
      >
        Skip
      </Button>
    </footer>
  </section>
{/if}

<style>
  .co-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    max-width: var(--cortex-measure);
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-left: 3px solid var(--cortex-io);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    min-width: 0;
  }
  .co-card.is-warn {
    border-left-color: var(--cortex-warn);
  }
  .co-card.is-error {
    border-color: var(--cortex-bad);
    border-left-color: var(--cortex-bad);
  }
  .co-card.co-connected {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    border-left-color: var(--cortex-ok);
  }
  .co-card.co-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px 6px 12px;
    border-left-color: var(--cortex-line-strong);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
  }
  .co-row-text {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .co-row-name {
    font-weight: 500;
    color: var(--cortex-text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .co-row-state {
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .co-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .co-kind {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .co-kind :global(.cx-icon) {
    color: var(--cortex-io);
  }
  .co-badges {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .co-body {
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .co-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .co-name {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    line-height: var(--cortex-lh-tight);
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .co-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .co-reason {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
  }
  .co-err {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    padding: 6px 8px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .co-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding-top: 2px;
  }
  .co-connected-left {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .co-ok-icon {
    display: inline-flex;
    color: var(--cortex-ok);
  }
  .co-cfg-link {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    gap: 6px;
    height: 26px;
    padding: 0 8px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line-strong);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    text-decoration: none;
    transition: background-color var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .co-cfg-link:hover {
    background: var(--cortex-surface-2);
  }
  .co-cfg-link:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
</style>
