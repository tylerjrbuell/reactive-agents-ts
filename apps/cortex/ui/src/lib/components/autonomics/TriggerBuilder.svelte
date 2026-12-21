<script lang="ts">
  /**
   * Progressive-disclosure TriggerBuilder drawer for creating, editing, cloning,
   * and 0-token Test-Firing trigger rules.
   *
   * Happy path:
   *   1. Single compact segmented source bar (Connector | Schedule | Webhook | Local | Event | Condition | Manual)
   *   2. Autonomic + Trigger name
   *   3. Active source's primary inputs (e.g. Connector, Resource to watch, When)
   *   4. Collapsed-by-default `Advanced` disclosure (`TriggerAdvancedSection.svelte`)
   *
   * Design invariants: zero native select or title attributes, kit `Overlay`
   * + `Select` + `Switch` + `Chip` + `use:tooltip`, semantic `--cortex-*` tokens.
   */
  import { untrack } from "svelte";
  import { SCHEDULE_PRESETS, cronForPreset, type SchedulePresetId } from "$lib/autonomics.js";
  import { cronProblem } from "$lib/gateway-schedules.js";
  import {
    CONDITION_METRIC_OPTIONS,
    DEFAULT_TRIGGER_PRESETS,
    filterEventCatalog,
    type ConditionMetric,
    type EventCatalogItem,
    type SimulateTriggerResult,
    type TriggerKind,
    type TriggerPresetDefinition,
    type TriggerRecord,
  } from "$lib/triggers.js";
  import type { WatchableMcpTool } from "$lib/connector-triggers.js";
  import {
    applyPresetToDraft,
    buildTriggerPayload,
    createTriggerDraft,
    validateTriggerDraft,
    type TriggerBuilderDraft,
  } from "$lib/trigger-builder-draft.js";
  import type { SelectOption } from "$lib/select.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import TriggerTransportFields from "./TriggerTransportFields.svelte";
  import ConnectorTriggerSection from "./ConnectorTriggerSection.svelte";
  import TriggerAdvancedSection from "./TriggerAdvancedSection.svelte";

  interface Props {
    open: boolean;
    editing?: TriggerRecord | null;
    defaultAutonomicId?: string;
    defaultConnectorId?: string;
    autonomics: readonly { readonly id: string; readonly name: string }[];
    catalog: readonly EventCatalogItem[];
    presets?: readonly TriggerPresetDefinition[];
    onclose: () => void;
    onsaved?: (trigger: TriggerRecord) => void;
  }

  const PRIMARY_SOURCES: readonly { readonly kind: TriggerKind; readonly label: string }[] = [
    { kind: "mcp_poll", label: "Connector" },
    { kind: "schedule", label: "Schedule" },
    { kind: "webhook", label: "Webhook" },
    { kind: "local_watch", label: "Local" },
    { kind: "event", label: "Event" },
    { kind: "condition", label: "Condition" },
    { kind: "manual", label: "Manual" },
  ];

  let {
    open,
    editing = null,
    defaultAutonomicId = "",
    defaultConnectorId = "",
    autonomics,
    catalog,
    presets = DEFAULT_TRIGGER_PRESETS,
    onclose,
    onsaved,
  }: Props = $props();

  const isEditingExisting = $derived(Boolean(editing && editing.id));

  let draft = $state<TriggerBuilderDraft>(
    createTriggerDraft({ editing: null, defaultAutonomicId: "", firstAutonomicId: "", catalog: [] }),
  );
  let advancedOpen = $state(false);
  let discoveredTools = $state<readonly WatchableMcpTool[]>([]);
  let toolOptions = $state<readonly SelectOption[]>([]);
  let catalogQuery = $state("");
  let copiedWebhook = $state(false);
  let testing = $state(false);
  let testError = $state("");
  let testResult = $state<SimulateTriggerResult | null>(null);
  let submitting = $state(false);
  let error = $state("");

  const visibleSources = $derived.by(() => {
    if (draft.kind === "delta_poll") {
      return [...PRIMARY_SOURCES, { kind: "delta_poll" as TriggerKind, label: "Delta Poll" }];
    }
    if (draft.kind === "socket") {
      return [...PRIMARY_SOURCES, { kind: "socket" as TriggerKind, label: "Socket" }];
    }
    return PRIMARY_SOURCES;
  });

  const autonomicOptions = $derived(
    autonomics.map((a) => ({ value: a.id, label: a.name ? `${a.name} (${a.id})` : a.id })),
  );
  const filteredCatalog = $derived(filterEventCatalog(catalog, catalogQuery));
  const cronErr = $derived(
    draft.kind === "schedule" && draft.schedulePreset === "custom" ? cronProblem(draft.customCron) : null,
  );
  const webhookPreviewPath = $derived(
    editing?.config.webhookPath || `/api/triggers/webhook/${editing?.id || "<generated-on-save>"}`,
  );

  const parsedSamplePayload = $derived.by((): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } => {
    const raw = draft.samplePayloadText.trim();
    if (!raw) return { ok: true, value: {} };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, error: "Sample payload must be a JSON object." };
      }
      return { ok: true, value: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, error: "Sample payload is not valid JSON." };
    }
  });

  $effect(() => {
    const isOpen = open;
    const target = editing;
    if (!isOpen) return;

    untrack(() => {
      error = "";
      testError = "";
      testResult = null;
      copiedWebhook = false;
      catalogQuery = "";
      advancedOpen = false;
      draft = createTriggerDraft({
        editing: target,
        defaultAutonomicId,
        firstAutonomicId: autonomics[0]?.id ?? "",
        catalog,
      });
    });
  });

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
      setTimeout(() => { copiedWebhook = false; }, 1600);
    } catch {
      /* clipboard may be unavailable in headless tests */
    }
  }

  async function runTestFire(): Promise<void> {
    testError = "";
    testResult = null;
    if (!parsedSamplePayload.ok) {
      testError = parsedSamplePayload.error;
      return;
    }
    testing = true;
    const payload = buildTriggerPayload(draft);
    const res = await triggersStore.simulate({
      draft: { ...payload, name: payload.name || "Draft trigger" },
      sampleEvent: {
        name: draft.sampleEventName.trim() || (draft.kind === "event" ? draft.eventName.trim() : undefined),
        payload: parsedSamplePayload.value,
      },
    });
    testing = false;
    if (!res.ok) {
      testError = res.error;
      return;
    }
    testResult = res.data;
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    error = "";
    const validationErr = validateTriggerDraft(draft);
    if (validationErr) {
      error = validationErr;
      return;
    }

    const payload = buildTriggerPayload(draft);
    submitting = true;
    const res = isEditingExisting && editing
      ? await triggersStore.update(editing.id, payload)
      : await triggersStore.create(payload);
    submitting = false;

    if (!res.ok) {
      error = res.error;
      return;
    }
    onsaved?.(res.data.trigger);
    onclose();
  }
</script>

<Overlay
  {open}
  title={isEditingExisting ? `Edit trigger · ${editing?.name}` : "New trigger rule"}
  kind="drawer"
  width={620}
  {onclose}
>
  <form id="trigger-builder-form" class="tb-form" onsubmit={handleSubmit} data-testid="trigger-builder-drawer">
    {#if error}
      <div class="tb-err" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

    <div class="source-bar" role="radiogroup" aria-label="Trigger source" data-testid="tb-source-bar">
      {#each visibleSources as item (item.kind)}
        <button
          type="button"
          class="source-tab"
          class:active={draft.kind === item.kind}
          role="radio"
          aria-checked={draft.kind === item.kind}
          onclick={() => { draft.kind = item.kind; }}
          data-testid="trigger-kind-{item.kind}"
        >
          {item.label}
        </button>
      {/each}
    </div>

    <div class="two-col">
      <Field id="tb-autonomic" label="Autonomic">
        <Select
          id="tb-autonomic"
          bind:value={draft.autonomicId}
          options={autonomicOptions}
          disabled={isEditingExisting}
          placeholder="Choose autonomic"
          data-testid="tb-autonomic-select"
        />
      </Field>

      <Field id="tb-name" label="Trigger name">
        <Input
          id="tb-name"
          bind:value={draft.name}
          placeholder="Notion Database Updates"
          required
          data-testid="tb-name-input"
        />
      </Field>
    </div>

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
      onselectconnector={() => {
        draft.kind = "mcp_poll";
      }}
      onupdateeventname={(evName, suggestedName) => {
        draft.mcpEventName = evName;
        draft.sampleEventName = evName;
        if (suggestedName && !draft.name.trim()) {
          draft.name = suggestedName;
        }
      }}
      ontoolschange={(tools, opts) => {
        discoveredTools = tools;
        toolOptions = opts;
      }}
    />

    <TriggerTransportFields
      kind={draft.kind}
      selectedPresetId={draft.selectedPresetId}
      {presets}
      onapplypreset={(preset) => applyPresetToDraft(draft, preset, presets)}
      bind:pollUrl={draft.pollUrl}
      bind:pollMethod={draft.pollMethod}
      bind:pollAuthSecretRef={draft.pollAuthSecretRef}
      bind:pollEtagHeader={draft.pollEtagHeader}
      bind:pollItemsPath={draft.pollItemsPath}
      bind:pollItemIdPath={draft.pollItemIdPath}
      bind:pollUpdatedAtPath={draft.pollUpdatedAtPath}
      bind:pollIntervalSec={draft.pollIntervalSec}
      bind:socketConnectUrl={draft.socketConnectUrl}
      bind:socketHandshakeUrl={draft.socketHandshakeUrl}
      bind:socketAuthSecretRef={draft.socketAuthSecretRef}
      bind:socketAckTemplate={draft.socketAckTemplate}
      bind:socketEventPath={draft.socketEventPath}
      bind:socketEventTypePath={draft.socketEventTypePath}
      {webhookPreviewPath}
      {copiedWebhook}
      bind:webhookSecretRef={draft.webhookSecretRef}
      bind:webhookSignatureHeader={draft.webhookSignatureHeader}
      bind:webhookHmacAlgorithm={draft.webhookHmacAlgorithm}
      bind:webhookChallengeField={draft.webhookChallengeField}
      bind:webhookEventTypePath={draft.webhookEventTypePath}
      oncopywebhook={() => void copyWebhookPath()}
      bind:watchPathsText={draft.watchPathsText}
      bind:watchGlob={draft.watchGlob}
      bind:watchDebounceMs={draft.watchDebounceMs}
    />

    {#if draft.kind === "schedule"}
      <section class="tb-well" data-testid="tb-schedule-config">
        <Field id="tb-sched-preset" label="Schedule preset">
          <Select
            id="tb-sched-preset"
            value={draft.schedulePreset}
            options={SCHEDULE_PRESETS}
            onchange={(v) => {
              draft.schedulePreset = v as SchedulePresetId;
              if (draft.schedulePreset !== "custom") draft.customCron = cronForPreset(draft.schedulePreset, draft.customCron);
            }}
          />
        </Field>
        {#if draft.schedulePreset === "custom"}
          <Field id="tb-cron" label="Cron expression" error={cronErr ?? undefined}>
            <Input id="tb-cron" bind:value={draft.customCron} mono invalid={cronErr !== null} placeholder="*/15 * * * *" />
          </Field>
        {/if}
      </section>
    {:else if draft.kind === "event"}
      <section class="tb-well" data-testid="tb-event-config">
        <Field id="tb-event-name" label="Event pattern" hint="Exact name or glob wildcard (e.g. github.pr.*)">
          <Input id="tb-event-name" bind:value={draft.eventName} mono placeholder="github.pr.opened" data-testid="tb-event-input" />
        </Field>

        <div class="catalog-box">
          <div class="catalog-head">
            <span class="tb-mini-label">Event catalog</span>
            <Input
              id="tb-catalog-search"
              bind:value={catalogQuery}
              placeholder="Filter events…"
              data-testid="tb-catalog-search"
            />
          </div>
          <div class="catalog-chips">
            {#each filteredCatalog as item (item.name)}
              <Chip
                data
                on={draft.eventName === item.name}
                title={item.description}
                onclick={() => selectCatalogEvent(item)}
              >
                {item.name}
              </Chip>
            {/each}
          </div>
        </div>
      </section>
    {:else if draft.kind === "condition"}
      <section class="tb-well" data-testid="tb-condition-config">
        <div class="three-col">
          <Field id="tb-metric" label="Metric">
            <Select
              id="tb-metric"
              value={draft.conditionMetric}
              options={CONDITION_METRIC_OPTIONS}
              onchange={(v) => { draft.conditionMetric = v as ConditionMetric; }}
            />
          </Field>
          <Field id="tb-threshold" label="Threshold">
            <Input id="tb-threshold" bind:value={draft.conditionThreshold} mono placeholder="3" />
          </Field>
          <Field id="tb-window" label="Window (min)">
            <Input id="tb-window" bind:value={draft.conditionWindowMinutes} mono placeholder="60" />
          </Field>
        </div>
      </section>
    {/if}

    <TriggerAdvancedSection
      bind:open={advancedOpen}
      {draft}
      {discoveredTools}
      {toolOptions}
      {parsedSamplePayload}
      {testing}
      {testError}
      {testResult}
      ontestfire={() => void runTestFire()}
    />
  </form>

  {#snippet actions()}
    <Button variant="ghost" onclick={onclose} disabled={submitting}>Cancel</Button>
    <Button
      type="submit"
      form="trigger-builder-form"
      variant="primary"
      icon="check"
      disabled={submitting}
      data-testid="tb-save-btn"
    >
      {submitting ? "Saving…" : isEditingExisting ? "Save trigger" : "Create trigger"}
    </Button>
  {/snippet}
</Overlay>

<style>
  .tb-form { display: flex; flex-direction: column; gap: 14px; }
  .tb-mini-label { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .tb-err {
    display: flex; align-items: center; gap: 8px; padding: 8px 10px;
    border: 1px solid var(--cortex-bad); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint); color: var(--cortex-bad); font-size: var(--cortex-t-xs);
  }
  .source-bar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    overflow-x: auto;
    scrollbar-width: none;
  }
  .source-bar::-webkit-scrollbar { display: none; }
  .source-tab {
    flex: 1 0 auto;
    border: 1px solid transparent;
    border-radius: calc(var(--cortex-r-ctl) - 2px);
    background: transparent;
    color: var(--cortex-text-2);
    font: 500 var(--cortex-t-xs) var(--cortex-font-ui);
    padding: 6px 10px;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease;
  }
  .source-tab:hover { color: var(--cortex-text); }
  .source-tab.active {
    background: var(--cortex-surface-1);
    border-color: var(--cortex-line-strong);
    color: var(--cortex-text);
    font-weight: 600;
  }
  .two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .three-col { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .two-col > :global(*), .three-col > :global(*) { min-width: 0; }
  .tb-well {
    display: flex; flex-direction: column; gap: 10px; padding: 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .catalog-box { display: flex; flex-direction: column; gap: 8px; }
  .catalog-head { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 10px; }
  .catalog-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  @media (max-width: 600px) {
    .two-col, .three-col { grid-template-columns: 1fr; }
  }
</style>
