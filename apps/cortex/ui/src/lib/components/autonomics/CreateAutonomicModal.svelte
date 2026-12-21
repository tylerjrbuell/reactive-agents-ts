<script lang="ts">
  /**
   * Modal form for creating or editing a Cortex Autonomic (`BotHomeManifest`).
   * Reuses the shared Cortex provider catalog (`$lib/providers.js`), model loader
   * (`$lib/framework-models.js`), cron validator (`$lib/gateway-schedules.js`),
   * and kit `Overlay`, `Select` (no native `<select>`), `Input`, `Textarea`,
   * `Switch`, `Field`, `Badge`.
   */
  import { untrack } from "svelte";
  import {
    SCHEDULE_PRESETS,
    TRIGGER_MODE_OPTIONS,
    cronForPreset,
    policySummaryToPosture,
    postureToAutonomy,
    resolveAutonomicTriggerMode,
    schedulePresetForCron,
    slugifyAutonomicId,
    validateAutonomicDraft,
    type AutonomicEntry,
    type AutonomicPosture,
    type AutonomicTriggerConfig,
    type AutonomicTriggerMode,
    type SchedulePresetId,
  } from "$lib/autonomics.js";
  import ToolPosturePicker from "$lib/components/ToolPosturePicker.svelte";
  import {
    simulateTriggers,
    suppressedCountOf,
    type SimulateTriggerResponse,
  } from "$lib/trigger-simulation.js";
  import { fetchModelsForProvider, modelSelectOption } from "$lib/framework-models.js";
  import { cronProblem } from "$lib/gateway-schedules.js";
  import { PROVIDER_FALLBACK, loadProviders } from "$lib/providers.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import type { AutonomicDraftPrefill } from "$lib/chat-inline-cards.js";

  interface Props {
    open: boolean;
    editing?: AutonomicEntry | null;
    /** Prefill values for Create mode (e.g. from Chat inline `AutonomicCreateCard` Edit action). */
    prefill?: AutonomicDraftPrefill | null;
    onclose: () => void;
    onsaved?: (entry: AutonomicEntry) => void;
  }

  let { open, editing = null, prefill = null, onclose, onsaved }: Props = $props();

  const isEditing = $derived(editing !== null);

  let name = $state("");
  let id = $state("");
  let idTouched = $state(false);
  let description = $state("");
  let systemPrompt = $state("");
  let prompt = $state("");
  let provider = $state("anthropic");
  let model = $state("");
  let posture = $state<AutonomicPosture>("read-only");
  let triggerMode = $state<AutonomicTriggerMode>("schedule");
  let schedulePreset = $state<SchedulePresetId>("weekdays-9am");
  let customCron = $state("0 9 * * 1-5");
  let eventName = $state("");
  let ruleId = $state("");
  let enabled = $state(true);

  let providers = $state<Array<{ value: string; label: string }>>(
    PROVIDER_FALLBACK.map((p) => ({ value: p.id, label: p.label })),
  );
  let modelOptions = $state<Array<{ value: string; label: string; group?: string }>>([]);
  let loadingModels = $state(false);
  let modelNote = $state("");
  let modelReqSeq = 0;

  let submitting = $state(false);
  let error = $state("");

  let simulating = $state(false);
  let simError = $state("");
  let simResult = $state<SimulateTriggerResponse | null>(null);

  const effectiveCron = $derived(cronForPreset(schedulePreset, customCron));
  const customCronError = $derived(
    triggerMode === "schedule" && schedulePreset === "custom" ? cronProblem(customCron) : null,
  );
  const explicitPolicy = $derived(postureToAutonomy("explicit").tools ?? {});
  const explicitToolLists = $derived.by(() => {
    const existing = editing?.policySummary;
    if (isEditing && existing && existing.defaultAction === "deny") {
      return {
        allow: existing.allowedTools,
        requireApproval: existing.requireApprovalTools,
      };
    }
    return {
      allow: explicitPolicy.allow ?? [],
      requireApproval: explicitPolicy.requireApproval ?? [],
    };
  });
  const explicitCount = $derived(
    explicitToolLists.allow.length + explicitToolLists.requireApproval.length,
  );

  async function ensureProviders(): Promise<void> {
    const list = await loadProviders();
    providers = list.map((p) => ({ value: p.id, label: p.label }));
  }

  async function loadModelsFor(targetProvider: string, preserveCurrentModel: boolean): Promise<void> {
    const seq = ++modelReqSeq;
    loadingModels = true;
    modelNote = "";
    const result = await fetchModelsForProvider(targetProvider);
    if (seq !== modelReqSeq) return;
    loadingModels = false;
    modelOptions = result.options.map(modelSelectOption);
    modelNote = result.note ?? result.error ?? "";
    if (preserveCurrentModel && model.trim()) {
      return;
    }
    if (result.default) {
      model = result.default;
    } else if (result.options.length > 0) {
      model = result.options[0]!.value;
    } else {
      model = "";
    }
  }

  // Initialize form ONLY when the modal transitions open (never re-run on field edits like `provider`).
  $effect(() => {
    const isOpen = open;
    const target = editing;
    const draft = prefill;
    if (!isOpen) return;

    untrack(() => {
      error = "";
      simError = "";
      simResult = null;
      let initialProvider = "anthropic";
      let hasExistingModel = false;

      if (target) {
        name = target.name;
        id = target.id;
        idTouched = true;
        description = target.description ?? "";
        systemPrompt = target.systemPrompt ?? "";
        prompt = target.prompt ?? "";
        initialProvider = target.provider ?? "anthropic";
        provider = initialProvider;
        model = target.model ?? "";
        hasExistingModel = Boolean(model.trim());
        posture = target.toolPosture ?? policySummaryToPosture(target.policySummary);
        triggerMode = resolveAutonomicTriggerMode(target);
        const savedCron = target.trigger?.schedule ?? target.schedule ?? "0 9 * * 1-5";
        schedulePreset = schedulePresetForCron(savedCron);
        customCron = savedCron;
        eventName = target.trigger?.event ?? "";
        ruleId = target.trigger?.ruleId ?? "";
        enabled = target.status !== "paused";
      } else if (draft) {
        name = draft.name;
        id = draft.id;
        idTouched = Boolean(draft.id);
        description = draft.description;
        systemPrompt = draft.systemPrompt;
        prompt = draft.prompt;
        initialProvider = draft.provider || "anthropic";
        provider = initialProvider;
        model = draft.model;
        hasExistingModel = Boolean(model.trim());
        posture = draft.toolPosture;
        triggerMode = draft.triggerMode;
        const draftCron = draft.schedule || "0 9 * * 1-5";
        schedulePreset = schedulePresetForCron(draftCron);
        customCron = draftCron;
        eventName = draft.event;
        ruleId = draft.ruleId;
        enabled = draft.enabled;
      } else {
        name = "";
        id = "";
        idTouched = false;
        description = "";
        systemPrompt = "";
        prompt = "";
        provider = initialProvider;
        model = "";
        posture = "read-only";
        triggerMode = "schedule";
        schedulePreset = "weekdays-9am";
        customCron = "0 9 * * 1-5";
        eventName = "";
        ruleId = "";
        enabled = true;
      }

      void ensureProviders();
      void loadModelsFor(initialProvider, hasExistingModel);
    });
  });

  function onNameInput(): void {
    if (!isEditing && !idTouched) {
      id = slugifyAutonomicId(name);
    }
  }

  function onProviderChange(nextProvider: string): void {
    provider = nextProvider;
    model = "";
    void loadModelsFor(nextProvider, false);
  }

  function onSchedulePresetChange(next: string): void {
    const preset = next as SchedulePresetId;
    schedulePreset = preset;
    if (preset !== "custom") {
      customCron = cronForPreset(preset, customCron);
    }
  }

  async function runSimulate(): Promise<void> {
    simError = "";
    simResult = null;
    simulating = true;
    const targetRuleId = ruleId.trim() || (id.trim() ? `${id.trim()}-event` : undefined);
    const res = await simulateTriggers({
      ...(targetRuleId ? { ruleId: targetRuleId } : {}),
      maxSamples: 5,
    });
    simulating = false;
    if (!res.ok) {
      simError = res.error;
      return;
    }
    simResult = res.data;
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    error = "";
    const cron = effectiveCron;
    const draftError = validateAutonomicDraft({
      id,
      name,
      triggerMode,
      schedule: cron,
      eventName,
      editing: isEditing,
    });
    if (draftError) {
      error = draftError;
      return;
    }

    const trigger: AutonomicTriggerConfig =
      triggerMode === "schedule"
        ? { mode: "schedule", schedule: cron }
        : triggerMode === "event"
          ? {
              mode: "event",
              event: eventName.trim(),
              ruleId: ruleId.trim() || `${id.trim()}-event`,
            }
          : { mode: "manual" };

    const payload = {
      ...(isEditing ? {} : { id: id.trim() }),
      name: name.trim(),
      description: description.trim(),
      systemPrompt: systemPrompt.trim(),
      prompt: prompt.trim(),
      provider,
      ...(model.trim() ? { model: model.trim() } : {}),
      enabled,
      toolPosture: posture,
      autonomy: postureToAutonomy(posture),
      trigger,
    };

    submitting = true;
    const res = isEditing && editing
      ? await autonomicsStore.update(editing.id, payload)
      : await autonomicsStore.create(payload);
    submitting = false;

    if (!res.ok) {
      error = res.error;
      return;
    }
    void botInboxStore.refresh();
    onsaved?.(res.data.autonomic);
    onclose();
  }
</script>

<Overlay
  {open}
  title={isEditing ? `Edit ${editing?.id}` : "New autonomic"}
  kind="modal"
  width={580}
  {onclose}
>
  <form id="create-autonomic-form" class="autonomic-form" onsubmit={handleSubmit} data-testid="create-autonomic-modal">
    {#if error}
      <div class="form-error" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

    <div class="two-col">
      <Field id="autonomic-name" label="Name">
        <Input
          id="autonomic-name"
          bind:value={name}
          oninput={onNameInput}
          placeholder="PR triage"
          required
        />
      </Field>

      <Field
        id="autonomic-id"
        label="ID"
        hint={isEditing ? "Immutable identifier" : "Auto-slugged from name"}
      >
        <Input
          id="autonomic-id"
          bind:value={id}
          mono
          disabled={isEditing}
          oninput={() => { idTouched = true; }}
          placeholder="pr-triage"
          required
        />
      </Field>
    </div>

    <Field id="autonomic-desc" label="Description">
      <Input
        id="autonomic-desc"
        bind:value={description}
        placeholder="Reviews incoming PRs and flags risky changes"
      />
    </Field>

    <Field id="autonomic-system-prompt" label="Role and instructions">
      <Textarea
        id="autonomic-system-prompt"
        bind:value={systemPrompt}
        rows={3}
        placeholder="You are a careful reviewer. Summarize risks concisely and escalate uncertain changes."
      />
    </Field>

    <Field id="autonomic-prompt" label="Default run prompt">
      <Input
        id="autonomic-prompt"
        bind:value={prompt}
        placeholder="Check open items and report anything requiring attention."
      />
    </Field>

    <div class="two-col">
      <Field id="autonomic-provider" label="Provider">
        <Select
          id="autonomic-provider"
          value={provider}
          options={providers}
          onchange={onProviderChange}
          data-testid="autonomic-provider-select"
        />
      </Field>

      <Field
        id="autonomic-model"
        label="Model"
        hint={loadingModels ? "Loading models…" : modelNote || (modelOptions.length === 0 ? "Enter a model id" : undefined)}
      >
        {#if modelOptions.length > 0}
          <Select
            id="autonomic-model"
            bind:value={model}
            options={modelOptions}
            placeholder="Select a model"
            data-testid="autonomic-model-select"
          />
        {:else}
          <Input
            id="autonomic-model"
            bind:value={model}
            mono
            placeholder="Model identifier"
            data-testid="autonomic-model-input"
          />
        {/if}
      </Field>
    </div>

    <Field id="autonomic-posture" label="Tool posture">
      <ToolPosturePicker
        variant="inline"
        value={posture}
        {explicitCount}
        onchange={(v) => { posture = v; }}
        testId="autonomic-tool-posture"
      />
      {#if posture === "explicit"}
        <p class="sim-hint" data-testid="autonomic-explicit-summary">
          Allow: {explicitToolLists.allow.join(", ") || "none"} · Approval: {explicitToolLists.requireApproval.join(", ") || "none"}
        </p>
      {/if}
    </Field>

    <Field id="autonomic-trigger-mode" label="Trigger rule">
      <Select
        id="autonomic-trigger-mode"
        bind:value={triggerMode}
        options={TRIGGER_MODE_OPTIONS}
        onchange={(v) => { triggerMode = v as AutonomicTriggerMode; }}
        data-testid="autonomic-trigger-mode-select"
      />
    </Field>

    {#if triggerMode === "schedule"}
      <div class="schedule-box">
        <Field id="autonomic-schedule-preset" label="Schedule">
          <Select
            id="autonomic-schedule-preset"
            value={schedulePreset}
            options={SCHEDULE_PRESETS}
            onchange={onSchedulePresetChange}
            data-testid="autonomic-schedule-preset-select"
          />
        </Field>

        {#if schedulePreset === "custom"}
          <Field
            id="autonomic-schedule"
            label="Custom cron expression"
            error={customCronError ?? undefined}
            hint={customCronError ? undefined : "5 fields: minute hour day month weekday"}
          >
            <Input
              id="autonomic-schedule"
              bind:value={customCron}
              mono
              invalid={customCronError !== null}
              placeholder="0 9 * * 1-5"
              data-testid="autonomic-custom-cron-input"
            />
          </Field>
        {/if}

        <div class="cron-preview" data-testid="autonomic-cron-preview">
          <span class="cron-preview-label">Cron</span>
          <code class="cron-preview-code">{effectiveCron || "—"}</code>
        </div>
      </div>
    {:else if triggerMode === "event"}
      <div class="event-box">
        <div class="two-col">
          <Field id="autonomic-event" label="Event name">
            <Input id="autonomic-event" bind:value={eventName} mono placeholder="github.pr.opened" />
          </Field>
          <Field id="autonomic-rule-id" label="Rule ID" hint="Optional StimulusPipeline rule id">
            <Input id="autonomic-rule-id" bind:value={ruleId} mono placeholder="{id || 'bot'}-event" />
          </Field>
        </div>

        <div class="sim-row">
          <Button
            size="sm"
            variant="default"
            icon="play"
            disabled={simulating}
            onclick={() => void runSimulate()}
            data-testid="autonomic-simulate-btn"
          >
            {simulating ? "Simulating…" : "Simulate"}
          </Button>
          <span class="sim-hint">Dry-run against recorded StimulusPipeline events (zero tokens).</span>
        </div>

        {#if simError}
          <p class="sim-err" role="alert">{simError}</p>
        {:else if simResult}
          <div class="sim-result" data-testid="autonomic-simulate-result">
            <Badge tone="neutral">{simResult.eventCount} events</Badge>
            <Badge tone="ok">{simResult.simulation.wouldFire} fired</Badge>
            <Badge tone="io">{suppressedCountOf(simResult.simulation)} suppressed</Badge>
          </div>
        {/if}
      </div>
    {/if}

    <Switch
      id="autonomic-enabled"
      label="Enable immediately"
      hint="Paused autonomics stay saved without running on schedule."
      bind:checked={enabled}
    />
  </form>

  {#snippet actions()}
    <Button variant="ghost" onclick={onclose} disabled={submitting}>Cancel</Button>
    <Button
      type="submit"
      form="create-autonomic-form"
      variant="primary"
      icon={isEditing ? "check" : "plus"}
      disabled={submitting}
      data-testid="autonomic-submit-btn"
    >
      {submitting ? "Saving…" : isEditing ? "Save changes" : "Create autonomic"}
    </Button>
  {/snippet}
</Overlay>

<style>
  .autonomic-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .form-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--cortex-bad);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .schedule-box,
  .event-box {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .cron-preview {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .cron-preview-label {
    color: var(--cortex-text-3);
  }
  .cron-preview-code {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    padding: 1px 6px;
    border-radius: 4px;
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .sim-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .sim-hint {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .sim-err {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-bad);
  }
  .sim-result {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  @media (max-width: 560px) {
    .two-col {
      grid-template-columns: 1fr;
    }
  }
</style>
