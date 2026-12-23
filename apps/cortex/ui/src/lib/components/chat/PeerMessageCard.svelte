<script lang="ts">
  /**
   * Compact card for one bot-to-bot peer message or reply in a Bot's Home Chat.
   * Shows the sender, the message kind, a "Reply requested" badge while the sender
   * waits, and the body (long text clamps behind Show more).
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    peerBodyIsLong,
    peerMessageLabel,
    type PeerMessageInfo,
  } from "$lib/peer-message-turn.js";

  interface Props {
    info: PeerMessageInfo;
  }
  const { info }: Props = $props();

  let expanded = $state(false);
  const long = $derived(peerBodyIsLong(info.body));
</script>

<article class="peer-card" data-testid="peer-message-card" data-kind={info.kind} data-reply={info.isReply}>
  <header class="peer-head">
    <Icon name="agents" size="sm" class="peer-icon" />
    <span class="peer-label" data-testid="peer-message-label">{peerMessageLabel(info)}</span>
    <Badge tone={info.kind === "question" ? "accent" : "neutral"}>{info.isReply ? "reply" : info.kind}</Badge>
    {#if info.awaitingReply}
      <Badge tone="warn"><span data-testid="peer-awaiting-reply">Reply requested</span></Badge>
    {/if}
  </header>
  <p class="peer-route">
    {info.fromBotId}{#if info.toBotId} → {info.toBotId}{/if}
  </p>
  {#if info.body}
    <p class="peer-body" class:clamped={long && !expanded} data-testid="peer-message-body">{info.body}</p>
    {#if long}
      <button
        type="button"
        class="peer-toggle"
        aria-expanded={expanded}
        data-testid="peer-message-toggle"
        onclick={() => { expanded = !expanded; }}
      >
        {expanded ? "Show less" : "Show more"}
      </button>
    {/if}
  {/if}
</article>

<style>
  .peer-card {
    display: grid;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    text-align: left;
  }
  .peer-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    min-width: 0;
  }
  .peer-head :global(.peer-icon) {
    color: var(--cortex-accent);
    flex-shrink: 0;
  }
  .peer-label {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .peer-route {
    margin: 0;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    overflow-wrap: anywhere;
  }
  .peer-body {
    margin: 0;
    font-size: var(--cortex-t-sm);
    line-height: var(--cortex-lh-read);
    color: var(--cortex-text-2);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .peer-body.clamped {
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .peer-toggle {
    justify-self: start;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-accent);
    font: inherit;
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
</style>
