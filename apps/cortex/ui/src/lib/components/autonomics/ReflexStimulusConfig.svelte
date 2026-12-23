<script lang="ts">
  /**
   * Compact inline Stimulus configuration panel for the right rail of the
   * 2-column Reflex Studio modal (`TriggerBuilder.svelte`).
   *
   * Reveals ONLY the active stimulus mode's uncluttered configuration:
   * Schedule | Connector watch | Event / Threshold | Webhook | File watch | Manual.
   */
  import { SCHEDULE_PRESETS, cronForPreset, type SchedulePresetId } from "$lib/autonomics.js";
  import { cronProblem } from "$lib/gateway-schedules.js";
  import {
    CONDITION_METRIC_OPTIONS,
    DEFAULT_TRIGGER_PRESETS,
    filterEventCatalog,
    type ConditionMetric,
    type EventCatalogItem,
    type TriggerPresetDefinition,
    type TriggerRecord,
  } from "$lib/triggers.js";
  import type { ReflexStimulusMode } from "$lib/reflexes.js";
  import type { WatchableMcpTool } from "$lib/connector-triggers.js";
  import {
    applyPresetToDraft,
    findOrphanEventWarning,
    type TriggerBuilderDraft,
  } from "$lib/trigger-builder-draft.js";
  import type { SelectOption } from "$lib/select.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import ConnectorTriggerSection from "./ConnectorTriggerSection.svelte";

  interface Props {
    open: boolean;
    activeMode: ReflexStimulusMode;
    draft: TriggerBuilderDraft;
    defaultConnectorId?: string;
    catalog: readonly EventCatalogItem[];
    presets?: readonly TriggerPresetDefinition[];
    existingTriggers?: readonly TriggerRecord[];
    editingTriggerId?: string;
    webhookPreviewPath: string;
    onToolsChange: (tools: readonly WatchableMcpTool[], options: readonly SelectOption[]) => void;
  }

  let {
    open,
    activeMode,
    draft,
    defaultConnectorId = "",
    catalog,
    presets = DEFAULT_TRIGGER_PRESETS,
    existingTriggers = [],
    editingTriggerId,
    webhookPreviewPath,
    onToolsChange,
  }: Props = $props();

  let copiedWebhook = $state(false);

  const filteredCatalog = $derived(filterEventCatalog(catalog, "").slice(0, 6));
  const cronErr = $derived(
    draft.kind === "schedule" && draft.schedulePreset === "custom" ? cronProblem(draft.customCron) : null,
  );
  const orphanEventWarning = $derived(
    draft.kind === "event"
      ? findOrphanEventWarning({
          eventName: draft.eventName,
          existingTriggers,
          catalog,
          ...(editingTriggerId ? { excludeTriggerId: editingTriggerId } : {}),
        })
      : null,
  );
  const recipeOptions = $derived([
    { value: "", label: "Custom source (compose from scratch)" },
    ...presets.map((p) => ({ value: p.id, label: `${p.label} · ${p.transportLabel}` })),
  ]);

  function handleRecipeSelect(recipeId: string): void {
    if (!recipeId) {
      draft.selectedPresetId = "";
      return;
    }
    const found = presets.find((p) => p.id === recipeId);
    if (found) {
      applyPresetToDraft(draft, found, presets);
    }
  }

  function selectCatalogEvent(item: EventCatalogItem): void {
    draft.eventName = item.name;
    draft.sampleEventName = item.name;
    draft.samplePayloadText = JSON.stringify(item.samplePayload, null, 2);
    if (!draft.name.trim()) draft.name = `On ${item.name}`;
  }

  async function copyWebhookPath(): Promise<void> {
    try {
      await navigator.clipboard.writeText(webhookPreviewPath);
      copiedWebhook = true;
      setTimeout(() => {
        copiedWebhook = false;
      }, 1600);
    } catch {
      /* clipboard may be unavailable in headless tests */
    }
  }
</script>

<div class="stimulus-config" data-testid="reflex-stimulus-config-{activeMode}">
  {#if presets.length > 0 && (activeMode === "connector" || activeMode === "webhook" || activeMode === "local-watch")}
    <Field id="tb-recipe-select" label="Start from recipe (editable data template)">
      <Select
        id="tb-recipe-select"
        value={draft.selectedPresetId}
        options={recipeOptions}
        onchange={handleRecipeSelect}
        data-testid="reflex-recipe-select"
      />
    </Field>
  {/if}
  {#if activeMode === "schedule"}
    <Field id="tb-sched-preset" label="Cadence">
      <Select
        id="tb-sched-preset"
        value={draft.schedulePreset}
        options={SCHEDULE_PRESETS.map((p) => ({ value: p.value, label: p.label, description: p.description }))}
        onchange={(v) => {
          const preset = v as SchedulePresetId;
          draft.schedulePreset = preset;
          if (preset !== "custom") draft.customCron = cronForPreset(preset, draft.customCron);
        }}
      />
    </Field>
    {#if draft.schedulePreset === "custom"}
      <Field id="tb-cron" label="Cron expression" error={cronErr ?? undefined}>
        <Input id="tb-cron" bind:value={draft.customCron} mono placeholder="*/15 * * * *" />
      </Field>
    {/if}
  {:else if activeMode === "connector"}
    <div class="sub-toggle" role="radiogroup" aria-label="Connector transport">
      <button
        type="button"
        class="sub-btn"
        class:active={draft.kind === "mcp_poll"}
        onclick={() => { draft.kind = "mcp_poll"; }}
      >
        MCP tool
      </button>
      <button
        type="button"
        class="sub-btn"
        class:active={draft.kind === "delta_poll"}
        onclick={() => { draft.kind = "delta_poll"; }}
      >
        HTTP poll
      </button>
      <button
        type="button"
        class="sub-btn"
        class:active={draft.kind === "socket"}
        onclick={() => { draft.kind = "socket"; }}
      >
        Socket
      </button>
    </div>
    {#if draft.kind === "delta_poll"}
      <Field id="tb-poll-url" label="Endpoint URL">
        <Input id="tb-poll-url" bind:value={draft.pollUrl} mono placeholder="https://api.example.com/items" />
      </Field>
      <div class="inline-two">
        <Field id="tb-poll-secret" label="Auth secret ref">
          <Input id="tb-poll-secret" bind:value={draft.pollAuthSecretRef} mono placeholder="API_TOKEN" />
        </Field>
        <Field id="tb-poll-interval" label="Interval (s)">
          <Input id="tb-poll-interval" type="number" bind:value={draft.pollIntervalSec} mono placeholder="60" />
        </Field>
      </div>
    {:else if draft.kind === "socket"}
      <Field id="tb-sock-url" label="Socket URL or Handshake URL">
        <Input id="tb-sock-url" bind:value={draft.socketConnectUrl} mono placeholder="wss://stream.example.com/events" />
      </Field>
      <Field id="tb-sock-secret" label="Auth secret ref">
        <Input id="tb-sock-secret" bind:value={draft.socketAuthSecretRef} mono placeholder="SOCKET_TOKEN" />
      </Field>
    {:else}
      <ConnectorTriggerSection
        {open}
        kind={draft.kind}
        {defaultConnectorId}
        bind:mcpServerId={draft.mcpServerId}
        bind:mcpServerName={draft.mcpServerName}
        bind:mcpToolName={draft.mcpToolName}
        bind:mcpToolArgsJson={draft.mcpToolArgsJson}
        bind:mcpResourceId={draft.mcpResourceId}
        bind:mcpResourceLabel={draft.mcpResourceLabel}
        bind:mcpResourceKind={draft.mcpResourceKind}
        bind:mcpWatchMode={draft.mcpWatchMode}
        onselectconnector={(c) => {
          draft.mcpServerId = c.serverId;
          draft.mcpServerName = c.name;
        }}
        onupdateeventname={(evName, suggested) => {
          draft.mcpEventName = evName;
          if (suggested && !draft.name.trim()) draft.name = suggested;
        }}
        ontoolschange={onToolsChange}
      />
    {/if}
  {:else if activeMode === "event"}
    <div class="sub-toggle" role="radiogroup" aria-label="Event or threshold">
      <button
        type="button"
        class="sub-btn"
        class:active={draft.kind === "event"}
        onclick={() => { draft.kind = "event"; }}
      >
        Event rule
      </button>
      <button
        type="button"
        class="sub-btn"
        class:active={draft.kind === "condition"}
        onclick={() => { draft.kind = "condition"; }}
      >
        Metric threshold
      </button>
    </div>
    {#if draft.kind === "event"}
      <Field id="tb-event-name" label="Event name or wildcard">
        <Input id="tb-event-name" bind:value={draft.eventName} mono placeholder="github.pr.*" />
      </Field>
      {#if orphanEventWarning}
        <div class="orphan-warn" role="status" data-testid="reflex-orphan-event-warning">
          <Icon name="alert" size="sm" />
          <span>{orphanEventWarning}</span>
        </div>
      {/if}
      {#if filteredCatalog.length > 0}
        <div class="cat-chips">
          {#each filteredCatalog as item (item.name)}
            <button type="button" class="cat-chip" onclick={() => selectCatalogEvent(item)}>
              {item.name}
            </button>
          {/each}
        </div>
      {/if}
    {:else}
      <div class="inline-two">
        <Field id="tb-cond-metric" label="Metric">
          <Select
            id="tb-cond-metric"
            value={draft.conditionMetric}
            options={CONDITION_METRIC_OPTIONS.map((m) => ({ value: m.value, label: m.label }))}
            onchange={(v) => { draft.conditionMetric = v as ConditionMetric; }}
          />
        </Field>
        <Field id="tb-cond-threshold" label="Threshold">
          <Input id="tb-cond-threshold" type="number" bind:value={draft.conditionThreshold} mono />
        </Field>
      </div>
    {/if}
  {:else if activeMode === "webhook"}
    <div class="webhook-box">
      <code class="webhook-url">{webhookPreviewPath}</code>
      <Button size="sm" variant="ghost" icon={copiedWebhook ? "check" : "copy"} onclick={() => void copyWebhookPath()}>
        {copiedWebhook ? "Copied" : "Copy"}
      </Button>
    </div>
    <Field id="tb-wh-secret" label="Signing secret ref (optional)">
      <Input id="tb-wh-secret" bind:value={draft.webhookSecretRef} mono placeholder="WEBHOOK_SECRET" />
    </Field>
  {:else if activeMode === "local-watch"}
    <Field id="tb-watch-paths" label="Paths (comma-separated)">
      <Input id="tb-watch-paths" bind:value={draft.watchPathsText} mono placeholder="./notes, ./inbox" />
    </Field>
    <div class="inline-two">
      <Field id="tb-watch-glob" label="Glob">
        <Input id="tb-watch-glob" bind:value={draft.watchGlob} mono placeholder="**/*.md" />
      </Field>
      <Field id="tb-watch-debounce" label="Debounce (ms)">
        <Input id="tb-watch-debounce" type="number" bind:value={draft.watchDebounceMs} mono />
      </Field>
    </div>
  {:else}
    <p class="manual-note">Runs only when fired manually from Cortex or Home Chat.</p>
  {/if}
</div>

<style>
  .stimulus-config {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 2px;
  }
  .sub-toggle {
    display: inline-flex;
    gap: 4px;
    padding: 2px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    align-self: flex-start;
  }
  .sub-btn {
    padding: 3px 9px;
    border: 0;
    border-radius: calc(var(--cortex-r-ctl) - 2px);
    background: transparent;
    color: var(--cortex-text-2);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
  }
  .sub-btn.active {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .cat-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .cat-chip {
    padding: 2px 7px;
    border-radius: var(--cortex-r-pill);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-data);
    font-size: 11px;
    cursor: pointer;
  }
  .cat-chip:hover {
    border-color: var(--cortex-accent);
    color: var(--cortex-text);
  }
  .webhook-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 8px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .webhook-url {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .manual-note {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .inline-two {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .orphan-warn {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 7px 9px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid color-mix(in oklab, var(--cortex-warn) 45%, transparent);
    background: color-mix(in oklab, var(--cortex-warn) 10%, transparent);
    color: var(--cortex-text-2);
    font-size: 11px;
    line-height: 1.4;
  }
</style>
