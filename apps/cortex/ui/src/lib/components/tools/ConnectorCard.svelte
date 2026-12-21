<script lang="ts">
  /**
   * Single Connector Gallery card (`Lab > Tools > Connectors`).
   * Renders brand mark, live status badge, transport/Docker metadata,
   * write-only credential key chips, webhook trigger shortcuts, and primary CTA.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import ConnectorIcon from "$lib/components/tools/ConnectorIcon.svelte";
  import {
    connectorAutomateHref,
    connectorStatusBadge,
    connectorTriggerHref,
    transportBadgeLabel,
    type ConnectorGalleryItem,
  } from "$lib/connector-gallery.js";

  interface Props {
    item: ConnectorGalleryItem;
    busy: boolean;
    onAdd: (preferDocker?: boolean) => void;
    onEnable: () => void;
    onProbe: () => void;
    onCopyWebhookPath: (path: string) => void;
    onOpenServer?: (serverId: string) => void;
  }

  const { item, busy, onAdd, onEnable, onProbe, onCopyWebhookPath, onOpenServer }: Props = $props();

  const st = $derived(connectorStatusBadge(item.status));
  const configuredEnvSet = $derived(new Set(item.configuredEnvKeys));
  const configuredHeaderSet = $derived(new Set(item.configuredHeaderKeys));
</script>

<article
  class="cg-card"
  class:is-connected={item.status === "connected"}
  class:is-warn={item.status === "needs-sign-in"}
  data-testid="cg-card-{item.id}"
>
  <header class="cg-card-head">
    <div class="cg-brand-frame">
      <ConnectorIcon id={item.id} size={18} />
    </div>
    <div class="cg-title-col">
      <div class="cg-title-row">
        <h3 class="cg-name">{item.name}</h3>
        <Badge tone={st.tone} data>{st.label}</Badge>
      </div>
      <p class="cg-tagline">{item.tagline}</p>
    </div>
  </header>

  <div class="cg-meta">
    <div class="cg-badges">
      {#each item.transports as t (t)}
        <Badge tone={t === "docker" ? "accent" : t === "oauth" ? "io" : "neutral"} data>
          {transportBadgeLabel(t)}
        </Badge>
      {/each}
      {#if item.cachedToolCount > 0}
        <span class="cg-tools-count">
          {item.cachedToolCount} {item.cachedToolCount === 1 ? "tool" : "tools"}
        </span>
      {/if}
    </div>

    {#if item.dockerImage}
      <div class="cg-docker-row" data-testid="cg-docker-{item.id}">
        <span class="cg-meta-label">Image</span>
        <code class="cg-mono cg-image-ref">{item.dockerImage}</code>
      </div>
    {/if}

    {#if item.requiredEnv.length > 0 || item.requiredHeaders.length > 0}
      <div class="cg-creds-row">
        <span class="cg-meta-label">Credentials</span>
        <div class="cg-cred-chips">
          {#each item.requiredEnv as envKey (envKey)}
            <span
              class="cg-key-chip"
              class:is-set={configuredEnvSet.has(envKey)}
              use:tooltip={configuredEnvSet.has(envKey) ? "Configured (write-only)" : "Required environment variable"}
            >
              {envKey}
            </span>
          {/each}
          {#each item.requiredHeaders as hdrKey (hdrKey)}
            <span
              class="cg-key-chip"
              class:is-set={configuredHeaderSet.has(hdrKey)}
              use:tooltip={configuredHeaderSet.has(hdrKey) ? "Configured (write-only)" : "Required HTTP header"}
            >
              {hdrKey}
            </span>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  {#if item.webhookEvents.length > 0}
    <div class="cg-webhooks" data-testid="cg-webhooks-{item.id}">
      <div class="cg-webhook-head">
        <span class="cg-meta-label">Webhook triggers</span>
        <button
          type="button"
          class="cg-copy-path"
          onclick={() => onCopyWebhookPath(item.webhookEvents[0]!.defaultWebhookPath)}
          use:tooltip={"Copy webhook path for trigger routing"}
        >
          <code class="cg-mono">{item.webhookEvents[0]!.defaultWebhookPath}</code>
          <Icon name="copy" size="sm" />
        </button>
      </div>
      <div class="cg-event-list">
        {#each item.webhookEvents as ev (ev.eventName)}
          <a
            class="cg-event-link"
            href={connectorTriggerHref(ev.eventName, ev.defaultWebhookPath)}
            use:tooltip={ev.description}
            data-testid="cg-trigger-link-{ev.eventName}"
          >
            <code class="cg-mono">{ev.eventName}</code>
            <span class="cg-event-cta">Create trigger</span>
          </a>
        {/each}
      </div>
    </div>
  {/if}

  <footer class="cg-actions">
    {#if item.status === "not-configured"}
      <Button
        size="sm"
        variant="primary"
        icon="plus"
        onclick={() => onAdd()}
        data-testid="cg-add-{item.id}"
      >
        Add connector
      </Button>
      {#if item.dockerDraft && item.recommendedTransport !== "docker"}
        <Button
          size="sm"
          variant="ghost"
          onclick={() => onAdd(true)}
          data-testid="cg-add-docker-{item.id}"
        >
          Use Docker
        </Button>
      {/if}
    {:else if item.status === "disabled"}
      <Button
        size="sm"
        variant="primary"
        disabled={busy}
        onclick={onEnable}
        data-testid="cg-enable-{item.id}"
      >
        {busy ? "Connecting…" : "Enable & connect"}
      </Button>
      {#if item.configuredServerId && onOpenServer}
        <Button size="sm" variant="ghost" onclick={() => onOpenServer?.(item.configuredServerId!)}>
          Configure
        </Button>
      {/if}
    {:else if item.status === "needs-sign-in"}
      {#if item.configuredServerId && onOpenServer}
        <Button
          size="sm"
          variant="primary"
          onclick={() => onOpenServer?.(item.configuredServerId!)}
          data-testid="cg-signin-{item.id}"
        >
          Sign in
        </Button>
      {/if}
      <Button size="sm" variant="ghost" disabled={busy} onclick={onProbe}>
        Recheck
      </Button>
    {:else}
      {#if item.enabled && item.configuredServerId}
        <a
          class="cg-automate-link"
          href={connectorAutomateHref(item.configuredServerId)}
          use:tooltip={"Create a 0-webhook trigger watching live resources from this connector"}
          data-testid="cg-automate-{item.id}"
        >
          <Icon name="bolt" size="sm" />
          <span>Automate</span>
        </a>
      {/if}
      {#if item.configuredServerId && onOpenServer}
        <Button
          size="sm"
          variant="ghost"
          onclick={() => onOpenServer?.(item.configuredServerId!)}
          data-testid="cg-configure-{item.id}"
        >
          Configure
        </Button>
      {/if}
      <Button
        size="sm"
        variant="ghost"
        icon="retry"
        disabled={busy}
        onclick={onProbe}
        data-testid="cg-test-{item.id}"
      >
        {busy ? "Testing…" : "Test"}
      </Button>
    {/if}
  </footer>
</article>

<style>
  .cg-card {
    display: flex; flex-direction: column; gap: 12px; padding: 14px 16px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1); min-width: 0; box-sizing: border-box;
  }
  .cg-card.is-connected { border-left: 3px solid var(--cortex-ok); }
  .cg-card.is-warn { border-left: 3px solid var(--cortex-warn); }
  .cg-card-head { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
  .cg-brand-frame {
    width: 34px; height: 34px; flex: none; display: inline-flex; align-items: center; justify-content: center;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2); color: var(--cortex-text);
  }
  .cg-title-col { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 auto; }
  .cg-title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
  .cg-name {
    margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .cg-tagline { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); line-height: 1.4; }
  .cg-meta { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .cg-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .cg-tools-count { margin-left: auto; font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .cg-docker-row, .cg-creds-row { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex-wrap: wrap; }
  .cg-meta-label { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); flex: none; }
  .cg-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); }
  .cg-image-ref { color: var(--cortex-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
  .cg-cred-chips { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; min-width: 0; }
  .cg-key-chip {
    display: inline-flex; align-items: center; padding: 1px 6px; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
    font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text-2);
    max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .cg-key-chip.is-set { border-color: var(--cortex-ok); color: var(--cortex-text); }
  .cg-webhooks {
    display: flex; flex-direction: column; gap: 6px; padding: 8px 10px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2); min-width: 0;
  }
  .cg-webhook-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .cg-copy-path {
    display: inline-flex; align-items: center; gap: 5px; padding: 2px 6px;
    border: 1px solid transparent; border-radius: var(--cortex-r-ctl); background: transparent;
    color: var(--cortex-text-2); cursor: pointer; font-family: var(--cortex-font-data); font-size: 11px;
  }
  .cg-copy-path:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .cg-event-list { display: flex; flex-direction: column; gap: 4px; }
  .cg-event-link {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 4px 6px; border-radius: var(--cortex-r-ctl); color: var(--cortex-text-2);
    text-decoration: none; font-size: 11px;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .cg-event-link:hover { background: var(--cortex-surface-1); color: var(--cortex-text); }
  .cg-event-cta { font-family: var(--cortex-font-ui); font-size: 11px; color: var(--cortex-accent); white-space: nowrap; }
  .cg-actions {
    margin-top: auto; padding-top: 8px; border-top: 1px solid var(--cortex-line);
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  }
  .cg-automate-link {
    display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 10px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-ok);
    background: var(--cortex-surface-2); color: var(--cortex-text);
    font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs); font-weight: 500;
    text-decoration: none;
    transition: background var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease;
  }
  .cg-automate-link:hover { background: var(--cortex-surface-3); }
</style>
