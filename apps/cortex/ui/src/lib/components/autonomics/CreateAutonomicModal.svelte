<script lang="ts">
  /**
   * Modal form for creating or editing a Cortex Autonomic (`BotHomeManifest`).
   * Uses kit `Overlay`, `Select` (no native `<select>`), `Input`, `Textarea`,
   * `Switch`, `Field`, `Badge`, and `use:tooltip` (no native `title=`).
   */
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import {
    POSTURE_OPTIONS,
    TRIGGER_MODE_OPTIONS,
    policySummaryToPosture,
    postureToAutonomy,
    simulateTriggerApi,
    slugifyAutonomicId,
    validateAutonomicDraft,
    type AutonomicEntry,
    type AutonomicPosture,
    type AutonomicTriggerConfig,
    type AutonomicTriggerMode,
    type TriggerSimulationResponse,
  } from "$lib/autonomics.js";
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

  interface Props {
    open: boolean;
    editing?: AutonomicEntry | null;
    onclose: () => void;
    onsaved?: (entry: AutonomicEntry) => void;
  }

  let { open, editing = null, onclose, onsaved }: Props = $props();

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
  let triggerMode = $state<AutonomicTriggerMode>("manual");
  let schedule = $state("0 9 * * 1-5");
  let eventName = $state("");
  let ruleId = $state("");
  let enabled = $state(true);

  let providers = $state<Array<{ value: string; label: string }>>([
    { value: "anthropic", label: "Anthropic" },
    { value: "openai", label: "OpenAI" },
    { value: "gemini", label: "Google Gemini" },
    { value: "ollama", label: "Ollama (local)" },
  ]);
  let modelOptions = $state<Array<{ value: string; label: string }>>([]);
  let loadingModels = $state(false);

  let submitting = $state(false);
  let error = $state("");

  let simulating = $state(false);
  let simError = $state("");
  let simResult = $state<TriggerSimulationResponse | null>(null);

  async function loadProviders(): Promise<void> {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/models/providers`);
      if (!res.ok) return;
      const body = (await res.json()) as { providers?: ReadonlyArray<{ id: string; label: string }> };
      if (Array.isArray(body.providers) && body.providers.length > 0) {
        providers = body.providers.map((p) => ({ value: p.id, label: p.label }));
      }
    } catch {
      // Keep fallback provider options
    }
  }

  async function loadModels(targetProvider: string): Promise<void> {
    if (!targetProvider) return;
    loadingModels = true;
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/models/${encodeURIComponent(targetProvider)}`);
      if (!res.ok) {
        modelOptions = [];
        return;
      }
      const body = (await res.json()) as {
        models?: ReadonlyArray<{ name: string; label: string }>;
        default?: string | null;
      };
      const rows = Array.isArray(body.models) ? body.models : [];
      modelOptions = rows.map((m) => ({ value: m.name, label: m.label || m.name }));
      if (!model && body.default) {
        model = body.default;
      } else if (!model && modelOptions.length > 0) {
        model = modelOptions[0]!.value;
      }
    } catch {
      modelOptions = [];
    } finally {
      loadingModels = false;
    }
  }

  $effect(() => {
    if (!open) return;
    error = "";
    simError = "";
    simResult = null;
    if (editing) {
      name = editing.name;
      id = editing.id;
      idTouched = true;
      description = editing.description ?? "";
      systemPrompt = editing.systemPrompt ?? "";
      prompt = editing.prompt ?? "";
      provider = editing.provider ?? "anthropic";
      model = editing.model ?? "";
      posture = policySummaryToPosture(editing.policySummary);
      triggerMode = editing.trigger?.mode ?? "manual";
      schedule = editing.trigger?.schedule ?? "0 9 * * 1-5";
      eventName = editing.trigger?.event ?? "";
      ruleId = editing.trigger?.ruleId ?? "";
      enabled = editing.status !== "paused";
    } else {
      name = "";
      id = "";
      idTouched = false;
      description = "";
      systemPrompt = "";
      prompt = "";
      provider = "anthropic";
      model = "";
      posture = "read-only";
      triggerMode = "manual";
      schedule = "0 9 * * 1-5";
      eventName = "";
      ruleId = "";
      enabled = true;
    }
    void loadProviders();
    void loadModels(provider);
  });

  function onNameInput(): void {
    if (!isEditing && !idTouched) {
      id = slugifyAutonomicId(name);
    }
  }

  function onProviderChange(nextProvider: string): void {
    provider = nextProvider;
    model = "";
    void loadModels(nextProvider);
  }

  async function runSimulate(): Promise<void> {
    simError = "";
    simResult = null;
    simulating = true;
    const targetRuleId = ruleId.trim() || (id.trim() ? `${id.trim()}-event` : undefined);
    const res = await simulateTriggerApi({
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
    const draftError = validateAutonomicDraft({
      id,
      name,
      triggerMode,
      schedule,
      eventName,
      editing: isEditing,
    });
    if (draftError) {
      error = draftError;
      return;
    }

    const trigger: AutonomicTriggerConfig =
      triggerMode === "schedule"
        ? { mode: "schedule", schedule: schedule.trim() }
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
  width={560}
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
          bind:value={provider}
          options={providers}
          onchange={onProviderChange}
        />
      </Field>

      <Field
        id="autonomic-model"
        label="Model"
        hint={loadingModels ? "Loading models…" : modelOptions.length === 0 ? "Enter a model id" : undefined}
      >
        {#if modelOptions.length > 0}
          <Select
            id="autonomic-model"
            bind:value={model}
            options={modelOptions}
            placeholder="Select a model"
          />
        {:else}
          <Input
            id="autonomic-model"
            bind:value={model}
            mono
            placeholder="claude-sonnet-4-20250514"
          />
        {/if}
      </Field>
    </div>

    <div class="two-col">
      <Field id="autonomic-posture" label="Policy posture">
        <Select
          id="autonomic-posture"
          bind:value={posture}
          options={POSTURE_OPTIONS}
          onchange={(v) => { posture = v as AutonomicPosture; }}
        />
      </Field>

      <Field id="autonomic-trigger-mode" label="Trigger rule">
        <Select
          id="autonomic-trigger-mode"
          bind:value={triggerMode}
          options={TRIGGER_MODE_OPTIONS}
          onchange={(v) => { triggerMode = v as AutonomicTriggerMode; }}
        />
      </Field>
    </div>

    {#if triggerMode === "schedule"}
      <Field
        id="autonomic-schedule"
        label="Cron expression"
        hint="5-field cron (e.g. 0 9 * * 1-5 for weekdays at 09:00)"
      >
        <Input id="autonomic-schedule" bind:value={schedule} mono placeholder="0 9 * * 1-5" />
      </Field>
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
            <Badge tone="ok">{simResult.simulation.firedCount} fired</Badge>
            <Badge tone="io">{simResult.simulation.suppressedCount} suppressed</Badge>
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
  .event-box {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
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
