<script lang="ts">
  /**
   * Live 0-token Test-Fire panel inside `TriggerBuilder.svelte`.
   * Evaluates an unsaved draft trigger rule against a sample JSON payload
   * and displays green Matched / amber Suppressed + exact reason + rendered prompt.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    triggerOutcomeLabel,
    triggerOutcomeTone,
    type SimulateTriggerResult,
    type TriggerKind,
  } from "$lib/triggers.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";

  interface Props {
    kind: TriggerKind;
    eventName: string;
    sampleEventName: string;
    samplePayloadText: string;
    payloadError?: string;
    testing: boolean;
    testError: string;
    testResult: SimulateTriggerResult | null;
    ontestfire: () => void;
  }

  let {
    kind,
    eventName,
    sampleEventName = $bindable(),
    samplePayloadText = $bindable(),
    payloadError,
    testing,
    testError,
    testResult,
    ontestfire,
  }: Props = $props();
</script>

<section class="tb-testfire" data-testid="tb-testfire-panel">
  <div class="sec-bar">
    <div class="tf-head">
      <Icon name="bolt" size="sm" />
      <span class="tb-sec-label">Live Test-Fire</span>
      <Badge tone="neutral">0 tokens</Badge>
    </div>
    <Button
      size="sm"
      variant="default"
      icon="play"
      disabled={testing}
      onclick={ontestfire}
      data-testid="tb-testfire-btn"
    >
      {testing ? "Testing…" : "Test-Fire"}
    </Button>
  </div>

  {#if kind === "event"}
    <Field id="tb-sample-event" label="Sample event name">
      <Input id="tb-sample-event" bind:value={sampleEventName} mono placeholder={eventName || "github.pr.opened"} />
    </Field>
  {/if}

  <Field id="tb-sample-json" label="Sample JSON payload" error={payloadError}>
    <Textarea
      id="tb-sample-json"
      bind:value={samplePayloadText}
      rows={4}
      mono
      data-testid="tb-sample-json"
    />
  </Field>

  {#if testError}
    <p class="tb-inline-err" role="alert">{testError}</p>
  {:else if testResult}
    <div
      class="tf-verdict"
      class:matched={testResult.matched}
      class:suppressed={!testResult.matched}
      role="status"
      data-testid="tb-testfire-result"
    >
      <div class="tf-verdict-top">
        <Badge tone={triggerOutcomeTone(testResult.outcome)}>
          {triggerOutcomeLabel(testResult.outcome)}
        </Badge>
        <span class="tf-zero" use:tooltip={"Evaluated deterministically with zero LLM tokens"}>
          {testResult.tokensUsed} tokens · read-only
        </span>
      </div>
      <p class="tf-reason">{testResult.reason}</p>
      {#if testResult.renderedPrompt}
        <div class="tf-prompt-box">
          <span class="tb-mini-label">Rendered prompt</span>
          <p class="preview-text">{testResult.renderedPrompt}</p>
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .tb-testfire {
    display: flex; flex-direction: column; gap: 10px; padding: 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .sec-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .tf-head { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .tb-sec-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .tb-mini-label { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .tb-inline-err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); }
  .tf-verdict {
    display: flex; flex-direction: column; gap: 6px; padding: 10px 12px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .tf-verdict.matched { border-color: var(--cortex-ok); }
  .tf-verdict.suppressed { border-color: var(--cortex-warn); }
  .tf-verdict-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .tf-zero { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .tf-reason { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text); line-height: 1.4; }
  .tf-prompt-box {
    display: flex; flex-direction: column; gap: 3px; padding: 8px 10px;
    border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .preview-text {
    margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    color: var(--cortex-text); white-space: pre-wrap; word-break: break-word; line-height: 1.4;
  }
</style>
