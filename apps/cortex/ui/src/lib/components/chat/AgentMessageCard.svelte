<script lang="ts">
  /**
   * One card for every `<agent_message>` envelope in a Bot's Home Chat: a reflex firing, a worker
   * report, a peer message or a handoff. Source icon + label, ONE truthful status pill, a clickable
   * "Inspect run" when the message names a run, a markdown body and a collapsible metadata block.
   * Never renders raw envelope XML: everything comes from `parseAgentMessageEnvelope`.
   */
  import { getContext } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import GuardedMarkdown from "$lib/components/GuardedMarkdown.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { agentMessageStatusLabel, type AgentMessageEnvelope, type AgentMessageStatus } from "$lib/agent-message-envelope.js";
  import { requestRunDrill } from "$lib/stores/run-drill.js";

  interface BotSubAgentNavigator {
    readonly openWorker: (workerId: string) => void;
  }

  interface Props {
    envelope: AgentMessageEnvelope;
  }
  const { envelope }: Props = $props();

  const botNav = getContext<BotSubAgentNavigator | undefined>("botSubAgentNavigator");
  let metaOpen = $state(false);
  let expanded = $state(false);

  const TONE: Record<AgentMessageStatus, "ok" | "bad" | "accent" | "warn" | "neutral"> = {
    completed: "ok",
    failed: "bad",
    handoff: "accent",
    question: "warn",
    status: "neutral",
  };
  const ICON = { reflex: "bolt", worker: "agents", peer: "agents", system: "agents" } as const;

  const long = $derived(envelope.body.length > 600 || envelope.body.split("\n").length > 14);
  const metaRows = $derived.by(() => {
    const rows: [string, string | undefined][] = [
      ["Message", envelope.meta.messageId],
      ["From", envelope.meta.senderId],
      ["To", envelope.meta.recipientId],
      ["Origin", envelope.meta.origin],
      ["Correlation", envelope.meta.correlationId],
      ["Hops", envelope.meta.hopCount],
      ["Trust", envelope.meta.trust],
      ["Kind", envelope.meta.kind],
      ["Run", envelope.runId],
    ];
    return rows.filter((r): r is [string, string] => typeof r[1] === "string" && r[1] !== "");
  });
</script>

<article
  class="am-card"
  data-testid="agent-message-card"
  data-source={envelope.source}
  data-status={envelope.status}
>
  <header class="am-head">
    <Icon name={ICON[envelope.source]} size="sm" class="am-icon" />
    {#if envelope.workerId && envelope.source === "worker"}
      <button
        type="button"
        class="am-label am-label-link"
        data-testid="worker-wake-badge"
        data-worker-id={envelope.workerId}
        use:tooltip={`Open ${envelope.sourceLabel} chat`}
        onclick={() => botNav?.openWorker(envelope.workerId!)}
      >{envelope.sourceLabel}</button>
    {:else}
      <span class="am-label" data-testid="agent-message-label">{envelope.sourceLabel}</span>
    {/if}
    <span data-testid="agent-message-status"><Badge tone={TONE[envelope.status]}>{agentMessageStatusLabel(envelope.status)}</Badge></span>
    {#if envelope.runId}
      <button
        type="button"
        class="am-inspect"
        data-testid="agent-message-inspect-run"
        data-run-id={envelope.runId}
        use:tooltip={`Open the transcript of run ${envelope.runId}`}
        onclick={() => requestRunDrill(envelope.runId!)}
      >
        <Icon name="trace" size="sm" />
        <span>Inspect run</span>
      </button>
    {/if}
  </header>

  {#if envelope.body}
    <div class="am-body" class:clamped={long && !expanded} data-testid="agent-message-body">
      <GuardedMarkdown markdown={envelope.body} showCopy={false} />
    </div>
    {#if long}
      <button type="button" class="am-toggle" aria-expanded={expanded} data-testid="agent-message-expand" onclick={() => { expanded = !expanded; }}>
        {expanded ? "Show less" : "Show more"}
      </button>
    {/if}
  {/if}

  {#if metaRows.length > 0}
    <button type="button" class="am-toggle am-meta-toggle" aria-expanded={metaOpen} data-testid="agent-message-meta-toggle" onclick={() => { metaOpen = !metaOpen; }}>
      <span class="am-chev" class:open={metaOpen}><Icon name="chevron" size="sm" /></span>
      <span>Details</span>
    </button>
    {#if metaOpen}
      <dl class="am-meta" data-testid="agent-message-meta">
        {#each metaRows as [k, v] (k)}
          <div><dt>{k}</dt><dd>{v}</dd></div>
        {/each}
      </dl>
    {/if}
  {/if}
</article>

<style>
  .am-card {
    display: grid;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    text-align: left;
  }
  .am-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
  .am-head :global(.am-icon) { color: var(--cortex-accent); flex-shrink: 0; }
  .am-label {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
    background: transparent;
    border: 0;
    padding: 0;
    font-family: inherit;
  }
  .am-label-link { cursor: pointer; }
  .am-label-link:hover { color: var(--cortex-accent); }
  .am-inspect {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border-radius: 999px;
    border: 1px solid var(--cortex-line-strong);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font: inherit;
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
  .am-inspect:hover { color: var(--cortex-text); background: var(--cortex-surface-3, var(--cortex-surface-2)); }
  .am-body { min-width: 0; font-size: var(--cortex-t-sm); line-height: var(--cortex-lh-read); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .am-body.clamped { max-height: 9.5em; overflow: hidden; mask-image: linear-gradient(#000 70%, transparent); }
  .am-toggle {
    justify-self: start;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-accent);
    font: inherit;
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
  .am-meta-toggle { color: var(--cortex-text-3); }
  .am-chev { display: inline-flex; transition: transform 120ms ease; }
  .am-chev.open { transform: rotate(90deg); }
  .am-meta { margin: 0; display: grid; gap: 4px; font-size: var(--cortex-t-2xs); }
  .am-meta div { display: flex; gap: 8px; min-width: 0; }
  .am-meta dt { flex: 0 0 76px; color: var(--cortex-text-3); }
  .am-meta dd { margin: 0; font-family: var(--cortex-font-data); color: var(--cortex-text-2); overflow-wrap: anywhere; }
</style>
