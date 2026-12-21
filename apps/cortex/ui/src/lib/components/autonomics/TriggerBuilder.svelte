<script lang="ts">
  /**
   * Visual TriggerBuilder drawer for creating, editing, cloning, and 0-token
   * Test-Firing multi-trigger rules (schedule, event, webhook, condition, manual).
   *
   * Design invariants: zero native `<select>`, zero native `title=`, kit `Overlay`
   * + `Select` + `Switch` + `Chip` + `use:tooltip`, semantic `--cortex-*` tokens.
   */
  import { untrack } from "svelte";
  import { SCHEDULE_PRESETS, cronForPreset, schedulePresetForCron, type SchedulePresetId } from "$lib/autonomics.js";
  import { cronProblem } from "$lib/gateway-schedules.js";
  import {
    CONDITION_METRIC_OPTIONS,
    MATCHER_OPERATOR_OPTIONS,
    PROMPT_VARIABLE_CHIPS,
    TRIGGER_KIND_META,
    filterEventCatalog,
    previewPromptTemplate,
    type ConditionMetric,
    type EventCatalogItem,
    type MatcherLogic,
    type MatcherOperator,
    type SimulateTriggerResult,
    type TriggerConfig,
    type TriggerFlowControl,
    type TriggerKind,
    type TriggerMatcherCondition,
    type TriggerRecord,
    type TriggerUpsertPayload,
  } from "$lib/triggers.js";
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

  interface Props {
    open: boolean;
    editing?: TriggerRecord | null;
    defaultAutonomicId?: string;
    autonomics: readonly { readonly id: string; readonly name: string }[];
    catalog: readonly EventCatalogItem[];
    onclose: () => void;
    onsaved?: (trigger: TriggerRecord) => void;
  }

  let { open, editing = null, defaultAutonomicId = "", autonomics, catalog, onclose, onsaved }: Props = $props();

  const isEditingExisting = $derived(Boolean(editing && editing.id));

  let autonomicId = $state("");
  let name = $state("");
  let kind = $state<TriggerKind>("event");
  let enabled = $state(true);

  // Schedule config
  let schedulePreset = $state<SchedulePresetId>("weekdays-9am");
  let customCron = $state("0 9 * * 1-5");
  let timezone = $state("");
  let quietHoursStart = $state("");
  let quietHoursEnd = $state("");

  // Event config
  let eventName = $state("github.pr.opened");
  let catalogQuery = $state("");

  // Webhook config
  let webhookSecretHint = $state("");
  let copiedWebhook = $state(false);

  // Condition config
  let conditionMetric = $state<ConditionMetric>("consecutive_failures");
  let conditionThreshold = $state("3");
  let conditionWindowMinutes = $state("60");

  // Matchers
  let matcherLogic = $state<MatcherLogic>("and");
  let conditions = $state<Array<{ field: string; op: MatcherOperator; valueText: string }>>([]);

  // Flow control
  let cooldownSeconds = $state("");
  let rateLimitPerHour = $state("");
  let dedupeKeyTemplate = $state("");

  // Prompt template
  let promptTemplate = $state("");

  // Live 0-token Test-Fire
  let sampleEventName = $state("");
  let samplePayloadText = $state('{\n  "action": "opened",\n  "pull_request": { "number": 464, "draft": false }\n}');
  let testing = $state(false);
  let testError = $state("");
  let testResult = $state<SimulateTriggerResult | null>(null);

  let submitting = $state(false);
  let error = $state("");

  const autonomicOptions = $derived(
    autonomics.map((a) => ({ value: a.id, label: a.name ? `${a.name} (${a.id})` : a.id })),
  );
  const filteredCatalog = $derived(filterEventCatalog(catalog, catalogQuery));
  const effectiveCron = $derived(cronForPreset(schedulePreset, customCron));
  const cronErr = $derived(kind === "schedule" && schedulePreset === "custom" ? cronProblem(customCron) : null);
  const webhookPreviewPath = $derived(
    editing?.config.webhookPath || `/api/webhooks/triggers/${editing?.id || "<generated-on-save>"}`,
  );

  const parsedSamplePayload = $derived.by((): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } => {
    const raw = samplePayloadText.trim();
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
    promptTemplate.trim()
      ? previewPromptTemplate(promptTemplate, {
          eventName: sampleEventName.trim() || eventName.trim() || kind,
          payload: parsedSamplePayload.ok ? parsedSamplePayload.value : {},
          triggerName: name.trim() || "Untitled trigger",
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

      if (target) {
        autonomicId = target.autonomicId;
        name = target.name;
        kind = target.kind;
        enabled = target.enabled;
        const cron = target.config.cron ?? "0 9 * * 1-5";
        schedulePreset = schedulePresetForCron(cron);
        customCron = cron;
        timezone = target.config.timezone ?? "";
        quietHoursStart = target.config.quietHoursStart ?? "";
        quietHoursEnd = target.config.quietHoursEnd ?? "";
        eventName = target.config.eventName ?? "github.pr.opened";
        webhookSecretHint = target.config.webhookSecretHint ?? "";
        conditionMetric = target.config.conditionMetric ?? "consecutive_failures";
        conditionThreshold = target.config.conditionThreshold !== undefined ? String(target.config.conditionThreshold) : "3";
        conditionWindowMinutes = target.config.conditionWindowMinutes !== undefined ? String(target.config.conditionWindowMinutes) : "60";
        matcherLogic = target.matchers.logic;
        conditions = target.matchers.conditions.map((c) => ({
          field: c.field,
          op: c.op,
          valueText:
            c.value === undefined
              ? ""
              : Array.isArray(c.value)
                ? c.value.join(", ")
                : String(c.value),
        }));
        cooldownSeconds = target.flowControl.cooldownSeconds !== undefined ? String(target.flowControl.cooldownSeconds) : "";
        rateLimitPerHour = target.flowControl.rateLimitPerHour !== undefined ? String(target.flowControl.rateLimitPerHour) : "";
        dedupeKeyTemplate = target.flowControl.dedupeKeyTemplate ?? "";
        promptTemplate = target.promptTemplate;
        const catMatch = catalog.find((c) => c.name === eventName);
        sampleEventName = target.kind === "event" ? eventName : "";
        if (catMatch) {
          samplePayloadText = JSON.stringify(catMatch.samplePayload, null, 2);
        }
      } else {
        autonomicId = defaultAutonomicId || autonomics[0]?.id || "";
        name = "";
        kind = "event";
        enabled = true;
        schedulePreset = "weekdays-9am";
        customCron = "0 9 * * 1-5";
        timezone = "";
        quietHoursStart = "";
        quietHoursEnd = "";
        eventName = "github.pr.opened";
        webhookSecretHint = "";
        conditionMetric = "consecutive_failures";
        conditionThreshold = "3";
        conditionWindowMinutes = "60";
        matcherLogic = "and";
        conditions = [];
        cooldownSeconds = "";
        rateLimitPerHour = "";
        dedupeKeyTemplate = "";
        promptTemplate = "Inspect {{event.name}} triggered by {{trigger.name}} at {{now}}.";
        sampleEventName = "github.pr.opened";
        const firstCat = catalog.find((c) => c.name === "github.pr.opened") ?? catalog[0];
        samplePayloadText = firstCat ? JSON.stringify(firstCat.samplePayload, null, 2) : "{}";
      }
    });
  });

  function selectCatalogEvent(item: EventCatalogItem): void {
    eventName = item.name;
    sampleEventName = item.name;
    samplePayloadText = JSON.stringify(item.samplePayload, null, 2);
    if (!name.trim()) {
      name = `On ${item.name}`;
    }
  }

  function addCondition(): void {
    conditions = [...conditions, { field: "", op: "eq", valueText: "" }];
  }

  function removeCondition(idx: number): void {
    conditions = conditions.filter((_, i) => i !== idx);
  }

  function insertVariable(token: string): void {
    promptTemplate = promptTemplate ? `${promptTemplate}${promptTemplate.endsWith(" ") ? "" : " "}${token}` : token;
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

  function parseConditionValue(op: MatcherOperator, raw: string): unknown {
    if (op === "exists") return undefined;
    const trimmed = raw.trim();
    if (op === "in") return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
    if (op === "gt" || op === "lt") {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : trimmed;
    }
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    const num = Number(trimmed);
    if (trimmed !== "" && Number.isFinite(num) && String(num) === trimmed) return num;
    return trimmed;
  }

  function buildPayload(): TriggerUpsertPayload {
    const config: TriggerConfig =
      kind === "schedule"
        ? {
            cron: effectiveCron,
            ...(timezone.trim() ? { timezone: timezone.trim() } : {}),
            ...(quietHoursStart.trim() ? { quietHoursStart: quietHoursStart.trim() } : {}),
            ...(quietHoursEnd.trim() ? { quietHoursEnd: quietHoursEnd.trim() } : {}),
          }
        : kind === "event"
          ? { eventName: eventName.trim() }
          : kind === "webhook"
            ? { ...(webhookSecretHint.trim() ? { webhookSecretHint: webhookSecretHint.trim() } : {}) }
            : kind === "condition"
              ? {
                  conditionMetric,
                  conditionThreshold: Number(conditionThreshold) || 0,
                  ...(Number(conditionWindowMinutes) > 0 ? { conditionWindowMinutes: Number(conditionWindowMinutes) } : {}),
                }
              : {};

    const flowControl: TriggerFlowControl = {
      ...(cooldownSeconds.trim() !== "" && Number.isFinite(Number(cooldownSeconds))
        ? { cooldownSeconds: Number(cooldownSeconds) }
        : {}),
      ...(rateLimitPerHour.trim() !== "" && Number.isFinite(Number(rateLimitPerHour))
        ? { rateLimitPerHour: Number(rateLimitPerHour) }
        : {}),
      ...(dedupeKeyTemplate.trim() ? { dedupeKeyTemplate: dedupeKeyTemplate.trim() } : {}),
    };

    const validConditions: TriggerMatcherCondition[] = conditions
      .filter((c) => c.field.trim().length > 0)
      .map((c) => ({
        field: c.field.trim(),
        op: c.op,
        ...(c.op !== "exists" ? { value: parseConditionValue(c.op, c.valueText) } : {}),
      }));

    return {
      autonomicId,
      name: name.trim(),
      kind,
      enabled,
      config,
      matchers: { logic: matcherLogic, conditions: validConditions },
      flowControl,
      promptTemplate,
    };
  }

  async function runTestFire(): Promise<void> {
    testError = "";
    testResult = null;
    if (!parsedSamplePayload.ok) {
      testError = parsedSamplePayload.error;
      return;
    }
    testing = true;
    const draft = buildPayload();
    const res = await triggersStore.simulate({
      draft: { ...draft, name: draft.name || "Draft trigger" },
      sampleEvent: {
        name: sampleEventName.trim() || (kind === "event" ? eventName.trim() : undefined),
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
    if (!autonomicId.trim()) {
      error = "Select a target autonomic.";
      return;
    }
    if (!name.trim()) {
      error = "Trigger name is required.";
      return;
    }
    if (kind === "schedule" && cronErr) {
      error = cronErr;
      return;
    }
    if (kind === "event" && !eventName.trim()) {
      error = "Event trigger requires an event name or wildcard.";
      return;
    }

    const payload = buildPayload();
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
  width={640}
  {onclose}
>
  <form id="trigger-builder-form" class="tb-form" onsubmit={handleSubmit} data-testid="trigger-builder-drawer">
    {#if error}
      <div class="tb-err" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

    <section class="tb-sec">
      <span class="tb-sec-label">Trigger kind</span>
      <div class="kind-grid" role="radiogroup" aria-label="Trigger kind">
        {#each TRIGGER_KIND_META as item (item.kind)}
          <button
            type="button"
            class="kind-card"
            class:active={kind === item.kind}
            role="radio"
            aria-checked={kind === item.kind}
            onclick={() => { kind = item.kind; }}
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
          bind:value={autonomicId}
          options={autonomicOptions}
          disabled={isEditingExisting}
          placeholder="Choose autonomic"
          data-testid="tb-autonomic-select"
        />
      </Field>

      <Field id="tb-name" label="Trigger name">
        <Input
          id="tb-name"
          bind:value={name}
          placeholder="PR triage on open"
          required
          data-testid="tb-name-input"
        />
      </Field>
    </div>

    {#if kind === "schedule"}
      <section class="tb-well" data-testid="tb-schedule-config">
        <div class="two-col">
          <Field id="tb-sched-preset" label="Schedule preset">
            <Select
              id="tb-sched-preset"
              value={schedulePreset}
              options={SCHEDULE_PRESETS}
              onchange={(v) => {
                schedulePreset = v as SchedulePresetId;
                if (schedulePreset !== "custom") customCron = cronForPreset(schedulePreset, customCron);
              }}
            />
          </Field>
          <Field id="tb-tz" label="Timezone" hint="Optional IANA zone">
            <Input id="tb-tz" bind:value={timezone} mono placeholder="America/New_York" />
          </Field>
        </div>

        {#if schedulePreset === "custom"}
          <Field id="tb-cron" label="Cron expression" error={cronErr ?? undefined}>
            <Input id="tb-cron" bind:value={customCron} mono invalid={cronErr !== null} placeholder="*/15 * * * *" />
          </Field>
        {/if}

        <div class="two-col">
          <Field id="tb-quiet-start" label="Quiet hours start (UTC)">
            <Input id="tb-quiet-start" bind:value={quietHoursStart} mono placeholder="22:00" />
          </Field>
          <Field id="tb-quiet-end" label="Quiet hours end (UTC)">
            <Input id="tb-quiet-end" bind:value={quietHoursEnd} mono placeholder="07:00" />
          </Field>
        </div>
      </section>
    {:else if kind === "event"}
      <section class="tb-well" data-testid="tb-event-config">
        <Field id="tb-event-name" label="Event pattern" hint="Exact name or glob wildcard (e.g. github.pr.*)">
          <Input id="tb-event-name" bind:value={eventName} mono placeholder="github.pr.opened" data-testid="tb-event-input" />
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
                on={eventName === item.name}
                title={item.description}
                onclick={() => selectCatalogEvent(item)}
              >
                {item.name}
              </Chip>
            {/each}
          </div>
        </div>
      </section>
    {:else if kind === "webhook"}
      <section class="tb-well" data-testid="tb-webhook-config">
        <div class="webhook-path-row">
          <div class="webhook-path-meta">
            <span class="tb-mini-label">Signed endpoint path</span>
            <code class="mono-pill">{webhookPreviewPath}</code>
          </div>
          <Button size="sm" variant="default" icon="copy" onclick={() => void copyWebhookPath()}>
            {copiedWebhook ? "Copied" : "Copy path"}
          </Button>
        </div>
        <Field id="tb-webhook-secret" label="Signing secret label" hint="Verified via x-cortex-signature-256">
          <Input id="tb-webhook-secret" bind:value={webhookSecretHint} mono placeholder="github-webhook-secret" />
        </Field>
      </section>
    {:else if kind === "condition"}
      <section class="tb-well" data-testid="tb-condition-config">
        <div class="three-col">
          <Field id="tb-metric" label="Metric">
            <Select
              id="tb-metric"
              value={conditionMetric}
              options={CONDITION_METRIC_OPTIONS}
              onchange={(v) => { conditionMetric = v as ConditionMetric; }}
            />
          </Field>
          <Field id="tb-threshold" label="Threshold">
            <Input id="tb-threshold" bind:value={conditionThreshold} mono placeholder="3" />
          </Field>
          <Field id="tb-window" label="Window (min)">
            <Input id="tb-window" bind:value={conditionWindowMinutes} mono placeholder="60" />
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
              class:active={matcherLogic === "and"}
              onclick={() => { matcherLogic = "and"; }}
            >
              Match all (AND)
            </button>
            <button
              type="button"
              class="seg-btn"
              class:active={matcherLogic === "or"}
              onclick={() => { matcherLogic = "or"; }}
            >
              Match any (OR)
            </button>
          </div>
          <Button size="sm" variant="ghost" icon="plus" onclick={addCondition} data-testid="tb-add-matcher-btn">
            Add condition
          </Button>
        </div>
      </div>

      {#if conditions.length === 0}
        <p class="tb-muted">
          {kind === "event"
            ? "No payload filters — fires on every matching event."
            : `No payload filters — fires on every matching ${kind} event.`}
        </p>
      {:else}
        <div class="matcher-list">
          {#each conditions as cond, idx (idx)}
            <div class="matcher-row" data-testid="tb-matcher-row-{idx}">
              <Input
                id="tb-m-field-{idx}"
                bind:value={cond.field}
                mono
                placeholder="pull_request.draft"
                aria-label="Field path"
              />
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
          <Input id="tb-cooldown" bind:value={cooldownSeconds} mono placeholder="60" />
        </Field>
        <Field id="tb-ratelimit" label="Rate limit (/hr)">
          <Input id="tb-ratelimit" bind:value={rateLimitPerHour} mono placeholder="20" />
        </Field>
        <Field id="tb-dedupe" label="Dedupe key">
          <Input id="tb-dedupe" bind:value={dedupeKeyTemplate} mono placeholder="pr-&#123;&#123;event.payload.number&#125;&#125;" />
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
        bind:value={promptTemplate}
        rows={3}
        placeholder={"Triage {{event.name}}: {{event.payload.pull_request.title}}"}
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
      {kind}
      {eventName}
      bind:sampleEventName
      bind:samplePayloadText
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
      bind:checked={enabled}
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
  .kind-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; }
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
  .webhook-path-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .webhook-path-meta { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .mono-pill {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    padding: 3px 7px; border-radius: 4px; border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1); color: var(--cortex-text); word-break: break-all;
  }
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
