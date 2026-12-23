<script lang="ts">
  /**
   * 2-Column Reflex Studio Modal (~900px) for creating, editing, cloning,
   * and 0-token Test-Firing Reflexes (WHEN + WHAT).
   *
   * - Left (~58% — The Job): Large inline-editable Reflex title, spacious
   *   "What should this reflex do?" prompt canvas (/skills, @tools), quiet
   *   footer note, and live 0-token Test stimulus output card.
   * - Right (~42% — Stimulus & Execution Rail): Live Reflex Arc Strip
   *   (Stimulus -> 0-tok Gate -> Autonomic -> Delivery), Target Autonomic,
   *   Stimulus mode selector delegating inline config to `ReflexStimulusConfig`
   *   (which mounts `ConnectorTriggerSection`) + "Edit in chat", Runs in,
   *   Model override, Deliver results to + "Let <Autonomic> react" toggle,
   *   and collapsed-by-default Zero-Token Gate disclosure.
   */
  import { untrack } from "svelte";
  import {
    formatTriggerSpec,
    type EventCatalogItem,
    type ReflexDeliveryTarget,
    type ReflexRunContext,
    type SimulateTriggerResult,
    type TriggerPresetDefinition,
    type TriggerRecord,
  } from "$lib/triggers.js";
  import {
    REFLEX_DELIVERY_OPTIONS,
    REFLEX_RUN_CONTEXT_OPTIONS,
    REFLEX_STIMULUS_MODES,
    buildEditReflexInChatPrompt,
    buildReflexArcSummary,
    defaultKindForStimulusMode,
    pendingReflexChatDraft,
    stimulusModeForKind,
    type ReflexStimulusMode,
  } from "$lib/reflexes.js";
  import type { WatchableMcpTool } from "$lib/connector-triggers.js";
  import {
    buildTriggerPayload,
    createTriggerDraft,
    validateTriggerDraft,
    type TriggerBuilderDraft,
  } from "$lib/trigger-builder-draft.js";
  import type { SelectOption } from "$lib/select.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import ReflexStimulusConfig from "./ReflexStimulusConfig.svelte";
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
    oneditinchat?: (autonomicId: string, prompt: string) => void;
  }

  let {
    open,
    editing = null,
    defaultAutonomicId = "",
    defaultConnectorId = "",
    autonomics,
    catalog,
    presets,
    onclose,
    onsaved,
    oneditinchat,
  }: Props = $props();

  const isEditingExisting = $derived(Boolean(editing && editing.id));

  let draft = $state<TriggerBuilderDraft>(
    createTriggerDraft({ editing: null, defaultAutonomicId: "", firstAutonomicId: "", catalog: [] }),
  );
  let advancedOpen = $state(false);
  let detailAdvancedOpen = $state(false);
  let discoveredTools = $state<readonly WatchableMcpTool[]>([]);
  let toolOptions = $state<readonly SelectOption[]>([]);
  let testing = $state(false);
  let testError = $state("");
  let testResult = $state<SimulateTriggerResult | null>(null);
  let submitting = $state(false);
  let error = $state("");

  const activeStimulusMode = $derived<ReflexStimulusMode>(stimulusModeForKind(draft.kind));
  const selectedAutonomicName = $derived(
    autonomics.find((a) => a.id === draft.autonomicId)?.name || draft.autonomicId || "Autonomic",
  );
  const arc = $derived(buildReflexArcSummary(draft, selectedAutonomicName));
  const autonomicOptions = $derived(
    autonomics.map((a) => ({ value: a.id, label: a.name ? `${a.name} (${a.id})` : a.id })),
  );
  const webhookPreviewPath = $derived(
    editing?.config.webhookPath || `/api/reflexes/webhook/${editing?.id || "<generated-on-save>"}`,
  );

  const parsedSamplePayload = $derived.by(
    (): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } => {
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
    },
  );

  $effect(() => {
    const isOpen = open;
    const target = editing;
    if (!isOpen) return;

    untrack(() => {
      error = "";
      testError = "";
      testResult = null;
      advancedOpen = false;
      detailAdvancedOpen = false;
      draft = createTriggerDraft({
        editing: target,
        defaultAutonomicId,
        firstAutonomicId: autonomics[0]?.id ?? "",
        catalog,
      });
      if (!target) {
        draft.kind = defaultConnectorId ? "mcp_poll" : "schedule";
      }
    });
  });

  function selectStimulusMode(mode: ReflexStimulusMode): void {
    if (mode === activeStimulusMode) return;
    draft.kind = defaultKindForStimulusMode(mode);
    testResult = null;
    testError = "";
  }

  function handleEditInChat(): void {
    const targetId = draft.autonomicId.trim() || autonomics[0]?.id || "";
    if (!targetId) {
      error = "Select a target autonomic before editing in chat.";
      return;
    }
    const spec = editing ? formatTriggerSpec(editing) : arc.stimulus;
    const prompt = buildEditReflexInChatPrompt({
      title: draft.name,
      kind: draft.kind,
      prompt: draft.promptTemplate,
      spec,
      ...(editing?.id ? { reflexId: editing.id } : {}),
    });
    pendingReflexChatDraft.set({ autonomicId: targetId, prompt });
    onclose();
    if (oneditinchat) {
      oneditinchat(targetId, prompt);
    } else if (typeof window !== "undefined") {
      window.location.assign(`/autonomics?agentId=${encodeURIComponent(targetId)}`);
    }
  }

  async function runTestStimulus(): Promise<void> {
    testError = "";
    testResult = null;
    if (!parsedSamplePayload.ok) {
      testError = parsedSamplePayload.error;
      return;
    }
    testing = true;
    const payload = buildTriggerPayload(draft);
    const res = await triggersStore.simulate({
      draft: { ...payload, name: payload.name || "Draft reflex" },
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
  title={isEditingExisting ? `Edit reflex · ${editing?.name}` : "New reflex"}
  kind="modal"
  width={900}
  class="reflex-studio-overlay"
  {onclose}
>
  <form
    id="trigger-builder-form"
    class="rx-form"
    onsubmit={handleSubmit}
    data-testid="trigger-builder-drawer"
  >
    {#if error}
      <div class="rx-err" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

    <div class="rx-grid">
      <!-- Left column (~58%): The Job -->
      <div class="rx-job-col">
        <input
          id="tb-name"
          type="text"
          class="rx-title-input"
          bind:value={draft.name}
          placeholder="Name this reflex…"
          aria-label="Reflex title"
          required
          data-testid="reflex-title-input"
        />

        <div class="rx-prompt-wrap">
          <label class="rx-prompt-label" for="tb-prompt">What should this reflex do?</label>
          <Textarea
            id="tb-prompt"
            bind:value={draft.promptTemplate}
            rows={7}
            placeholder="Describe the job clearly. Reference /skills, @tools, or payload variables like &#123;&#123;event.name&#125;&#125;."
            data-testid="reflex-prompt-input"
          />
          <div class="rx-prompt-hints">
            <span class="rx-hint-pill">/skills</span>
            <span class="rx-hint-pill">@tools</span>
            <span class="rx-hint-note">Once saved, runs automatically until paused.</span>
          </div>
        </div>

        <div class="gate-disclosure">
          <button
            type="button"
            class="gate-toggle"
            aria-expanded={advancedOpen}
            onclick={() => { advancedOpen = !advancedOpen; }}
            data-testid="reflex-gate-toggle"
          >
            <Icon name={advancedOpen ? "down" : "chevron"} size="sm" />
            <span>Zero-Token Gate</span>
            <span class="gate-pill">{arc.gate}</span>
          </button>

          {#if advancedOpen}
            <div class="gate-body" data-testid="reflex-gate-body">
              <Switch
                id="tb-precheck"
                bind:checked={draft.precheckEnabled}
                label="0-token precheck before invoking model"
              />
              {#if draft.precheckEnabled}
                <div class="inline-two">
                  <Field id="tb-precheck-cmd" label="Precheck command (0 tok)">
                    <Input id="tb-precheck-cmd" bind:value={draft.precheckCommand} mono placeholder="git status --porcelain | grep -q ." />
                  </Field>
                  <Field id="tb-precheck-timeout" label="Timeout (ms)">
                    <Input id="tb-precheck-timeout" type="number" bind:value={draft.precheckTimeoutMs} mono placeholder="10000" />
                  </Field>
                </div>
              {/if}
              <div class="inline-two">
                <Field id="tb-coalesce" label="Coalesce window (ms)">
                  <Input id="tb-coalesce" type="number" bind:value={draft.coalesceWindowMs} mono placeholder="30000" />
                </Field>
                <Field id="tb-breaker" label="Circuit breaker (fails)">
                  <Input id="tb-breaker" type="number" bind:value={draft.maxConsecutiveFailures} mono placeholder="3" />
                </Field>
              </div>
              <TriggerAdvancedSection
                bind:open={detailAdvancedOpen}
                compactStudio={true}
                {draft}
                {discoveredTools}
                {toolOptions}
                {parsedSamplePayload}
                {testing}
                {testError}
                {testResult}
                ontestfire={runTestStimulus}
              />
            </div>
          {/if}
        </div>

        {#if testError}
          <div class="rx-err" role="alert">
            <Icon name="alert" size="sm" />
            <span>{testError}</span>
          </div>
        {/if}

        {#if testResult}
          <div class="rx-sim-card" data-testid="reflex-test-result">
            <div class="rx-sim-head">
              <Badge tone={testResult.matched ? "ok" : "warn"}>
                {testResult.matched ? "Would fire" : `Suppressed · ${testResult.outcome}`}
              </Badge>
              <span class="rx-mono-dim">0 tokens · dry-run</span>
            </div>
            <p class="rx-sim-reason">{testResult.reason}</p>
            {#if testResult.renderedPrompt}
              <pre class="rx-sim-preview">{testResult.renderedPrompt}</pre>
            {/if}
          </div>
        {/if}
      </div>

      <!-- Right column (~42%): Stimulus & Execution Rail -->
      <div class="rx-rail-col">
        <div class="arc-strip" aria-label="Live reflex arc" data-testid="reflex-arc-strip">
          <div class="arc-node">
            <span class="arc-k">Stimulus</span>
            <span class="arc-v">{arc.stimulus}</span>
          </div>
          <span class="arc-arrow" aria-hidden="true">→</span>
          <div class="arc-node">
            <span class="arc-k">Gate</span>
            <span class="arc-v">{arc.gate}</span>
          </div>
          <span class="arc-arrow" aria-hidden="true">→</span>
          <div class="arc-node">
            <span class="arc-k">Autonomic</span>
            <span class="arc-v">{arc.autonomic}</span>
          </div>
          <span class="arc-arrow" aria-hidden="true">→</span>
          <div class="arc-node">
            <span class="arc-k">Delivery</span>
            <span class="arc-v">{arc.delivery}</span>
          </div>
        </div>

        <Field id="tb-autonomic" label="Target autonomic">
          <Select
            id="tb-autonomic"
            bind:value={draft.autonomicId}
            options={autonomicOptions}
            disabled={isEditingExisting}
            placeholder="Choose autonomic"
            data-testid="reflex-autonomic-select"
          />
        </Field>

        <div class="rail-block">
          <div class="rail-block-head">
            <span class="rail-label">Stimulus</span>
            <button
              type="button"
              class="edit-chat-btn"
              onclick={() => void handleEditInChat()}
              data-testid="reflex-edit-in-chat-btn"
            >
              <Icon name="chat" size="sm" />
              <span>Edit in chat</span>
            </button>
          </div>

          <div class="mode-pills" role="radiogroup" aria-label="Stimulus mode" data-testid="tb-source-bar">
            {#each REFLEX_STIMULUS_MODES as mode (mode.id)}
              <button
                type="button"
                class="mode-pill"
                class:active={activeStimulusMode === mode.id}
                role="radio"
                aria-checked={activeStimulusMode === mode.id}
                onclick={() => selectStimulusMode(mode.id)}
                data-testid="reflex-mode-{mode.id}"
              >
                {mode.label}
              </button>
            {/each}
          </div>

          <ReflexStimulusConfig
            {open}
            activeMode={activeStimulusMode}
            {draft}
            {defaultConnectorId}
            {catalog}
            {presets}
            existingTriggers={$triggersStore.items}
            editingTriggerId={editing?.id}
            {webhookPreviewPath}
            onToolsChange={(tools, opts) => {
              discoveredTools = tools;
              toolOptions = opts;
            }}
          />
        </div>

        <div class="rail-block">
          <div class="inline-two">
            <Field id="tb-run-context" label="Runs in">
              <Select
                id="tb-run-context"
                value={draft.runContext}
                options={REFLEX_RUN_CONTEXT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                onchange={(v) => { draft.runContext = v as ReflexRunContext; }}
                data-testid="reflex-run-context-select"
              />
            </Field>

            <Field id="tb-model-mode" label="Model">
              <Select
                id="tb-model-mode"
                value={draft.modelOverrideMode}
                options={[
                  { value: "inherit", label: `Inherit from ${selectedAutonomicName}` },
                  { value: "override", label: "Override provider / model" },
                ]}
                onchange={(v) => { draft.modelOverrideMode = v as "inherit" | "override"; }}
                data-testid="reflex-model-mode-select"
              />
            </Field>
          </div>
          {#if draft.modelOverrideMode === "override"}
            <div class="inline-two">
              <Field id="tb-ovr-provider" label="Provider">
                <Input id="tb-ovr-provider" bind:value={draft.overrideProvider} mono placeholder="openai" />
              </Field>
              <Field id="tb-ovr-model" label="Model">
                <Input id="tb-ovr-model" bind:value={draft.overrideModel} mono placeholder="gpt-4o-mini" />
              </Field>
            </div>
          {/if}

          <Field id="tb-delivery" label="Deliver results to">
            <Select
              id="tb-delivery"
              value={draft.deliveryTarget}
              options={REFLEX_DELIVERY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              onchange={(v) => { draft.deliveryTarget = v as ReflexDeliveryTarget; }}
              data-testid="reflex-delivery-select"
            />
          </Field>

          <Switch
            id="tb-let-react"
            bind:checked={draft.letAutonomicReact}
            label="Let {selectedAutonomicName} react"
          />
        </div>
      </div>
    </div>
  </form>

  {#snippet actions()}
    <div class="rx-footer">
      <Button
        size="sm"
        variant="default"
        icon="play"
        disabled={testing || submitting}
        onclick={() => void runTestStimulus()}
        data-testid="reflex-test-stimulus-btn"
      >
        {testing ? "Testing…" : "Test stimulus (0 tok)"}
      </Button>
      <div class="rx-footer-right">
        <Button size="sm" variant="ghost" onclick={onclose} disabled={submitting}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          type="submit"
          form="trigger-builder-form"
          disabled={submitting}
          data-testid="save-reflex-btn"
        >
          {submitting ? "Saving…" : "Save Reflex"}
        </Button>
      </div>
    </div>
  {/snippet}
</Overlay>

<style>
  .rx-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .rx-err { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-bad); background: var(--cortex-bad-tint); color: var(--cortex-bad); font-size: var(--cortex-t-xs); }
  .rx-grid { display: grid; grid-template-columns: minmax(0, 58%) minmax(0, 42%); margin: -16px; min-width: 0; }
  .rx-job-col { display: flex; flex-direction: column; gap: 16px; padding: 20px 22px 22px; min-width: 0; }
  .rx-rail-col { display: flex; flex-direction: column; gap: 14px; padding: 18px 18px 22px; background: var(--cortex-surface-2); border-left: 1px solid var(--cortex-line); min-width: 0; }
  .rx-title-input { width: 100%; padding: 4px 0; border: 0; border-bottom: 1px solid transparent; background: transparent; color: var(--cortex-text); font-family: var(--cortex-font-ui); font-size: 19px; font-weight: 600; letter-spacing: -0.015em; line-height: 1.25; outline: none; transition: border-color var(--cortex-d-fast) ease; }
  .rx-title-input::placeholder { color: var(--cortex-text-3); font-weight: 500; }
  .rx-title-input:focus { border-bottom-color: var(--cortex-accent); }
  .rx-prompt-wrap { display: flex; flex-direction: column; gap: 8px; }
  .rx-prompt-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .rx-prompt-hints { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .rx-hint-pill { padding: 2px 7px; border-radius: var(--cortex-r-pill); border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text-2); }
  .rx-hint-note { font-size: 11px; color: var(--cortex-text-3); margin-left: auto; }
  .rx-sim-card { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); }
  .rx-sim-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .rx-mono-dim { font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text-3); }
  .rx-sim-reason { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .rx-sim-preview { margin: 0; padding: 8px 10px; border-radius: var(--cortex-r-ctl); background: var(--cortex-canvas); border: 1px solid var(--cortex-line); font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text); white-space: pre-wrap; word-break: break-word; max-height: 120px; overflow: auto; }
  .arc-strip { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: 4px; padding: 9px 10px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line-strong); background: var(--cortex-surface-1); min-width: 0; }
  .arc-node { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .arc-k { font-size: 11px; color: var(--cortex-text-3); line-height: 1.2; }
  .arc-v { font-size: 11px; font-weight: 600; color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .arc-arrow { color: var(--cortex-text-3); font-size: 11px; }
  .rail-block { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .rail-block-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .rail-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .edit-chat-btn { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: transparent; color: var(--cortex-text-2); font-family: var(--cortex-font-ui); font-size: 11px; font-weight: 500; cursor: pointer; transition: border-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease; }
  .edit-chat-btn:hover { border-color: var(--cortex-accent); color: var(--cortex-text); }
  .mode-pills { display: flex; flex-wrap: wrap; gap: 5px; }
  .mode-pill { padding: 4px 9px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line); background: var(--cortex-surface-1); color: var(--cortex-text-2); font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs); font-weight: 500; cursor: pointer; transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease; }
  .mode-pill:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .mode-pill.active { border-color: var(--cortex-accent); background: var(--cortex-accent-tint); color: var(--cortex-text); }
  .inline-two { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; }
  .gate-disclosure { border-top: 1px solid var(--cortex-line); padding-top: 12px; display: flex; flex-direction: column; gap: 10px; }
  .gate-toggle { display: flex; align-items: center; gap: 6px; padding: 0; border: 0; background: transparent; color: var(--cortex-text-2); font-family: var(--cortex-font-ui); font-size: var(--cortex-t-xs); font-weight: 600; cursor: pointer; text-align: left; }
  .gate-toggle:hover { color: var(--cortex-text); }
  .gate-pill { margin-left: auto; font-family: var(--cortex-font-data); font-size: 11px; font-weight: 400; color: var(--cortex-text-3); }
  .gate-body { display: flex; flex-direction: column; gap: 10px; }
  .rx-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; }
  .rx-footer-right { display: flex; align-items: center; gap: 8px; }
  @media (max-width: 760px) {
    .rx-grid { grid-template-columns: 1fr; }
    .rx-rail-col { border-left: 0; border-top: 1px solid var(--cortex-line); }
  }
</style>
