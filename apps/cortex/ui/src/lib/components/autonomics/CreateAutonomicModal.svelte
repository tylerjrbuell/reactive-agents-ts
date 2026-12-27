<script lang="ts">
  /**
   * 2-Column Studio Modal (~760px) for creating or editing a Cortex Autonomic (WHO).
   *
   * Decoupled from schedule/trigger/default-run-prompt clutter:
   * - Left (~58%): Identity & SOUL (inline-editable name, muted mono ID pill,
   *   1-line Purpose, non-clobbering Starter Archetype chips, spacious SOUL editor).
   * - Right (~42%): Capabilities & Guardrails (Default provider & model,
   *   3-mode Tool Posture with live reachable-tool count, Memory defaults,
   *   optional Budget guardrail).
   */
  import { untrack } from "svelte";
  import {
    policySummaryToPosture,
    postureToAutonomy,
    slugifyAutonomicId,
    validateAutonomicDraft,
    type AutonomicBudgetConfig,
    type AutonomicEntry,
    type AutonomicPosture,
  } from "$lib/autonomics.js";
  import {
    AUTONOMIC_ARCHETYPES,
    applyArchetypeToDraft,
    type AutonomicArchetype,
  } from "$lib/reflexes.js";
  import type { BotRole } from "$lib/fleet-team.js";
  import EffectivePolicyStrip from "$lib/components/policy/EffectivePolicyStrip.svelte";
  import PostureControl from "$lib/components/policy/PostureControl.svelte";
  import { resolveEffectivePolicyView } from "$lib/effective-policy.js";
  import { fetchModelsForProvider, modelSelectOption } from "$lib/framework-models.js";
  import { PROVIDER_FALLBACK, loadProviders } from "$lib/providers.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { getDefaultModel, getDefaultProvider, getDefaultToolPosture } from "$lib/stores/settings.js";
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
  let purposeEditedByUser = $state(false);
  let systemPrompt = $state("");
  let soulEditedByUser = $state(false);
  let selectedArchetype = $state<AutonomicArchetype["id"] | null>(null);
  let role = $state<BotRole>("specialist");

  let provider = $state(getDefaultProvider() || "anthropic");
  let model = $state(getDefaultModel());
  let posture = $state<AutonomicPosture>(getDefaultToolPosture());
  let memoryEnabled = $state(true);
  let memoryPinnedCore = $state(true);
  let memoryAutoTidy = $state(true);
  let maxCostPerRun = $state("");
  let maxCostPerDay = $state("");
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
  const autonomicPolicyView = $derived(
    resolveEffectivePolicyView({
      surface: "bot",
      config: {
        toolPosture: posture,
        role,
        tools: explicitToolLists.allow,
      },
    }),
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
    if (preserveCurrentModel && model.trim()) return;
    if (result.default) {
      model = result.default;
    } else if (result.options.length > 0) {
      model = result.options[0]!.value;
    } else {
      model = "";
    }
  }

  $effect(() => {
    const isOpen = open;
    const target = editing;
    const draft = prefill;
    if (!isOpen) return;

    untrack(() => {
      error = "";
      selectedArchetype = null;
      const defaultProvider = getDefaultProvider() || "anthropic";
      const defaultModel = getDefaultModel().trim();
      let initialProvider = defaultProvider;
      let hasExistingModel = false;
      if (target) {
        name = target.name;
        id = target.id;
        idTouched = true;
        description = target.description ?? "";
        purposeEditedByUser = Boolean(description.trim());
        systemPrompt = target.systemPrompt ?? "";
        soulEditedByUser = Boolean(systemPrompt.trim());
        initialProvider = target.provider ?? defaultProvider;
        provider = initialProvider;
        model = target.model ?? "";
        hasExistingModel = Boolean(model.trim());
        posture = target.toolPosture ?? policySummaryToPosture(target.policySummary);
        role = target.role ?? "specialist";
        memoryEnabled = target.memory?.enabled ?? true;
        memoryPinnedCore = target.memory?.pinnedCore ?? true;
        memoryAutoTidy = target.memory?.autoTidy ?? true;
        maxCostPerRun = target.budget?.costLimit !== undefined ? String(target.budget.costLimit) : "";
        maxCostPerDay = target.budget?.dailyCostLimit !== undefined ? String(target.budget.dailyCostLimit) : "";
        enabled = target.status !== "paused";
      } else if (draft) {
        name = draft.name;
        id = draft.id;
        idTouched = Boolean(draft.id);
        description = draft.description;
        purposeEditedByUser = Boolean(draft.description.trim());
        systemPrompt = draft.systemPrompt;
        soulEditedByUser = Boolean(draft.systemPrompt.trim());
        initialProvider = draft.provider || defaultProvider;
        provider = initialProvider;
        model = draft.model || (draft.provider ? "" : defaultModel);
        hasExistingModel = Boolean(model.trim());
        posture = draft.toolPosture;
        role = "specialist";
        memoryEnabled = true;
        memoryPinnedCore = true;
        memoryAutoTidy = true;
        maxCostPerRun = "";
        maxCostPerDay = "";
        enabled = draft.enabled;
      } else {
        name = "";
        id = "";
        idTouched = false;
        description = "";
        purposeEditedByUser = false;
        systemPrompt = "";
        soulEditedByUser = false;
        provider = initialProvider;
        model = defaultModel;
        hasExistingModel = Boolean(defaultModel);
        posture = getDefaultToolPosture();
        role = "specialist";
        memoryEnabled = true;
        memoryPinnedCore = true;
        memoryAutoTidy = true;
        maxCostPerRun = "";
        maxCostPerDay = "";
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

  function applyArchetype(arch: AutonomicArchetype): void {
    selectedArchetype = arch.id;
    const next = applyArchetypeToDraft(
      { description, systemPrompt, posture, role },
      arch,
      { soulEditedByUser, purposeEditedByUser },
    );
    description = next.description;
    systemPrompt = next.systemPrompt;
    posture = next.posture;
    role = next.role ?? arch.role;
  }

  function parseOptionalPositive(raw: string): number | undefined | "invalid" {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return "invalid";
    return num;
  }

  async function handleSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    error = "";
    const draftError = validateAutonomicDraft({
      id,
      name,
      triggerMode: "manual",
      schedule: "",
      eventName: "",
      editing: isEditing,
    });
    if (draftError) {
      error = draftError;
      return;
    }

    const perRun = parseOptionalPositive(maxCostPerRun);
    if (perRun === "invalid") {
      error = "Max $/run must be a positive number.";
      return;
    }
    const perDay = parseOptionalPositive(maxCostPerDay);
    if (perDay === "invalid") {
      error = "Max $/day must be a positive number.";
      return;
    }
    const existingTokenLimit = editing?.budget?.tokenLimit;
    const budget: AutonomicBudgetConfig | null =
      perRun !== undefined || perDay !== undefined || existingTokenLimit !== undefined
        ? {
            ...(perRun !== undefined ? { costLimit: perRun } : {}),
            ...(perDay !== undefined ? { dailyCostLimit: perDay } : {}),
            ...(existingTokenLimit !== undefined ? { tokenLimit: existingTokenLimit } : {}),
          }
        : null;

    const payload = {
      ...(isEditing ? {} : { id: id.trim() }),
      name: name.trim(),
      description: description.trim(),
      systemPrompt: systemPrompt.trim(),
      provider,
      ...(model.trim() ? { model: model.trim() } : {}),
      enabled,
      role,
      toolPosture: posture,
      autonomy: postureToAutonomy(posture),
      memory: {
        enabled: memoryEnabled,
        pinnedCore: memoryEnabled && memoryPinnedCore,
        autoTidy: memoryEnabled && memoryAutoTidy,
      },
      budget,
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
  title={isEditing ? `Edit autonomic · ${editing?.name || editing?.id}` : "New autonomic"}
  kind="modal"
  width={760}
  class="autonomic-studio-overlay"
  {onclose}
>
  <form
    id="create-autonomic-form"
    class="studio-form"
    onsubmit={handleSubmit}
    data-testid="create-autonomic-modal"
  >
    {#if error}
      <div class="form-error" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

    <div class="studio-grid">
      <!-- Left column (~58%): Identity & SOUL -->
      <div class="col-identity">
        <div class="title-block">
          <input
            id="autonomic-name"
            type="text"
            class="inline-title-input"
            bind:value={name}
            oninput={onNameInput}
            placeholder="Name your autonomic…"
            aria-label="Autonomic name"
            required
            data-testid="autonomic-name-input"
          />
          <div class="id-pill-row">
            <span class="id-pill-prefix">id</span>
            <input
              id="autonomic-id"
              type="text"
              class="id-pill-input"
              bind:value={id}
              disabled={isEditing}
              oninput={() => { idTouched = true; }}
              placeholder="auto-slug"
              aria-label="Autonomic identifier"
              required
              data-testid="autonomic-id-input"
            />
          </div>
        </div>

        <Field id="autonomic-desc" label="Purpose">
          <Input
            id="autonomic-desc"
            bind:value={description}
            oninput={() => { purposeEditedByUser = true; }}
            placeholder="One clear sentence describing what this autonomic owns"
            data-testid="autonomic-purpose-input"
          />
        </Field>

        <div class="archetype-bar" role="group" aria-label="Starter archetypes" data-testid="autonomic-archetypes">
          <span class="archetype-label">Starter archetype</span>
          <div class="archetype-chips">
            {#each AUTONOMIC_ARCHETYPES as arch (arch.id)}
              <button
                type="button"
                class="arch-chip"
                class:active={selectedArchetype === arch.id}
                onclick={() => applyArchetype(arch)}
                data-testid="archetype-chip-{arch.id}"
              >
                {arch.label}
              </button>
            {/each}
          </div>
        </div>

        <Field
          id="autonomic-system-prompt"
          label="Role & instructions (SOUL)"
          hint="Persistent identity, judgment, and boundaries carried into Home Chat and every Reflex."
        >
          <Textarea
            id="autonomic-system-prompt"
            bind:value={systemPrompt}
            oninput={() => { soulEditedByUser = true; }}
            rows={7}
            placeholder="Define how this autonomic reasons, what it prioritizes, and when it should escalate to you."
            data-testid="autonomic-soul-input"
          />
        </Field>
      </div>

      <!-- Right column (~42%): Capabilities & Guardrails -->
      <div class="col-rail">
        <div class="rail-section">
          <h3 class="rail-heading">Default provider &amp; model</h3>
          <div class="rail-stack">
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
        </div>

        <div class="rail-section">
          <h3 class="rail-heading">Tool posture</h3>
          <EffectivePolicyStrip view={autonomicPolicyView} compact testId="autonomic-policy-strip" />
          <PostureControl
            value={posture}
            surface="bot"
            view={autonomicPolicyView}
            onchange={(v) => { posture = v; }}
            testId="autonomic-tool-posture"
          />
        </div>

        <div class="rail-section">
          <h3 class="rail-heading">Memory</h3>
          <div class="memory-switches">
            <Switch
              id="autonomic-mem-enabled"
              bind:checked={memoryEnabled}
              label="Pinned Core + Zettelkasten"
            />
            {#if memoryEnabled}
              <Switch
                id="autonomic-mem-tidy"
                bind:checked={memoryAutoTidy}
                label="Auto-tidy memory"
              />
            {/if}
          </div>
        </div>

        <div class="rail-section">
          <h3 class="rail-heading">Budget guardrail</h3>
          <div class="budget-grid">
            <Field id="autonomic-cost-run" label="Max $/run">
              <Input
                id="autonomic-cost-run"
                type="number"
                bind:value={maxCostPerRun}
                mono
                placeholder="0.50"
                data-testid="autonomic-budget-run"
              />
            </Field>
            <Field id="autonomic-cost-day" label="Max $/day">
              <Input
                id="autonomic-cost-day"
                type="number"
                bind:value={maxCostPerDay}
                mono
                placeholder="5.00"
                data-testid="autonomic-budget-day"
              />
            </Field>
          </div>
        </div>

        {#if isEditing}
          <div class="rail-section">
            <Switch
              id="autonomic-enabled"
              bind:checked={enabled}
              label="Active"
            />
          </div>
        {/if}
      </div>
    </div>
  </form>

  {#snippet actions()}
    <Button size="sm" variant="ghost" onclick={onclose} disabled={submitting}>
      Cancel
    </Button>
    <Button
      size="sm"
      variant="primary"
      type="submit"
      form="create-autonomic-form"
      disabled={submitting}
      data-testid="save-autonomic-btn"
    >
      {submitting
        ? isEditing ? "Saving…" : "Creating…"
        : isEditing ? "Save changes" : "Create Autonomic"}
    </Button>
  {/snippet}
</Overlay>

<style>
  .studio-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .form-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 12px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-bad);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .studio-grid {
    display: grid;
    grid-template-columns: minmax(0, 58%) minmax(0, 42%);
    gap: 0;
    margin: -16px;
    min-width: 0;
  }
  .col-identity {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 20px 22px 22px;
    min-width: 0;
  }
  .col-rail {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 20px 20px 22px;
    background: var(--cortex-surface-2);
    border-left: 1px solid var(--cortex-line);
    min-width: 0;
  }
  .title-block {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .inline-title-input {
    width: 100%;
    padding: 4px 0;
    border: 0;
    border-bottom: 1px solid transparent;
    background: transparent;
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.015em;
    line-height: 1.25;
    outline: none;
    transition: border-color var(--cortex-d-fast) ease;
  }
  .inline-title-input::placeholder {
    color: var(--cortex-text-3);
    font-weight: 500;
  }
  .inline-title-input:focus {
    border-bottom-color: var(--cortex-accent);
  }
  .id-pill-row {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    padding: 2px 8px;
    border-radius: var(--cortex-r-pill);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .id-pill-prefix {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  .id-pill-input {
    border: 0;
    background: transparent;
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-data);
    font-size: 11px;
    width: 160px;
    outline: none;
  }
  .id-pill-input:disabled {
    opacity: 0.72;
    cursor: default;
  }
  .archetype-bar {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .archetype-label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .archetype-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .arch-chip {
    padding: 4px 10px;
    border-radius: var(--cortex-r-pill);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .arch-chip:hover {
    border-color: var(--cortex-line-strong);
    color: var(--cortex-text);
  }
  .arch-chip.active {
    border-color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
  }
  .rail-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .rail-heading {
    margin: 0;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text-2);
  }
  .rail-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .memory-switches {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .budget-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  @media (max-width: 720px) {
    .studio-grid {
      grid-template-columns: 1fr;
    }
    .col-rail {
      border-left: 0;
      border-top: 1px solid var(--cortex-line);
    }
  }
</style>
