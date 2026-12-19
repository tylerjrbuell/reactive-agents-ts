<script lang="ts">
  /**
   * The conversation header: the chat's name, its model, the context meter and
   * session cost, Export and the Trace toggle (spec section 8, Chat).
   */
  import ChatAgentBinding from "$lib/components/chat/ChatAgentBinding.svelte";
  import ChatContextMeter from "$lib/components/ChatContextMeter.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import ChatExportMenu from "$lib/components/ChatExportMenu.svelte";
  import ModelLink from "$lib/components/ModelLink.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import type { ExportFormat } from "$lib/chat-export.js";
  import type { ComponentProps } from "svelte";
  import { voice } from "$lib/stores/voice.js";
  import { isLocalProviderId } from "$lib/local-cost.js";
  import type { VoiceTurnLike } from "$lib/voice/voice-text.js";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import { sliceInspectorFacts } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  interface Props {
    /** The chat's name. */
    title: string;
    provider: string;
    model: string;
    /** Context meter inputs (`contextMeterOf`). */
    meter: Omit<ComponentProps<typeof ChatContextMeter>, "onOpenPanel" | "onCompact" | "compacting">;
    /** One-click manual `/compact` offered in the meter when context is filling. */
    onCompact?: () => void;
    /** Manual `/compact` is currently running. */
    compacting?: boolean;
    /** No turns yet: export is disabled. */
    empty: boolean;
    traceOpen: boolean;
    onExport: (format: ExportFormat) => void | Promise<void>;
    /** Open the inspector on its Context tab. */
    onOpenContext: () => void;
    onToggleTrace: () => void;
    /** The conversation, for Read aloud. */
    turns: readonly VoiceTurnLike[];
  }
  const { title, provider, model, meter, empty, traceOpen, onExport, onOpenContext, onToggleTrace, onCompact, compacting = false, turns }: Props = $props();

  // "Read transcript" speaks the whole conversation; pressing it again stops it.
  const v = voice();
  const readerState = v.readerState;
  const readingAll = $derived($readerState.sourceId === "transcript" && $readerState.status !== "idle" && $readerState.status !== "error");
  const inbox = $derived($botInboxStore);
  const inspectorAttention = $derived(sliceInspectorFacts(inbox.projection).attentionCount);
</script>

<header class="convo-h">
  <h1 use:tooltip={title}>{title}</h1>
  {#if provider}
    <span class="chip"><ModelLink {provider} />{#if model}&nbsp;/&nbsp;<ModelLink {provider} {model} />{/if}</span>
  {/if}
  <ChatAgentBinding />
  <div class="ctx">
    <ChatContextMeter {...meter} local={isLocalProviderId(provider)} onOpenPanel={onOpenContext} {onCompact} {compacting} />
    <IconButton icon="speaker" label={readingAll ? "Stop reading the conversation" : "Read the conversation aloud"} pressed={readingAll} disabled={empty} onclick={() => v.readTranscript(turns)} />
    <ChatExportMenu disabled={empty} {onExport} />
    <Button size="sm" icon="trace" aria-pressed={traceOpen} class={traceOpen ? "trace-on" : ""} onclick={onToggleTrace}>Trace</Button>
    <Button
      size="sm"
      icon="inbox"
      aria-pressed={inbox.inspectorOpen}
      aria-label={inspectorAttention > 0 ? `Toggle RunLedger inspector (${inspectorAttention} needing attention)` : "Toggle RunLedger inspector"}
      class={inbox.inspectorOpen ? "trace-on" : ""}
      data-testid="chat-inspector-toggle"
      onclick={() => botInboxStore.toggleInspector()}
    >
      Ledger{#if inspectorAttention > 0}<span class="ledger-badge">{inspectorAttention}</span>{/if}
    </Button>
  </div>
</header>

<style>
  .convo-h {
    display: flex;
    flex-shrink: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    min-height: 53px;
    padding: 10px 24px;
    border-bottom: 1px solid var(--cortex-line);
  }
  h1 {
    min-width: 0;
    max-width: 40ch;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--cortex-t-md);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    height: 24px;
    padding: 0 8px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    white-space: nowrap;
  }
  .ctx { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; min-width: 0; max-width: 100%; margin-left: auto; }
  /* A phone-width header: tighter side padding so the Trace button is never clipped. */
  @media (max-width: 480px) {
    .convo-h { padding-inline: 12px; }
  }
  .ctx :global(.trace-on) { background: var(--cortex-surface-3); border-color: var(--cortex-line-strong); }
  .ledger-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--cortex-warn-tint);
    color: var(--cortex-warn);
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    font-weight: 600;
    line-height: 1;
  }
</style>
