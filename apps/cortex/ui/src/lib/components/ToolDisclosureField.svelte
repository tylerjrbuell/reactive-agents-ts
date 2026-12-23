<script lang="ts">
  /**
   * Tool disclosure and schema budget for the builder panel's Tools section. Maps to
   * `.withTools({ disclosure, schemaBudget })` via `rawConfig.tools`; shares its choices,
   * `disclosurePatch` and budget rules (`tool-disclosure.ts`) with the chat `/tools` picker.
   * The framework default is per model tier (`defaultMode`), marked "(default)" and stored as nothing; an empty budget is the framework default
   * (shown as the placeholder, never written). A summary line states what is in force now
   * (`disclosureSummary`, the same words as the chat Config popover) with a one-click explainer.
   */
  import { disclosureChoice, disclosurePatch } from "$lib/chat-quickbar.js";
  import { disclosureSummary } from "$lib/chat-composer-bar.js";
  import { DISCLOSURE_CHOICES, FRAMEWORK_DEFAULT_SCHEMA_BUDGET, MIN_SCHEMA_BUDGET, disclosureDefaultNote, disclosureLabel, disclosureOptionLabel, parseSchemaBudget, schemaBudgetOf, schemaBudgetPatch, type DisclosureChoice } from "$lib/tool-disclosure.js";
  import type { ToolPosture } from "$lib/tool-posture.js";
  import { untrack } from "svelte";
  import Select from "$lib/components/kit/Select.svelte";

  /** `defaultMode`: the selected model's tier default (server `disclosureDefault`); omit when no model is chosen. */
  let { rawConfig = $bindable(), tools = [], toolPosture, defaultMode }: { rawConfig: Record<string, unknown>; tools?: readonly string[]; toolPosture?: ToolPosture; defaultMode?: DisclosureChoice } = $props();

  const current = $derived(disclosureChoice({ rawConfig }, defaultMode));
  const summary = $derived(disclosureSummary({ tools: [...tools], rawConfig, ...(toolPosture ? { toolPosture } : {}) }, defaultMode));
  const stored = $derived(schemaBudgetOf(rawConfig));

  function set(value: string) {
    const choice = DISCLOSURE_CHOICES.find((c): c is DisclosureChoice => c === value);
    rawConfig = disclosurePatch({ rawConfig }, choice, defaultMode).rawConfig;
  }

  // The field keeps what is typed; only a valid value (or empty) reaches the config, so a half-typed
  // 49 never becomes a saved budget the framework would reject.
  let text = $state(untrack(() => (stored === undefined ? "" : String(stored))));
  const parsed = $derived(parseSchemaBudget(text));
  function onBudgetInput(next: string) {
    text = next;
    const p = parseSchemaBudget(next);
    if (p.error === undefined) rawConfig = schemaBudgetPatch(rawConfig, p.value);
  }
  // The config changed under the field (agent loaded, chat patch): follow it unless the user is mid-edit on an invalid value.
  $effect(() => {
    if (parseSchemaBudget(text).error === undefined && parseSchemaBudget(text).value !== stored) text = stored === undefined ? "" : String(stored);
  });
</script>

<div class="acp-field">
  <label for="acp-tool-disclosure" class="config-label mb-0 text-[11px]">Tool disclosure</label>
  <Select id="acp-tool-disclosure" class="config-input text-[11px]" value={current} onchange={set}
    options={DISCLOSURE_CHOICES.map((c) => ({ value: c, label: disclosureOptionLabel(c, defaultMode), description: disclosureLabel[c] }))} />
  <p class="acp-hint leading-relaxed" data-testid="disclosure-default-note">{disclosureDefaultNote(defaultMode)}</p>
  <label for="acp-schema-budget" class="config-label mb-0 mt-2 text-[11px]">Schema budget (tokens)</label>
  <input
    id="acp-schema-budget"
    class="config-input text-[11px]"
    type="text"
    inputmode="numeric"
    autocomplete="off"
    placeholder={String(FRAMEWORK_DEFAULT_SCHEMA_BUDGET)}
    value={text}
    disabled={current === "all"}
    aria-invalid={parsed.error !== undefined}
    aria-describedby="acp-schema-budget-hint"
    data-testid="schema-budget"
    oninput={(e) => onBudgetInput(e.currentTarget.value)}
  />
  <p id="acp-schema-budget-hint" class="acp-hint leading-relaxed" role={parsed.error ? "alert" : undefined} data-testid="schema-budget-hint">
    {#if parsed.error}{parsed.error}{:else if current === "all"}All ships every schema, so the budget is not used.{:else}Tokens the tools array may use per call, {MIN_SCHEMA_BUDGET} or more; empty = {FRAMEWORK_DEFAULT_SCHEMA_BUDGET}. The tools a run needs ship even past it.{/if}
  </p>
  <p class="acp-hint leading-relaxed" data-testid="disclosure-summary">{summary.text}</p>
  <details class="acp-hint leading-relaxed">
    <summary class="cursor-pointer">What is tool disclosure?</summary>
    {summary.explain}
  </details>
</div>
