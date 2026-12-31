<script lang="ts">
  import { chatStore, type ChatContext, type ChatTurn } from "$lib/stores/chat-store.js";
  import { formatSessionCost as formatCost } from "$lib/stores/chat-cost.js";
  import { formatTokens, splitTokens } from "@reactive-agents/ui-core";
  import RollingNumber from "$lib/components/RollingNumber.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Meter from "$lib/components/kit/Meter.svelte";
  import {
    contextMeterView,
    initialContextMeterPopoverState,
    isContextMeterPopoverOpen,
    reduceContextMeterPopover,
    shouldDismissOnFocusOut,
    type ContextMeterPopoverEvent,
  } from "$lib/context-meter-view.js";
  import { buildContextBreakdown, type MeasuredContextBreakdown } from "$lib/context-breakdown.js";
  import { tooltip } from "$lib/actions/tooltip.js";

  interface Props {
    /** Latest context-window reading; absent until a run reports one. */
    context: ChatContext | undefined;
    sessionTokens: number;
    sessionTokensIn?: number;
    sessionTokensOut?: number;
    splitComplete?: boolean;
    /** Per-half live estimation flags while a turn is streaming. */
    sessionInEstimated?: boolean;
    sessionOutEstimated?: boolean;
    streaming?: boolean;
    sessionCost: number;
    /** False when the cost is unpriced or a lower bound (a failed sub-agent is not counted). */
    costKnown?: boolean;
    /** The session runs on a local provider: a zero cost reads `free (local)`. */
    local?: boolean;
    /** The most recent assistant turn, for the "last turn" rows. */
    last?: { tokens: number; tokensIn?: number; tokensOut?: number; steps?: number; toolCalls: number } | undefined;
    /** Conversation turns used to compute the honest breakdown popover. Falls back to `chatStore`. */
    turns?: readonly ChatTurn[];
    /** Active session agentConfig (for `systemPrompt` / active tool count). Falls back to `chatStore`. */
    agentConfig?: Readonly<Record<string, unknown>>;
    /** Optional exact per-slice token measurements when provided by a caller or server event. */
    measuredBreakdown?: MeasuredContextBreakdown;
    /** Opens the consolidated inspector on the Context tab. */
    onOpenPanel?: () => void;
    /** One-click manual `/compact` offered when context is filling up. */
    onCompact?: () => void;
    /** Manual `/compact` is currently running. */
    compacting?: boolean;
  }
  const {
    context,
    sessionTokens,
    sessionTokensIn = 0,
    sessionTokensOut = 0,
    splitComplete = true,
    sessionInEstimated = false,
    sessionOutEstimated = false,
    streaming = false,
    sessionCost,
    costKnown = true,
    local = false,
    last,
    turns: turnsProp,
    agentConfig: agentConfigProp,
    measuredBreakdown,
    onOpenPanel,
    onCompact,
    compacting = false,
  }: Props = $props();

  const storeState = $derived($chatStore);
  const activeSession = $derived(
    storeState.activeSessionId
      ? storeState.sessions.find((s) => s.sessionId === storeState.activeSessionId)
      : undefined,
  );
  const breakdown = $derived(
    buildContextBreakdown({
      context,
      turns: turnsProp ?? storeState.activeTurns,
      agentConfig: agentConfigProp ?? activeSession?.agentConfig,
      measured: measuredBreakdown,
    }),
  );

  // Without a known window (a compaction estimate on a fresh session) there is no percentage: tokens only.
  // A reading on the framework's guessed window reads as an estimate and never alarms (context-meter-view.ts).
  const view = $derived(contextMeterView(context));
  const filling = $derived(view.filling);

  // Opens on hover/focus for a quick peek and toggles pinned on click; Escape, action, or outside click dismisses.
  let popoverState = $state(initialContextMeterPopoverState());
  let wrapEl = $state<HTMLDivElement | null>(null);
  const open = $derived(isContextMeterPopoverOpen(popoverState));

  function blurWithinWrap() {
    if (typeof document === "undefined" || !wrapEl) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && wrapEl.contains(active)) {
      active.blur();
    }
  }

  function dispatchPopover(event: ContextMeterPopoverEvent) {
    popoverState = reduceContextMeterPopover(popoverState, event);
  }

  function closePopover(reason: "action" | "escape" | "outside-click" = "action") {
    dispatchPopover(reason);
    blurWithinWrap();
  }

  function handleWindowClick() {
    if (open) closePopover("outside-click");
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && open) closePopover("escape");
  }

  function handleFocusOut(e: FocusEvent) {
    if (open && shouldDismissOnFocusOut(wrapEl, e.relatedTarget)) {
      dispatchPopover("focusout");
    }
  }

  const lastSplit = $derived(last ? splitTokens(last.tokensIn, last.tokensOut, last.tokens) : null);

  const rows = $derived([
    ...view.rows,
    ["Session tokens", sessionTokens.toLocaleString()],
    ...(sessionTokens > 0
      ? [
          ["Session input", `${!splitComplete || sessionInEstimated ? "~" : ""}${sessionTokensIn.toLocaleString()}`],
          ["Session output", `${!splitComplete || sessionOutEstimated ? "~" : ""}${sessionTokensOut.toLocaleString()}`],
        ]
      : []),
    ...(sessionCost > 0 || !costKnown || (local && sessionTokens > 0) ? [["Session cost", formatCost(sessionCost, costKnown, local)]] : []),
    ...(last
      ? [
          ["Last reply", `${lastSplit!.estimated ? "~" : ""}${last.tokens.toLocaleString()} tokens`],
          ...(lastSplit!.estimated
            ? [
                ["Last reply in", `~${lastSplit!.tokensIn.toLocaleString()}`],
                ["Last reply out", `~${lastSplit!.tokensOut.toLocaleString()}`],
              ]
            : [
                ["Last reply in", lastSplit!.tokensIn.toLocaleString()],
                ["Last reply out", lastSplit!.tokensOut.toLocaleString()],
              ]),
          ...(last.steps ? [["Steps", String(last.steps)]] : []),
          ["Tool calls", String(last.toolCalls)],
        ]
      : []),
  ] as [string, string][]);
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleWindowKeydown} />

<div
  bind:this={wrapEl}
  class="relative meter-wrap"
  role="presentation"
  onmouseenter={() => dispatchPopover("mouseenter")}
  onmouseleave={() => dispatchPopover("mouseleave")}
  onfocusout={handleFocusOut}
  onclick={(e) => e.stopPropagation()}
>
  <button
    type="button"
    data-testid="context-meter-trigger"
    onclick={() => dispatchPopover("trigger-click")}
    onfocus={() => dispatchPopover("focus")}
    aria-expanded={open}
    aria-label="Context and usage details"
    class="trigger"
  >
    <!-- Linear context meter (kit Meter): the signal fill only while a reply streams. -->
    <span class="ctx-meter">
      <Meter
        value={view.fill}
        max={100}
        label="Context window in use"
        live={streaming}
        tone={view.tone}
      />
      <!-- No native title: hovering/clicking opens the details popover, which carries the unconfirmed-window note. -->
      <span class="ctx-data">
        <span>{view.head}</span>
        {#if view.tokens !== undefined && context}<span>{view.tokens}</span>{:else if sessionTokens > 0}<span><RollingNumber value={sessionTokens} format={formatTokens} /> tok</span>{/if}
      </span>
    </span>
    {#if sessionCost > 0 || ((!costKnown || local) && sessionTokens > 0)}
      <!-- No tooltip: hovering this button opens the details popover, which names the cost. -->
      <span class="cost">{formatCost(sessionCost, costKnown, local)}</span>
    {/if}
  </button>
  {#if filling && onCompact}
    <Button
      size="sm"
      variant="default"
      icon="compress"
      disabled={compacting || streaming}
      data-testid="context-meter-compact"
      title="Summarise older messages to free context"
      onclick={() => {
        closePopover();
        onCompact();
      }}
    >{compacting ? "Compacting…" : "Compact"}</Button>
  {/if}

  {#if open}
    <div
      role="dialog"
      aria-label="Context and usage"
      data-testid="context-meter-popover"
      class="chat-menu-in pop"
    >
      {#if breakdown.hasData}
        <section class="bd-section" aria-label="Where tokens went">
          <div class="bd-head">
            <span class="bd-title">Token breakdown</span>
            <span
              class="bd-tag"
              use:tooltip={breakdown.source === "measured" ? "Exact counts reported for this reading" : "Estimated from client-side text where available"}
            >{breakdown.source === "measured" ? "measured" : "estimated"}</span>
          </div>
          <ul class="bd-list">
            {#each breakdown.slices as slice (slice.id)}
              <li class="bd-item">
                <div class="bd-row">
                  <span class="bd-label">{slice.label}</span>
                  <span class="bd-val">
                    {#if slice.tokens === null}
                      —
                    {:else}
                      {slice.source === "estimated" && slice.tokens > 0 ? "~" : ""}{formatTokens(slice.tokens)}
                    {/if}
                  </span>
                </div>
                {#if slice.pct !== null && slice.tokens !== null && slice.tokens > 0}
                  <div class="bd-track" aria-hidden="true">
                    <span class="bd-fill" class:bd-fill-est={slice.source === "estimated"} style="width: {Math.max(2, slice.pct)}%"></span>
                  </div>
                {/if}
                {#if slice.detail}
                  <span class="bd-detail">{slice.detail}</span>
                {/if}
              </li>
            {/each}
          </ul>
          {#if breakdown.footnote}
            <p class="bd-note">{breakdown.footnote}</p>
          {/if}
        </section>
      {/if}

      <dl class:with-bd={breakdown.hasData}>
        {#each rows as [label, value] (label)}
          <div class="pop-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        {/each}
      </dl>
      {#if view.windowNote}
        <p class="note">{view.windowNote}</p>
      {/if}
      {#if filling}
        <p class="filling">Context is filling up. {onCompact ? "Compact older messages to free space." : "Run /compact to summarise older messages."}</p>
      {/if}
      {#if (filling && onCompact) || onOpenPanel}
        <div class="pop-acts">
          {#if filling && onCompact}
            <Button
              size="sm"
              variant="default"
              icon="compress"
              disabled={compacting || streaming}
              onclick={() => {
                closePopover();
                onCompact();
              }}
            >{compacting ? "Compacting…" : "Compact context"}</Button>
          {/if}
          {#if onOpenPanel}
            <Button
              size="sm"
              variant="ghost"
              data-testid="context-meter-open-panel"
              onclick={() => {
                closePopover();
                onOpenPanel();
              }}
            >Context tab</Button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .meter-wrap { display: inline-flex; align-items: center; gap: 6px; }
  .trigger {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 4px 6px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: none;
    color: var(--cortex-text-3);
    font: inherit;
    cursor: pointer;
  }
  .trigger:hover { background: var(--cortex-surface-2); }
  .ctx-meter { display: grid; gap: 3px; width: 170px; }
  .ctx-data, .cost {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    color: var(--cortex-text-3);
  }
  .pop {
    position: absolute;
    right: 0;
    top: calc(100% + 8px);
    z-index: var(--cortex-z-drawer);
    width: 19rem;
    padding: 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    box-shadow: var(--cortex-shadow-pop);
    font-size: var(--cortex-t-xs);
    transform-origin: top right;
  }
  .bd-section {
    padding-bottom: 10px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .bd-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .bd-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .bd-tag {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    padding: 1px 6px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
  }
  .bd-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 6px;
  }
  .bd-item { display: grid; gap: 2px; }
  .bd-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  .bd-label { color: var(--cortex-text-2); }
  .bd-val {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text);
  }
  .bd-track {
    height: 3px;
    border-radius: 999px;
    background: var(--cortex-surface-2);
    overflow: hidden;
  }
  .bd-fill {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: var(--cortex-accent);
  }
  .bd-fill-est {
    opacity: 0.72;
  }
  .bd-detail {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .bd-note {
    margin: 8px 0 0;
    font-size: var(--cortex-t-2xs);
    line-height: 1.35;
    color: var(--cortex-text-3);
  }
  dl { display: grid; gap: 6px; margin: 0; }
  dl.with-bd { margin-top: 10px; }
  .pop-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
  dt { color: var(--cortex-text-2); }
  dd { margin: 0; text-align: right; font-family: var(--cortex-font-data); font-variant-numeric: tabular-nums; color: var(--cortex-text); }
  .filling { margin: 8px 0 0; color: var(--cortex-warn); }
  .pop-acts { margin-top: 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .note { margin: 8px 0 0; color: var(--cortex-text-2); }
</style>
