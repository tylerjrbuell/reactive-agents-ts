<script lang="ts">
  /**
   * Collapsed-by-default `Advanced` disclosure panel for `TriggerBuilder.svelte`.
   * Houses Connector polling overrides (`Read-only MCP tool`, `Poll cadence`,
   * `Coalesce window`, `Circuit breaker`), Schedule timezone & quiet hours,
   * Payload matchers, Flow control, Prompt template + live preview, Test-Fire,
   * and the Enabled switch.
   */
  import {
    MATCHER_OPERATOR_OPTIONS,
    PROMPT_VARIABLE_CHIPS,
    previewPromptTemplate,
    type MatcherOperator,
    type SimulateTriggerResult,
  } from "$lib/triggers.js";
  import {
    CONNECTOR_CADENCE_OPTIONS,
    buildConnectorToolArgs,
    type WatchableMcpTool,
  } from "$lib/connector-triggers.js";
  import type { TriggerBuilderDraft } from "$lib/trigger-builder-draft.js";
  import type { SelectOption } from "$lib/select.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import TriggerTestFirePanel from "./TriggerTestFirePanel.svelte";

  interface Props {
    open: boolean;
    /** When mounted inside the 2-column Reflex Studio modal, omit duplicate prompt and Test-Fire controls. */
    compactStudio?: boolean;
    draft: TriggerBuilderDraft;
    discoveredTools: readonly WatchableMcpTool[];
    toolOptions: readonly SelectOption[];
    parsedSamplePayload: { ok: true; value: Record<string, unknown> } | { ok: false; error: string };
    testing: boolean;
    testError: string;
    testResult: SimulateTriggerResult | null;
    ontestfire: () => void;
  }

  let {
    open = $bindable(false),
    compactStudio = false,
    draft,
    discoveredTools,
    toolOptions,
    parsedSamplePayload,
    testing,
    testError,
    testResult,
    ontestfire,
  }: Props = $props();

  const livePromptPreview = $derived(
    draft.promptTemplate.trim()
      ? previewPromptTemplate(draft.promptTemplate, {
          eventName: draft.sampleEventName.trim() || draft.eventName.trim() || draft.kind,
          payload: parsedSamplePayload.ok ? parsedSamplePayload.value : {},
          triggerName: draft.name.trim() || "Untitled trigger",
        })
      : "",
  );

  const advancedSummary = $derived.by(() => {
    const parts: string[] = [];
    if (draft.kind === "mcp_poll") {
      parts.push(`Every ${draft.mcpIntervalSec || "60"}s`);
      if (draft.mcpToolName) parts.push("tool override");
    } else if (draft.kind === "schedule") {
      parts.push("quiet hours & timezone");
    }
    if (draft.conditions.length > 0) {
      parts.push(`${draft.conditions.length} matcher${draft.conditions.length === 1 ? "" : "s"}`);
    }
    if (parts.length === 0) return "Cadence, matchers, flow control & Test-Fire";
    return parts.join(" · ");
  });

  function handleToolChange(nextTool: string): void {
    draft.mcpToolName = nextTool;
    const tool = discoveredTools.find((t) => t.toolName === nextTool);
    if (draft.mcpResourceId.trim() && tool) {
      const nextArgs = buildConnectorToolArgs(tool, draft.mcpResourceId, draft.mcpToolArgsJson);
      if (Object.keys(nextArgs).length > 0) {
        draft.mcpToolArgsJson = JSON.stringify(nextArgs, null, 2);
      }
    }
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
</script>

<div class="tb-adv-wrap">
  <button
    type="button"
    class="tb-adv-toggle"
    aria-expanded={open}
    aria-controls="tb-advanced-panel"
    onclick={() => { open = !open; }}
    data-testid="tb-advanced-toggle"
  >
    <span class="tb-adv-left">
      <Icon name="chevron" size="sm" class={open ? "tb-adv-chev open" : "tb-adv-chev"} />
      <span class="tb-adv-title">Advanced</span>
    </span>
    <span class="tb-adv-summary">{advancedSummary}</span>
  </button>

  {#if open}
    <div id="tb-advanced-panel" class="tb-adv-panel" data-testid="tb-advanced-panel">
      {#if draft.kind === "mcp_poll"}
        <section class="tb-sec" data-testid="tb-mcp-advanced">
          <span class="tb-sec-label">Connector polling overrides</span>
          <div class="two-col">
            <Field
              id="tb-mcp-tool"
              label="Read-only MCP tool"
              hint="Invoked on schedule with 0 LLM tokens"
            >
              {#if toolOptions.length > 0}
                <Select
                  id="tb-mcp-tool"
                  value={draft.mcpToolName}
                  options={toolOptions}
                  searchable={true}
                  placeholder="Choose read tool…"
                  onchange={handleToolChange}
                  data-testid="tb-mcp-tool-select"
                />
              {:else}
                <Input
                  id="tb-mcp-tool"
                  bind:value={draft.mcpToolName}
                  mono
                  placeholder="server/list_items"
                  data-testid="tb-mcp-tool-input"
                />
              {/if}
            </Field>

            <Field id="tb-mcp-cadence" label="Poll cadence">
              <Select
                id="tb-mcp-cadence"
                value={draft.mcpIntervalSec}
                options={CONNECTOR_CADENCE_OPTIONS}
                onchange={(v) => { draft.mcpIntervalSec = v; }}
                data-testid="tb-mcp-cadence"
              />
            </Field>
          </div>

          <div class="two-col">
            <Field
              id="tb-mcp-coalesce"
              label="Coalesce window (ms)"
              hint="Optional burst batching window"
            >
              <Input
                id="tb-mcp-coalesce"
                bind:value={draft.mcpCoalesceWindowMs}
                mono
                placeholder="0 (immediate)"
              />
            </Field>
            <Field
              id="tb-mcp-breaker"
              label="Circuit breaker failures"
              hint="Auto-pause after N consecutive errors"
            >
              <Input
                id="tb-mcp-breaker"
                bind:value={draft.mcpMaxConsecutiveFailures}
                mono
                placeholder="3"
              />
            </Field>
          </div>
        </section>
      {:else if draft.kind === "schedule"}
        <section class="tb-sec" data-testid="tb-schedule-advanced">
          <span class="tb-sec-label">Timezone &amp; quiet hours</span>
          <div class="three-col">
            <Field id="tb-tz" label="Timezone">
              <Input id="tb-tz" bind:value={draft.timezone} mono placeholder="America/New_York" />
            </Field>
            <Field id="tb-quiet-start" label="Quiet start (UTC)">
              <Input id="tb-quiet-start" bind:value={draft.quietHoursStart} mono placeholder="22:00" />
            </Field>
            <Field id="tb-quiet-end" label="Quiet end (UTC)">
              <Input id="tb-quiet-end" bind:value={draft.quietHoursEnd} mono placeholder="07:00" />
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
                class:active={draft.matcherLogic === "and" || draft.matcherLogic === "all"}
                onclick={() => { draft.matcherLogic = "all"; }}
              >
                All
              </button>
              <button
                type="button"
                class="seg-btn"
                class:active={draft.matcherLogic === "or" || draft.matcherLogic === "any"}
                onclick={() => { draft.matcherLogic = "any"; }}
              >
                Any
              </button>
              <button
                type="button"
                class="seg-btn"
                class:active={draft.matcherLogic === "not"}
                onclick={() => { draft.matcherLogic = "not"; }}
              >
                Not
              </button>
            </div>
            <Button size="sm" variant="ghost" icon="plus" onclick={addCondition} data-testid="tb-add-matcher-btn">
              Add condition
            </Button>
          </div>
        </div>

        {#if draft.conditions.length === 0}
          <p class="tb-muted">No payload filters — fires on every matching stimulus.</p>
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
          <Field id="tb-debounce" label="Debounce (s)">
            <Input id="tb-debounce" bind:value={draft.debounceSeconds} mono placeholder="10" />
          </Field>
          <Field id="tb-ratelimit" label="Rate limit (/hr)">
            <Input id="tb-ratelimit" bind:value={draft.rateLimitPerHour} mono placeholder="20" />
          </Field>
        </div>
        <Field id="tb-dedupe" label="Dedupe key">
          <Input id="tb-dedupe" bind:value={draft.dedupeKeyTemplate} mono placeholder="pr-&#123;&#123;event.payload.number&#125;&#125;" />
        </Field>
      </section>

      <section class="tb-sec" data-testid="tb-combinators-section">
        <span class="tb-sec-label">Correlate &amp; Fan-out (DAG)</span>
        <Switch
          id="tb-correlate-enabled"
          bind:checked={draft.correlateEnabled}
          label="Require multiple correlated events within window"
        />
        {#if draft.correlateEnabled}
          <div class="three-col">
            <Field id="tb-corr-mode" label="Join mode">
              <Select
                id="tb-corr-mode"
                value={draft.correlateMode}
                options={[
                  { value: "all", label: "All (A and B)" },
                  { value: "sequence", label: "Sequence (A then B)" },
                ]}
                onchange={(v) => { draft.correlateMode = v as "all" | "sequence"; }}
              />
            </Field>
            <Field id="tb-corr-window" label="Window (s)">
              <Input id="tb-corr-window" type="number" bind:value={draft.correlateWindowSeconds} mono placeholder="300" />
            </Field>
            <Field id="tb-corr-join" label="Join key path">
              <Input id="tb-corr-join" bind:value={draft.correlateJoinKeyPath} mono placeholder="sha" />
            </Field>
          </div>
          <Field id="tb-corr-events" label="Events (comma-separated)">
            <Input id="tb-corr-events" bind:value={draft.correlateEventsText} mono placeholder="github.pr.opened, github.ci.failed" />
          </Field>
        {/if}
        <div class="two-col">
          <Field id="tb-emit-event" label="Emit derived event (fan-out)">
            <Input id="tb-emit-event" bind:value={draft.emitEventName} mono placeholder="repo.pr.ready" />
          </Field>
          {#if draft.emitEventName.trim()}
            <Switch
              id="tb-emit-stop"
              bind:checked={draft.emitStopAfterEmit}
              label="0-token router only (skip LLM wake)"
            />
          {/if}
        </div>
      </section>

      {#if !compactStudio}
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
          {ontestfire}
        />
      {/if}

      <Switch
        id="tb-enabled"
        label="Trigger enabled"
        hint="Paused triggers stay saved and can still be tested with Test-Fire."
        bind:checked={draft.enabled}
      />
    </div>
  {/if}
</div>

<style>
  .tb-adv-wrap {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    overflow: hidden;
  }
  .tb-adv-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    padding: 9px 11px;
    border: 0;
    background: transparent;
    color: var(--cortex-text);
    cursor: pointer;
    text-align: left;
  }
  .tb-adv-toggle:hover { background: var(--cortex-surface-2); }
  .tb-adv-left { display: inline-flex; align-items: center; gap: 6px; flex: none; }
  .tb-adv-title { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .tb-adv-summary {
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .tb-adv-toggle :global(.tb-adv-chev) { color: var(--cortex-text-3); transition: rotate 120ms ease; }
  .tb-adv-toggle :global(.tb-adv-chev.open) { rotate: 90deg; }
  @media (prefers-reduced-motion: reduce) { .tb-adv-toggle :global(.tb-adv-chev) { transition: none; } }
  :global(html[data-motion="reduce"]) .tb-adv-toggle :global(.tb-adv-chev) { transition: none; }
  .tb-adv-panel {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 12px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .tb-sec { display: flex; flex-direction: column; gap: 8px; }
  .tb-sec-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .tb-mini-label { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .tb-muted { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .three-col { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .two-col > :global(*), .three-col > :global(*) { min-width: 0; }
  .sec-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .sec-bar-right { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .var-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .logic-seg {
    display: inline-flex; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    overflow: hidden; background: var(--cortex-surface-1);
  }
  .seg-btn {
    border: 0; background: transparent; color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs); padding: 4px 8px; cursor: pointer;
  }
  .seg-btn.active { background: var(--cortex-surface-3); color: var(--cortex-text); font-weight: 600; }
  .matcher-list { display: flex; flex-direction: column; gap: 6px; }
  .matcher-row {
    display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) minmax(0, 1.2fr) auto;
    gap: 6px; align-items: center;
  }
  .exists-pill {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3); padding: 0 8px;
  }
  .prompt-preview {
    display: flex; flex-direction: column; gap: 3px; padding: 8px 10px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .preview-text {
    margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs);
    color: var(--cortex-text); white-space: pre-wrap; word-break: break-word; line-height: 1.4;
  }
  @media (max-width: 600px) {
    .two-col, .three-col, .matcher-row { grid-template-columns: 1fr; }
  }
</style>
