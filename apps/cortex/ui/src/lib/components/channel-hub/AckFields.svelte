<script lang="ts">
  /**
   * A route's turn acknowledgement: a typing indicator at once and one short message, then the final
   * reply. Off by default, except a new Telegram route. Three sources: narration (the agent's own first
   * line before it uses tools, the recommended one), canned text, or a model-written line (an extra call).
   * The fixed text is config, never agent output.
   * Edits the `ack*` fields of the draft; rules live in `lib/channel-hub.ts`.
   */
  import { ACK_DEFAULTS, ACK_DEFAULTS_BY_SOURCE, ACK_SOURCE_OPTIONS, ackSourceHint, MODEL_TIMEOUT_RANGE, type RouteDraft } from "$lib/channel-hub.js";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";

  interface Props {
    draft: RouteDraft;
  }
  let { draft = $bindable() }: Props = $props();
  const defaults = $derived(ACK_DEFAULTS_BY_SOURCE[draft.ackSource]);
</script>

<fieldset class="ack">
  <legend>Acknowledge slow turns</legend>
  <Switch id="ack-on" label="Acknowledge" hint="While the agent works, show typing and send one short message if it takes a while." bind:checked={draft.ackOn} />
  {#if draft.ackOn}
    <div class="ack-grid">
      <Field id="ack-after" label={draft.ackSource === "narration" ? "Fallback after (ms)" : "Send after (ms)"} hint={draft.ackSource === "narration" ? "Default {defaults.afterMs}. The canned text goes out once if the agent said nothing by then; nothing is sent if the reply is faster." : "Default {defaults.afterMs}. The message is skipped if the reply is faster."}>
        <Input id="ack-after" mono inputmode="numeric" bind:value={draft.ackAfterMs} placeholder={String(defaults.afterMs)} describedBy="ack-after-hint" />
      </Field>
      <Field id="ack-source" label="Message comes from" hint={ackSourceHint(draft.ackSource)}>
        <Select
          id="ack-source"
          bind:value={draft.ackSource}
          options={[...ACK_SOURCE_OPTIONS]}
          onchange={(v) => (draft.ackSource = v === "model" || v === "narration" ? v : "canned")}
          describedBy="ack-source-hint"
        />
      </Field>
      {#if draft.ackSource === "model"}
        <Field id="ack-wait" label="Wait for the model (ms)" hint="{MODEL_TIMEOUT_RANGE.min} to {MODEL_TIMEOUT_RANGE.max}. Default {ACK_DEFAULTS.modelTimeoutMs}; after that the fixed text is sent.">
          <Input id="ack-wait" mono inputmode="numeric" bind:value={draft.ackModelTimeoutMs} placeholder={String(ACK_DEFAULTS.modelTimeoutMs)} describedBy="ack-wait-hint" />
        </Field>
      {/if}
      <Field id="ack-text" label={draft.ackSource === "narration" ? "Fallback text" : "Fixed text"} hint="One per line to rotate. Default: {defaults.text}" class="ack-wide">
        <Textarea id="ack-text" rows={2} bind:value={draft.ackText} placeholder={defaults.text} describedBy="ack-text-hint" />
      </Field>
    </div>
    <Switch id="ack-typing" label="Show the typing indicator" hint="From the start of the turn, where the platform supports it." bind:checked={draft.ackTyping} />
  {/if}
</fieldset>

<style>
  .ack { display: grid; gap: 10px; margin: 0; padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); min-width: 0; }
  .ack legend { padding: 0 6px; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .ack-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .ack-grid :global(.ack-wide) { grid-column: 1 / -1; }
</style>
