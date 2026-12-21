<script lang="ts">
  /**
   * Visual TriggerBuilder drawer for creating, editing, cloning, and 0-token
   * Test-Firing multi-trigger rules (delta_poll, socket, webhook, local_watch,
   * schedule, event, condition, manual).
   *
   * Design invariants: zero native `<select>`, zero native `title=`, kit `Overlay`
   * + `Select` + `Switch` + `Chip` + `use:tooltip`, semantic `--cortex-*` tokens.
   */
  import { untrack } from "svelte";
  import { SCHEDULE_PRESETS, cronForPreset, type SchedulePresetId } from "$lib/autonomics.js";
  import { cronProblem } from "$lib/gateway-schedules.js";
  import {
    CONDITION_METRIC_OPTIONS,
    DEFAULT_TRIGGER_PRESETS,
    MATCHER_OPERATOR_OPTIONS,
    PROMPT_VARIABLE_CHIPS,
    TRIGGER_KIND_META,
    filterEventCatalog,
    previewPromptTemplate,
    type ConditionMetric,
    type EventCatalogItem,
    type MatcherOperator,
    type SimulateTriggerResult,
    type TriggerPresetDefinition,
    type TriggerRecord,
  } from "$lib/triggers.js";
  import {
    applyPresetToDraft,
    buildTriggerPayload,
    createTriggerDraft,
    validateTriggerDraft,
    type TriggerBuilderDraft,
  } from "$lib/trigger-builder-draft.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import TriggerTestFirePanel from "./TriggerTestFirePanel.svelte";
  import TriggerTransportFields from "./TriggerTransportFields.svelte";
  import ConnectorTriggerSection from "./ConnectorTriggerSection.svelte";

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
  let catalogQuery = $state("");
  let copiedWebhook = $state(false);
  let testing = $state(false);
  let testError = $state("");
  let testResult = $state<SimulateTriggerResult | null>(null);
  let submitting = $state(false);
  let error = $state("");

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

  const livePromptPreview = $derived(
    draft.promptTemplate.trim()
      ? previewPromptTemplate(draft.promptTemplate, {
          eventName: draft.sampleEventName.trim() || draft.eventName.trim() || draft.kind,
          payload: parsedSamplePayload.ok ? parsedSamplePayload.value : {},
          triggerName: draft.name.trim() || "Untitled trigger",
        })
      : "",
  );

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

  function addCondition(): void {
    draft.conditions = [...draft.conditions, { field: "", op: "eq", valueText: "" }];
  }

  function removeCondition(idx: number): void {
    draft.conditions = draft.conditions.filter((_, i) => i !== idx);
  }

  function insertVariable(token: string): void {
    draft.promptTemplate = draft.promptTemplate
      ? `${draft.promptTemplate}${draft.promptTemplate.endsWith(" ") ? "" : " "}${token}`
      : token;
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
  width={660}
  {onclose}
>
  <form id="trigger-builder-form" class="tb-form" onsubmit={handleSubmit} data-testid="trigger-builder-drawer">
    {#if error}
      <div class="tb-err" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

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
      bind:mcpIntervalSec={draft.mcpIntervalSec}
      bind:mcpCoalesceWindowMs={draft.mcpCoalesceWindowMs}
      bind:mcpMaxConsecutiveFailures={draft.mcpMaxConsecutiveFailures}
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
    />

    <section class="tb-sec">
      <span class="tb-sec-label">Trigger transport</span>
      <div class="kind-grid" role="radiogroup" aria-label="Trigger transport">
        {#each TRIGGER_KIND_META as item (item.kind)}
          <button
            type="button"
            class="kind-card"
            class:active={draft.kind === item.kind}
            role="radio"
            aria-checked={draft.kind === item.kind}
            onclick={() => { draft.kind = item.kind; }}
            data-testid="trigger-kind-{item.kind}"
          >
            <Icon name={item.icon} size="sm" />
            <span class="kind-name">{item.label}</span>
            <span class="kind-hint">{item.hint}</span>
          </button>
        {/each}
      </div>
    </section>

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
        <div class="two-col">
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
          <Field id="tb-tz" label="Timezone" hint="Optional IANA zone">
            <Input id="tb-tz" bind:value={draft.timezone} mono placeholder="America/New_York" />
          </Field>
        </div>

        {#if draft.schedulePreset === "custom"}
          <Field id="tb-cron" label="Cron expression" error={cronErr ?? undefined}>
            <Input id="tb-cron" bind:value={draft.customCron} mono invalid={cronErr !== null} placeholder="*/15 * * * *" />
          </Field>
        {/if}

        <div class="two-col">
          <Field id="tb-quiet-start" label="Quiet hours start (UTC)">
            <Input id="tb-quiet-start" bind:value={draft.quietHoursStart} mono placeholder="22:00" />
          </Field>
          <Field id="tb-quiet-end" label="Quiet hours end (UTC)">
            <Input id="tb-quiet-end" bind:value={draft.quietHoursEnd} mono placeholder="07:00" />
          </Field>
        </div>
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

    <section class="tb-sec" data-testid="tb-matchers-section">
      <div class="sec-bar">
        <span class="tb-sec-label">Payload matchers</span>
        <div class="sec-bar-right">
          <div class="logic-seg" role="group" aria-label="Matcher logic">
            <button
              type="button"
              class="seg-btn"
              class:active={draft.matcherLogic === "and"}
              onclick={() => { draft.matcherLogic = "and"; }}
            >
              Match all (AND)
            </button>
            <button
              type="button"
              class="seg-btn"
              class:active={draft.matcherLogic === "or"}
              onclick={() => { draft.matcherLogic = "or"; }}
            >
              Match any (OR)
            </button>
          </div>
          <Button size="sm" variant="ghost" icon="plus" onclick={addCondition} data-testid="tb-add-matcher-btn">
            Add condition
          </Button>
        </div>
      </div>

      {#if draft.conditions.length === 0}
        <p class="tb-muted">No payload filters — fires on every matching {draft.kind} stimulus.</p>
      {:else}
        <div class="matcher-list">
          {#each draft.conditions as cond, idx (idx)}
            <div class="matcher-row" data-testid="tb-matcher-row-{idx}">
              <Input id="tb-m-field-{idx}" bind:value={cond.field} mono placeholder="pull_request.draft" aria-label="Field path" />
              <Select
                id="tb-m-op-{idx}"
                value={cond.op}
                options={MATCHER_OPERATOR_OPTIONS}
                onchange={(v) => { cond.op = v as MatcherOperator; }}
                aria-label="Operator"
              />
              {#if cond.op !== "exists"}
                <Input
                  id="tb-m-val-{idx}"
                  bind:value={cond.valueText}
                  mono
                  placeholder={cond.op === "in" ? "main, dev" : "false"}
                  aria-label="Expected value"
                />
              {:else}
                <span class="exists-pill">present</span>
              {/if}
              <IconButton icon="trash" label="Remove condition" size="sm" onclick={() => removeCondition(idx)} />
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <section class="tb-sec">
      <span class="tb-sec-label">Flow control</span>
      <div class="three-col">
        <Field id="tb-cooldown" label="Cooldown (s)">
          <Input id="tb-cooldown" bind:value={draft.cooldownSeconds} mono placeholder="60" />
        </Field>
        <Field id="tb-ratelimit" label="Rate limit (/hr)">
          <Input id="tb-ratelimit" bind:value={draft.rateLimitPerHour} mono placeholder="20" />
        </Field>
        <Field id="tb-dedupe" label="Dedupe key">
          <Input id="tb-dedupe" bind:value={draft.dedupeKeyTemplate} mono placeholder="pr-&#123;&#123;event.payload.number&#125;&#125;" />
        </Field>
      </div>
    </section>

    <section class="tb-sec">
      <div class="sec-bar">
        <span class="tb-sec-label">Prompt template</span>
        <div class="var-chips">
          {#each PROMPT_VARIABLE_CHIPS as chip (chip.token)}
            <Chip data title={`Insert ${chip.token}`} onclick={() => insertVariable(chip.token)}>
              {chip.label}
            </Chip>
          {/each}
        </div>
      </div>
      <Textarea
        id="tb-prompt"
        bind:value={draft.promptTemplate}
        rows={3}
        placeholder={"Triage {{event.name}}: {{event.payload.title}}"}
        data-testid="tb-prompt-input"
      />
      {#if livePromptPreview}
        <div class="prompt-preview" data-testid="tb-prompt-preview">
          <span class="tb-mini-label">Live preview</span>
          <p class="preview-text">{livePromptPreview}</p>
        </div>
      {/if}
    </section>

    <TriggerTestFirePanel
      kind={draft.kind}
      eventName={draft.eventName}
      bind:sampleEventName={draft.sampleEventName}
      bind:samplePayloadText={draft.samplePayloadText}
      payloadError={!parsedSamplePayload.ok ? parsedSamplePayload.error : undefined}
      {testing}
      {testError}
      {testResult}
      ontestfire={() => void runTestFire()}
    />

    <Switch
      id="tb-enabled"
      label="Trigger enabled"
      hint="Paused triggers stay saved and can still be tested with Test-Fire."
      bind:checked={draft.enabled}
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
  .tb-form { display: flex; flex-direction: column; gap: 16px; }
  .tb-sec { display: flex; flex-direction: column; gap: 8px; }
  .tb-sec-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .tb-mini-label { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .tb-muted { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .tb-err {
    display: flex; align-items: center; gap: 8px; padding: 8px 10px;
    border: 1px solid var(--cortex-bad); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint); color: var(--cortex-bad); font-size: var(--cortex-t-xs);
  }
  .kind-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .kind-card {
    display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
    padding: 8px 9px; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
    color: var(--cortex-text-2); cursor: pointer; text-align: left;
    transition: border-color var(--cortex-d-fast) ease, background-color var(--cortex-d-fast) ease;
  }
  .kind-card:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .kind-card.active {
    border-color: var(--cortex-accent); background: var(--cortex-surface-3); color: var(--cortex-text);
  }
  .kind-name { font-size: var(--cortex-t-xs); font-weight: 600; }
  .kind-hint { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); line-height: 1.25; }
  .two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .three-col { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .tb-well {
    display: flex; flex-direction: column; gap: 10px; padding: 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .catalog-box { display: flex; flex-direction: column; gap: 8px; }
  .catalog-head { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 10px; }
  .catalog-chips, .var-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .sec-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .sec-bar-right { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .logic-seg {
    display: inline-flex; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    overflow: hidden; background: var(--cortex-surface-2);
  }
  .seg-btn {
    border: 0; background: transparent; color: var(--cortex-text-2);
    font-size: var(--cortex-t-2xs); padding: 4px 8px; cursor: pointer;
  }
  .seg-btn.active { background: var(--cortex-surface-3); color: var(--cortex-text); font-weight: 600; }
  .matcher-list { display: flex; flex-direction: column; gap: 6px; }
  .matcher-row {
    display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) minmax(0, 1.2fr) auto;
    gap: 6px; align-items: center;
  }
  .exists-pill {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3); padding: 0 8px;
  }
  .prompt-preview {
    display: flex; flex-direction: column; gap: 3px; padding: 8px 10px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .preview-text {
    margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    color: var(--cortex-text); white-space: pre-wrap; word-break: break-word; line-height: 1.4;
  }
  @media (max-width: 600px) {
    .kind-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .two-col, .three-col, .matcher-row { grid-template-columns: 1fr; }
  }
</style>
