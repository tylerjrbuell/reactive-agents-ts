<script lang="ts">
  /**
   * Declarative transport-specific fields + one-click preset picker for
   * `TriggerBuilder.svelte` (Delta Poll, Outbound Socket, Signed Webhook,
   * Local Watch). Zero native `<select>`, zero native `title=`.
   */
  import {
    DEFAULT_TRIGGER_PRESETS,
    type TriggerKind,
    type TriggerPresetDefinition,
  } from "$lib/triggers.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";

  interface Props {
    kind: TriggerKind;
    selectedPresetId?: string;
    presets?: readonly TriggerPresetDefinition[];
    onapplypreset: (preset: TriggerPresetDefinition) => void;

    // Delta Poll
    pollUrl: string;
    pollMethod: "GET" | "POST";
    pollAuthSecretRef: string;
    pollEtagHeader: string;
    pollItemsPath: string;
    pollItemIdPath: string;
    pollUpdatedAtPath: string;
    pollIntervalSec: string;

    // Socket
    socketConnectUrl: string;
    socketHandshakeUrl: string;
    socketAuthSecretRef: string;
    socketAckTemplate: string;
    socketEventPath: string;
    socketEventTypePath: string;

    // Webhook
    webhookPreviewPath: string;
    copiedWebhook: boolean;
    webhookSecretRef: string;
    webhookSignatureHeader: string;
    webhookHmacAlgorithm: "sha256" | "sha1" | "sha512";
    webhookChallengeField: string;
    webhookEventTypePath: string;
    oncopywebhook: () => void;

    // Local Watch
    watchPathsText: string;
    watchGlob: string;
    watchDebounceMs: string;
  }

  let {
    kind,
    selectedPresetId = "",
    presets = DEFAULT_TRIGGER_PRESETS,
    onapplypreset,
    pollUrl = $bindable(""),
    pollMethod = $bindable<"GET" | "POST">("GET"),
    pollAuthSecretRef = $bindable(""),
    pollEtagHeader = $bindable(""),
    pollItemsPath = $bindable(""),
    pollItemIdPath = $bindable("id"),
    pollUpdatedAtPath = $bindable(""),
    pollIntervalSec = $bindable("60"),
    socketConnectUrl = $bindable(""),
    socketHandshakeUrl = $bindable(""),
    socketAuthSecretRef = $bindable(""),
    socketAckTemplate = $bindable(""),
    socketEventPath = $bindable(""),
    socketEventTypePath = $bindable(""),
    webhookPreviewPath,
    copiedWebhook,
    webhookSecretRef = $bindable(""),
    webhookSignatureHeader = $bindable("x-cortex-signature-256"),
    webhookHmacAlgorithm = $bindable<"sha256" | "sha1" | "sha512">("sha256"),
    webhookChallengeField = $bindable(""),
    webhookEventTypePath = $bindable(""),
    oncopywebhook,
    watchPathsText = $bindable("."),
    watchGlob = $bindable("**/*.md"),
    watchDebounceMs = $bindable("500"),
  }: Props = $props();

  const METHOD_OPTIONS = [
    { value: "GET", label: "GET" },
    { value: "POST", label: "POST" },
  ];

  const HMAC_OPTIONS = [
    { value: "sha256", label: "HMAC-SHA256" },
    { value: "sha1", label: "HMAC-SHA1" },
    { value: "sha512", label: "HMAC-SHA512" },
  ];
  const showPresets = $derived(
    kind === "delta_poll" || kind === "socket" || kind === "webhook" || kind === "local_watch",
  );
</script>

{#if showPresets}
<section class="tp-presets" data-testid="tb-preset-picker">
  <div class="tp-preset-head">
    <span class="tp-label">Declarative presets</span>
    <span class="tp-hint">Thin config over generic transports · 0 connector code</span>
  </div>
  <div class="tp-preset-grid">
    {#each presets as preset (preset.id)}
      <button
        type="button"
        class="tp-preset-btn"
        class:active={selectedPresetId === preset.id}
        use:tooltip={preset.description}
        onclick={() => onapplypreset(preset)}
        data-testid="tb-preset-{preset.id}"
      >
        <span class="tp-preset-name">{preset.label}</span>
        <Badge tone={selectedPresetId === preset.id ? "ok" : "neutral"}>{preset.transportLabel}</Badge>
      </button>
    {/each}
  </div>
</section>
{/if}

{#if kind === "delta_poll"}
  <section class="tp-well" data-testid="tb-delta-poll-config">
    <div class="tp-url-row">
      <Field id="tb-poll-method" label="Method">
        <Select
          id="tb-poll-method"
          value={pollMethod}
          options={METHOD_OPTIONS}
          onchange={(v) => { pollMethod = v as "GET" | "POST"; }}
        />
      </Field>
      <Field id="tb-poll-url" label="Endpoint URL">
        <Input id="tb-poll-url" bind:value={pollUrl} mono placeholder="https://api.github.com/repos/owner/repo/issues" data-testid="tb-poll-url-input" />
      </Field>
    </div>

    <div class="tp-three-col">
      <Field id="tb-poll-secret" label="Auth secret ref" hint="Key name only (never raw secret)">
        <Input id="tb-poll-secret" bind:value={pollAuthSecretRef} mono placeholder="NOTION_TOKEN" />
      </Field>
      <Field id="tb-poll-etag" label="ETag header" hint="304 = 0 tokens">
        <Input id="tb-poll-etag" bind:value={pollEtagHeader} mono placeholder="If-None-Match" />
      </Field>
      <Field id="tb-poll-interval" label="Interval (sec)">
        <Input id="tb-poll-interval" bind:value={pollIntervalSec} mono placeholder="60" />
      </Field>
    </div>

    <div class="tp-three-col">
      <Field id="tb-poll-items" label="Items path" hint="Empty = root array">
        <Input id="tb-poll-items" bind:value={pollItemsPath} mono placeholder="results" />
      </Field>
      <Field id="tb-poll-id" label="Item ID path">
        <Input id="tb-poll-id" bind:value={pollItemIdPath} mono placeholder="id" />
      </Field>
      <Field id="tb-poll-updated" label="Updated / cursor path">
        <Input id="tb-poll-updated" bind:value={pollUpdatedAtPath} mono placeholder="last_edited_time" />
      </Field>
    </div>
  </section>
{:else if kind === "socket"}
  <section class="tp-well" data-testid="tb-socket-config">
    <div class="tp-two-col">
      <Field id="tb-sock-url" label="Direct WSS / SSE URL" hint="Optional if handshake URL is used">
        <Input id="tb-sock-url" bind:value={socketConnectUrl} mono placeholder="wss://stream.example.com/events" />
      </Field>
      <Field id="tb-sock-handshake" label="Handshake HTTP URL" hint="e.g. Slack apps.connections.open">
        <Input id="tb-sock-handshake" bind:value={socketHandshakeUrl} mono placeholder="https://slack.com/api/apps.connections.open" />
      </Field>
    </div>
    <div class="tp-two-col">
      <Field id="tb-sock-secret" label="Auth secret ref">
        <Input id="tb-sock-secret" bind:value={socketAuthSecretRef} mono placeholder="SLACK_APP_TOKEN" />
      </Field>
      <Field id="tb-sock-ack" label="Ack template (JSON)">
        <Input id="tb-sock-ack" bind:value={socketAckTemplate} mono placeholder={'{"envelope_id":"{{envelope_id}}"}'} />
      </Field>
    </div>
    <div class="tp-two-col">
      <Field id="tb-sock-event-path" label="Event payload path">
        <Input id="tb-sock-event-path" bind:value={socketEventPath} mono placeholder="payload.event" />
      </Field>
      <Field id="tb-sock-type-path" label="Event type path">
        <Input id="tb-sock-type-path" bind:value={socketEventTypePath} mono placeholder="payload.event.type" />
      </Field>
    </div>
  </section>
{:else if kind === "webhook"}
  <section class="tp-well" data-testid="tb-webhook-config">
    <div class="tp-wh-row">
      <div class="tp-wh-meta">
        <span class="tp-mini">Signed HTTP ingress endpoint</span>
        <code class="tp-mono-pill" data-testid="tb-webhook-path">{webhookPreviewPath}</code>
      </div>
      <Button size="sm" variant="default" icon="copy" onclick={oncopywebhook} data-testid="tb-copy-webhook-btn">
        {copiedWebhook ? "Copied" : "Copy URL"}
      </Button>
    </div>
    <div class="tp-three-col">
      <Field id="tb-wh-secret" label="Signing secret ref" hint="Key name only">
        <Input id="tb-wh-secret" bind:value={webhookSecretRef} mono placeholder="NOTION_WEBHOOK_SECRET" />
      </Field>
      <Field id="tb-wh-sig-header" label="Signature header">
        <Input id="tb-wh-sig-header" bind:value={webhookSignatureHeader} mono placeholder="x-notion-signature" />
      </Field>
      <Field id="tb-wh-alg" label="HMAC algorithm">
        <Select
          id="tb-wh-alg"
          value={webhookHmacAlgorithm}
          options={HMAC_OPTIONS}
          onchange={(v) => { webhookHmacAlgorithm = v as "sha256" | "sha1" | "sha512"; }}
        />
      </Field>
    </div>
    <div class="tp-two-col">
      <Field id="tb-wh-challenge" label="Challenge field" hint="e.g. verification_token">
        <Input id="tb-wh-challenge" bind:value={webhookChallengeField} mono placeholder="verification_token" />
      </Field>
      <Field id="tb-wh-event-type" label="Event type path">
        <Input id="tb-wh-event-type" bind:value={webhookEventTypePath} mono placeholder="type" />
      </Field>
    </div>
  </section>
{:else if kind === "local_watch"}
  <section class="tp-well" data-testid="tb-local-watch-config">
    <Field id="tb-watch-paths" label="Watched paths" hint="Comma-separated local directories or files">
      <Input id="tb-watch-paths" bind:value={watchPathsText} mono placeholder="./wiki, ./docs" />
    </Field>
    <div class="tp-two-col">
      <Field id="tb-watch-glob" label="Glob filter">
        <Input id="tb-watch-glob" bind:value={watchGlob} mono placeholder="**/*.md" />
      </Field>
      <Field id="tb-watch-debounce" label="Debounce (ms)">
        <Input id="tb-watch-debounce" bind:value={watchDebounceMs} mono placeholder="500" />
      </Field>
    </div>
  </section>
{/if}

<style>
  .tp-presets { display: flex; flex-direction: column; gap: 7px; }
  .tp-preset-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .tp-label { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); }
  .tp-hint, .tp-mini { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .tp-preset-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .tp-preset-btn {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 7px 9px; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
    color: var(--cortex-text-2); cursor: pointer; text-align: left;
    transition: border-color var(--cortex-d-fast) ease, background-color var(--cortex-d-fast) ease;
  }
  .tp-preset-btn:hover { border-color: var(--cortex-line-strong); color: var(--cortex-text); }
  .tp-preset-btn.active { border-color: var(--cortex-accent); background: var(--cortex-surface-3); color: var(--cortex-text); }
  .tp-preset-name { font-size: var(--cortex-t-2xs); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tp-well {
    display: flex; flex-direction: column; gap: 10px; padding: 12px;
    border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
  }
  .tp-url-row { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 10px; }
  .tp-two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .tp-three-col { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .tp-wh-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .tp-wh-meta { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .tp-mono-pill {
    font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs);
    padding: 3px 7px; border-radius: 4px; border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1); color: var(--cortex-text); word-break: break-all;
  }
  @media (max-width: 600px) {
    .tp-preset-grid, .tp-url-row, .tp-two-col, .tp-three-col { grid-template-columns: 1fr; }
  }
</style>
