<script lang="ts">
  import Tooltip from "$lib/components/Tooltip.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import type { IconName } from "$lib/icons.js";
  import { onMount, untrack } from "svelte";
  import type { ChatTurn } from "$lib/stores/chat-store.js";
  import type { ChatSession } from "$lib/stores/chat-store.js";
  import type { ChatTotals } from "$lib/stores/chat-cost.js";
  import { buildSessionContext } from "$lib/chat-session-context.js";
  import { formatSessionCost as formatCost } from "$lib/stores/chat-cost.js";
  import { isLocalProviderId } from "$lib/local-cost.js";
  import ChatTurnTimeline from "$lib/components/ChatTurnTimeline.svelte";
  import ContextSources from "$lib/components/ContextSources.svelte";
  import ContextWindowPanel from "$lib/components/context/ContextWindowPanel.svelte";
  import LlmCallDrawer from "$lib/components/llm-call/LlmCallDrawer.svelte";
  import RunContinuation from "$lib/components/run/RunContinuation.svelte";
  import { continuedFromLink } from "$lib/run-continuation.js";
  import TracePanel from "$lib/components/TracePanel.svelte";
  import RunCauseCard from "$lib/components/run/RunCauseCard.svelte";
  import ChatTurnReceipt from "$lib/components/chat/ChatTurnReceipt.svelte";
  import ChatToolSurface from "$lib/components/chat/ChatToolSurface.svelte";
  import ChatLedgerInspector from "$lib/components/chat/ChatLedgerInspector.svelte";
  import InspectorDelegationTree from "$lib/components/chat/InspectorDelegationTree.svelte";
  import BotRightPaneBody from "$lib/components/autonomics/BotRightPaneBody.svelte";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
    type BotRightPaneTab,
  } from "$lib/stores/inspector-host.js";
  import { sliceInspectorFacts } from "$lib/bot-inbox.js";
  import { causeOpenByDefault } from "$lib/run-cause.js";
  import { chatCauseLoops } from "$lib/chat-cause.js";
  import { parseTurnTraceResponse, runViewHref, traceUrl, type RunTraceView } from "$lib/chat-export.js";
  import { saveTextFile } from "$lib/chat-download.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";

  interface Props {
    /** The assistant turn to inspect; absent until one exists. */
    turn: ChatTurn | undefined;
    /** Session row used by the Context tab. */
    session?: ChatSession;
    /** Server-summed totals used by the Context tab. */
    totals?: ChatTotals;
    /** All turns, used by the Context tab and the turn selector. */
    turns?: readonly ChatTurn[];
    /** Needed to fetch the turn's real run trace. */
    sessionId?: string;
    onClose: () => void;
    /** Float over the conversation (narrow windows) instead of sharing the row. */
    overlay?: boolean;
    /** Effective width after the parent clamps for available room. */
    width: number;
    /** Reports a user-chosen width back to the parent. */
    onWidth: (w: number) => void;
    /** Initial tab to show when the drawer mounts. */
    initialTab?: "context" | "steps" | "trace" | "surface" | "receipt" | "ledger";
    /** Called when the user picks a turn from the Context tab or selector. */
    onSelectTurn?: (id: number) => void;
  }
  const { turn: turnProp, session, totals, turns = [], sessionId, onClose, overlay = false, width, onWidth, initialTab = "context", onSelectTurn }: Props = $props();
  // Default to the latest assistant turn when opened without an explicit turn; preserve an explicit turn when passed.
  const turn = $derived(turnProp ?? turns.findLast((t) => t.role === "assistant"));

  type Tab = "context" | "steps" | "trace" | "surface" | "receipt" | "ledger";
  const TABS: ReadonlyArray<{ id: Tab; label: string }> = [
    { id: "context", label: "Context" },
    { id: "steps", label: "Steps" },
    { id: "trace", label: "Trace" },
    { id: "surface", label: "Tool Surface" },
    { id: "receipt", label: "Receipt" },
    { id: "ledger", label: "Ledger" },
  ];
  const BOT_TABS: ReadonlyArray<{ id: BotRightPaneTab; label: string; icon: IconName }> = [
    { id: "home", label: "Home", icon: "home" },
    { id: "settings", label: "Settings", icon: "settings" },
    { id: "triggers", label: "Reflexes", icon: "bolt" },
    { id: "team", label: "Team", icon: "agents" },
    { id: "inspector", label: "Inspector", icon: "trace" },
  ];
  const botCtx = $derived($botWorkspaceInspectorContext);
  const ledgerAttention = $derived(sliceInspectorFacts($botInboxStore.projection).attentionCount);
  let botTab = $state<BotRightPaneTab>(
    untrack(() => ($inspectedAutonomousRun || $inspectedDelegation ? "inspector" : "home")),
  );
  let tab = $state<Tab>(untrack(() => initialTab));
  let lastInitialTab = untrack(() => initialTab);
  let lastBotId = untrack(() => $botWorkspaceInspectorContext?.botId ?? null);
  $effect(() => {
    if (initialTab !== lastInitialTab) {
      lastInitialTab = initialTab;
      tab = initialTab;
      if (botCtx) botTab = "inspector";
    }
  });
  $effect(() => {
    const nextBotId = botCtx?.botId ?? null;
    if (nextBotId !== lastBotId) {
      lastBotId = nextBotId;
      if (nextBotId && !$inspectedAutonomousRun && !$inspectedDelegation && !$requestedBotRightTab) {
        botTab = "home";
      }
    }
  });
  $effect(() => {
    const req = $requestedBotRightTab;
    if (req && botCtx) {
      botTab = req;
      requestedBotRightTab.set(null);
    }
  });
  $effect(() => {
    if ($inspectedAutonomousRun || $inspectedDelegation) {
      if (botCtx) botTab = "inspector";
      tab = "ledger";
    }
  });

  function backToHome() {
    inspectedAutonomousRun.set(null);
    inspectedDelegation.set(null);
    botTab = "home";
  }
  // The Receipt tab is the receipt's one home. Once opened it stays mounted (hidden on other tabs):
  // a fresh section would start over at "Loading the receipt…" and read the route again.
  let receiptOpened = $state(untrack(() => initialTab === "receipt"));
  $effect(() => {
    if (tab === "receipt") receiptOpened = true;
  });

  // ── Inspector tablist overflow affordances (0 clipped/unclickable tabs at 1280x720) ──
  let tabListEl = $state<HTMLDivElement | null>(null);
  let canScrollTabsLeft = $state(false);
  let canScrollTabsRight = $state(false);

  function syncTabScroll() {
    const el = tabListEl;
    if (!el) {
      canScrollTabsLeft = false;
      canScrollTabsRight = false;
      return;
    }
    canScrollTabsLeft = el.scrollLeft > 2;
    canScrollTabsRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
  }

  function scrollTabsBy(delta: number) {
    const el = tabListEl;
    if (!el) return;
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ left: delta, behavior: reduce ? "auto" : "smooth" });
  }

  $effect(() => {
    const el = tabListEl;
    void width;
    void ledgerAttention;
    if (!el) return;
    syncTabScroll();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncTabScroll());
    ro.observe(el);
    return () => ro.disconnect();
  });

  $effect(() => {
    const el = tabListEl;
    const activeId = `chat-trace-tab-${tab}`;
    if (!el) return;
    const activeBtn = el.querySelector<HTMLElement>(`#${activeId}`);
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      activeBtn.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest", inline: "nearest" });
    }
    syncTabScroll();
  });

  // ── Width: wide enough to read tool args, user-resizable, remembered ────────
  const WIDTH_KEY = "cortex.chat.traceWidth";
  const MIN_W = 320;
  const MAX_W = 760;
  const readWidth = (): number => {
    try {
      const n = Number(localStorage.getItem(WIDTH_KEY));
      return Number.isFinite(n) && n >= MIN_W && n <= MAX_W ? n : 448;
    } catch {
      return 448;
    }
  };
  let desired = $state(readWidth());
  onMount(() => onWidth(desired));
  const setWidth = (w: number) => {
    desired = Math.min(MAX_W, Math.max(MIN_W, Math.round(w)));
    onWidth(desired);
    try {
      localStorage.setItem(WIDTH_KEY, String(desired));
    } catch {
      /* storage unavailable: the width still applies for this visit */
    }
  };
  function startResize(e: PointerEvent) {
    const startX = e.clientX;
    const startW = width;
    const move = (ev: PointerEvent) => setWidth(startW + (startX - ev.clientX));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    e.preventDefault();
  }
  function onEsc(e: KeyboardEvent) {
    if (overlay && e.key === "Escape") onClose();
  }
  function resizeKey(e: KeyboardEvent) {
    if (e.key === "ArrowLeft") setWidth(width + 24);
    else if (e.key === "ArrowRight") setWidth(width - 24);
    else return;
    e.preventDefault();
  }

  // ── Context tab data ───────────────────────────────────────────────────────
  const calls = $derived(turn?.toolCalls ?? []);
  const latestContextFor = (ts: readonly ChatTurn[]) => [...ts].reverse().find((t) => t.context)?.context;
  const sessionContext = $derived(buildSessionContext({ session, totals, turns, latestContext: turn?.context ?? latestContextFor(turns) }));
  const sessionLocal = $derived(isLocalProviderId(sessionContext.provider));
  const assistantTurns = $derived(turns.filter((t) => t.role === "assistant"));
  const formatTs = (ts: number) => (ts ? new Date(ts).toLocaleString() : "–");
  const fmtNum = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

  // ── Run trace (real framework JSONL) ────────────────────────────────────────
  type TraceState =
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "empty"; reason: string }
    | { kind: "error"; message: string }
    | { kind: "ready"; text: string; runs: RunTraceView[] };
  let trace = $state<TraceState>({ kind: "idle" });
  let loadedKey = "";
  let openRuns = $state<Record<string, boolean>>({});

  $effect(() => {
    // The Context tab's window breakdown reads the same trace file, so it loads for that tab too.
    if (tab !== "trace" && tab !== "context") return;
    const t = turn;
    if (!t) {
      trace = { kind: "empty", reason: "Send a message to record a run trace." };
      return;
    }
    if (t.streaming) {
      trace = { kind: "empty", reason: "The trace is written when the run finishes." };
      return;
    }
    if (!t.runId || !sessionId) {
      trace = { kind: "empty", reason: "Tracing was off for this turn, or it predates run traces." };
      return;
    }
    const key = `${sessionId}:${t.id}:${t.runId}`;
    if (key === loadedKey) return;
    loadedKey = key;
    trace = { kind: "loading" };
    const turnId = t.id;
    void fetch(traceUrl(CORTEX_SERVER_URL, sessionId, turnId))
      .then(async (res) => {
        if (loadedKey !== key) return;
        const parsed = await parseTurnTraceResponse(res, t.ts);
        if (loadedKey !== key) return;
        if (parsed.kind === "no-trace") {
          trace = { kind: "empty", reason: parsed.reason };
          return;
        }
        if (parsed.kind === "error") {
          loadedKey = "";
          trace = { kind: "error", message: parsed.message };
          return;
        }
        if (parsed.kind === "empty") {
          trace = { kind: "empty", reason: "The trace file is empty." };
          return;
        }
        trace = { kind: "ready", text: parsed.text, runs: parsed.runs };
        openRuns = Object.fromEntries(parsed.runs.map((r) => [r.runId, true]));
      })
      .catch((e: unknown) => {
        if (loadedKey === key) {
          loadedKey = "";
          trace = { kind: "error", message: e instanceof Error ? e.message : String(e) };
        }
      });
  });

  // The Context tab's window breakdown: the main run's timeline, and its own call drawer for "Inspect call".
  const mainRun = $derived(trace.kind === "ready" ? (trace.runs.find((r) => r.depth === 0) ?? trace.runs[0]) : undefined);
  let inspectingCall = $state<number | null>(null);
  // "Why it ended": the run view's card, over this turn's own run (same diagnosis, `GET /api/runs/:runId/cause`).
  const causeLoops = $derived(chatCauseLoops(mainRun));
  const causeSettled = $derived(!!turn?.runId && !turn.streaming);
  const causeOpen = $derived(causeOpenByDefault(turn?.runFailed ? "failed" : "completed", turn?.runFailed?.ending));

  async function copyJsonl() {
    if (trace.kind !== "ready") return;
    try {
      await navigator.clipboard.writeText(trace.text);
      toast.success("Trace copied", "Raw tracer JSONL");
    } catch {
      toast.error("Copy failed");
    }
  }
  function downloadJsonl() {
    if (trace.kind !== "ready" || !turn?.runId) return;
    saveTextFile(trace.text, `${turn.runId}.jsonl`, "application/x-ndjson");
    toast.success("Trace saved", "Raw tracer JSONL");
  }
  const toggleRun = (id: string) => (openRuns = { ...openRuns, [id]: !(openRuns[id] ?? false) });
</script>

{#snippet causeCard()}
  {#if turn?.runId}
    {#key turn.runId}
      <div data-testid="chat-run-cause">
        <RunCauseCard
          runId={turn.runId}
          settled={causeSettled}
          defaultOpen={causeOpen}
          loops={causeLoops.loops}
          onSelectLoop={() => (tab = "trace")}
          callLoops={causeLoops.callLoops}
          onInspectLoop={(loop) => {
            const id = causeLoops.callOf(loop);
            if (id !== undefined) inspectingCall = id;
          }}
        />
        <!-- The run view has the Decisions, Safety and Judgments tabs; this drawer shows the trace and context only. -->
        <p class="m-0 mt-1.5 text-[11px] text-[var(--cortex-text-3)]" data-testid="chat-cause-run-view-note">
          Decisions, Safety and Judgments for this turn are in the <a class="text-[var(--cortex-accent)] underline underline-offset-2" href={runViewHref(turn.runId)}>run view</a>.
        </p>
      </div>
    {/key}
  {/if}
{/snippet}

{#snippet runBlock(run: RunTraceView)}
  {@const open = openRuns[run.runId] ?? false}
  <!-- One surface per run: the trace inside is `embedded` (no card of its own). -->
  <section class="min-w-0 overflow-hidden rounded-lg border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-1)]">
    <div class="flex items-center">
    <button
      type="button"
      onclick={() => toggleRun(run.runId)}
      aria-expanded={open}
      class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-[12px] text-[var(--cortex-text)] transition-colors hover:bg-[var(--cortex-surface-3)]/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-fill"
    >
      <span class="inline-flex transition-transform motion-reduce:transition-none" style="transform: rotate({open ? '90deg' : '0deg'})"><Icon name="chevron" size="sm" /></span>
      <Tooltip text={run.name} class="min-w-0 flex-1"><span class="block truncate">{run.depth === 0 ? "Main run" : `Sub-agent: ${run.name}`}</span></Tooltip>
      <span class="shrink-0 rounded px-1.5 py-0.5 text-[11px] {run.status === 'failed' ? 'bg-[var(--cortex-bad-tint)] text-[var(--cortex-bad)]' : run.status === 'running' ? 'bg-[var(--cortex-accent-tint)] text-[var(--cortex-accent)]' : 'bg-[var(--cortex-surface-2)] text-[var(--cortex-text-2)]'}">{run.status}</span>
      <span class="shrink-0 tabular-nums text-[11px] text-[var(--cortex-text-2)]">{run.frames.length} {run.frames.length === 1 ? "frame" : "frames"}</span>
    </button>
    <!-- Chat runs are ingested under their task id, which is the tracer's run id, so the run view has them. -->
    <Tooltip text="Open this run in the run view"><a
      href={runViewHref(run.runId)}
      data-testid="chat-trace-run-link"
      aria-label={`Open ${run.depth === 0 ? "main run" : `sub-agent run ${run.name}`} in the run view`}
      class="mr-1.5 flex flex-shrink-0 items-center rounded p-1 text-[var(--cortex-text-2)] transition-colors hover:bg-[var(--cortex-surface-3)] hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-fill"
    ><Icon name="external" size="sm" /></a></Tooltip>
    </div>
    {#if open}
      <div class="border-t border-[color:var(--cortex-line)]">
        {#if run.frames.length > 0}
          <div class="h-[26rem]">
            <TracePanel bounded embedded frames={run.frames} timeline={run.timeline} frame={run.frames.at(-1) ?? null} status={run.status === "running" ? "live" : "done"} />
          </div>
        {:else}
          <p class="m-0 px-3 py-2 text-[12px] text-[var(--cortex-text-2)]">This run recorded no reasoning steps.</p>
        {/if}
        {#if run.children.length > 0}
          <div class="space-y-2 border-t border-[color:var(--cortex-line)] p-2">
            {#each run.children as child (child.runId)}
              {@render runBlock(child)}
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </section>
{/snippet}

<svelte:window onkeydown={onEsc} />
<aside
  data-testid="chat-trace-drawer"
  data-right-pane="true"
  class="chat-drawer-in flex max-w-full flex-shrink-0 flex-col overflow-x-hidden border-l border-[color:var(--cortex-line)]
         {overlay ? 'absolute inset-y-0 right-0 z-drawer bg-[var(--cortex-surface-1)] shadow-2xl' : 'relative h-full bg-[var(--cortex-surface-1)]'}"
  style="width: {width}px"
  aria-label="Inspector"
>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    role="separator"
    aria-orientation="vertical"
    aria-label="Resize inspector"
    aria-valuenow={desired}
    aria-valuemin={MIN_W}
    aria-valuemax={MAX_W}
    tabindex="0"
    onpointerdown={startResize}
    onkeydown={resizeKey}
    class="absolute inset-y-0 left-0 z-10 w-1.5 -translate-x-1/2 cursor-col-resize bg-transparent transition-colors hover:bg-accent-fill/30 focus-visible:bg-accent-fill/40 focus-visible:outline-none"
  ></div>

  <div class="flex flex-shrink-0 items-center justify-between gap-2 px-4 pt-3">
    <div class="flex min-w-0 items-center gap-2">
      <h3 class="m-0 cx-wrap line-clamp-2 text-[15px] font-semibold text-[var(--cortex-text)]">
        {botCtx ? botCtx.botName : "Inspector"}
      </h3>
      {#if botCtx && botTab === "inspector" && ($inspectedAutonomousRun || $inspectedDelegation)}
        <Button
          size="sm"
          variant="ghost"
          icon="back"
          onclick={backToHome}
          data-testid="inspector-back-to-overview"
        >
          Back to Home
        </Button>
      {/if}
    </div>
    <span class="flex-none"><IconButton icon="x" label="Close inspector" onclick={onClose} /></span>
  </div>

  {#if botCtx}
    <div
      role="tablist"
      aria-label="Bot panel sections"
      data-testid="bot-right-pane-tabs"
      class="flex h-8 flex-shrink-0 items-center gap-0.5 overflow-x-auto border-b border-[color:var(--cortex-line)] px-2.5 cortex-no-scrollbar"
    >
      {#each BOT_TABS as bt (bt.id)}
        <button
          type="button"
          role="tab"
          id="bot-right-tab-{bt.id}"
          data-testid="bot-right-tab-{bt.id}"
          aria-selected={botTab === bt.id}
          aria-controls="chat-trace-panel"
          onclick={() => (botTab = bt.id)}
          class="relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 border-0 border-b-[1.5px] bg-transparent px-2 text-[12px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-fill
                 {botTab === bt.id ? 'border-[color:var(--cortex-text)] font-medium text-[var(--cortex-text)]' : 'border-transparent text-[var(--cortex-text-3)] hover:text-[var(--cortex-text-2)]'}"
        ><Icon name={bt.icon} size="sm" /><span>{bt.label}</span>{#if bt.id === "home" && botCtx.pendingGates.length > 0}<span class="text-[11px] font-medium tabular-nums text-[var(--cortex-warn)]">{botCtx.pendingGates.length}</span>{:else if bt.id === "triggers" && botCtx.triggers.length > 0}<span class="text-[11px] tabular-nums text-[var(--cortex-text-3)]">{botCtx.triggers.length}</span>{/if}</button>
      {/each}
    </div>
  {/if}

  {#if !botCtx || botTab === "inspector"}
    <InspectorDelegationTree activeRunId={turn?.runId} />

    <div
      data-testid="inspector-tablist-wrap"
      class="inspector-tablist-wrap relative flex min-w-0 flex-shrink-0 items-center border-b border-[color:var(--cortex-line)]"
    >
      {#if canScrollTabsLeft}
        <button
          type="button"
          data-testid="inspector-tabs-scroll-left"
          aria-label="Scroll inspector tabs left"
          onclick={() => scrollTabsBy(-120)}
          class="inspector-tab-scroll-btn inspector-tab-scroll-left"
        ><span class="inline-flex rotate-180"><Icon name="chevron" size="sm" /></span></button>
      {/if}
      <div
        bind:this={tabListEl}
        onscroll={syncTabScroll}
        role="tablist"
        aria-label="Inspector sections"
        data-testid="inspector-tablist"
        class="inspector-tablist flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-3 pt-1.5 cortex-no-scrollbar"
      >
        {#each TABS as t (t.id)}
          <button
            type="button"
            role="tab"
            id="chat-trace-tab-{t.id}"
            data-testid="chat-trace-tab-{t.id}"
            aria-selected={tab === t.id}
            aria-controls="chat-trace-panel"
            onclick={() => (tab = t.id)}
            class="inspector-tab -mb-px inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap border-0 border-b-2 bg-transparent px-2 py-1.5 text-[12px] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-fill
                   {tab === t.id ? 'border-accent-fill font-medium text-[var(--cortex-text)]' : 'border-transparent text-[var(--cortex-text-2)] hover:text-[var(--cortex-text)]'}"
          >{t.label}{#if t.id === "ledger" && ledgerAttention > 0}<span class="inline-flex min-w-[16px] items-center justify-center rounded-full bg-[var(--cortex-warn-tint)] px-1 text-[11px] font-semibold tabular-nums text-[var(--cortex-warn)]">{ledgerAttention}</span>{/if}</button>
        {/each}
      </div>
      {#if canScrollTabsRight}
        <button
          type="button"
          data-testid="inspector-tabs-scroll-right"
          aria-label="Scroll inspector tabs right"
          onclick={() => scrollTabsBy(120)}
          class="inspector-tab-scroll-btn inspector-tab-scroll-right"
        ><Icon name="chevron" size="sm" /></button>
      {/if}
    </div>
  {/if}

  <div id="chat-trace-panel" role="tabpanel" aria-labelledby={botCtx && botTab !== "inspector" ? `bot-right-tab-${botTab}` : `chat-trace-tab-${tab}`} class="flex min-h-0 flex-1 flex-col">
    {#if botCtx && botTab !== "inspector"}
      <BotRightPaneBody
        tab={botTab}
        context={botCtx}
        onInspectRun={(run) => {
          inspectedAutonomousRun.set(run);
          botTab = "inspector";
          tab = "ledger";
        }}
        onInspectDelegation={(batch, legId) => {
          inspectedDelegation.set({ batch, selectedLegId: legId });
          botTab = "inspector";
          tab = "ledger";
        }}
        onSwitchTab={(next) => (botTab = next)}
      />
    {:else}
    {#if (tab === "steps" || tab === "trace" || tab === "surface" || tab === "receipt") && assistantTurns.length > 1}
      <div class="flex-shrink-0 border-b border-[color:var(--cortex-line)] px-4 py-2">
        <div class="flex items-center gap-2 text-[11px] text-[var(--cortex-text-2)]">
          <label for="chat-trace-turn">Turn</label>
          <Select
            id="chat-trace-turn"
            class="min-w-0 flex-1"
            value={turn ? String(turn.id) : ""}
            options={assistantTurns.map((t) => ({ value: String(t.id), label: `#${t.id} · ${formatTs(t.ts)} · ${t.tokensUsed} tok` }))}
            onchange={(v) => {
              const id = Number(v);
              if (Number.isFinite(id)) onSelectTurn?.(id);
            }}
          />
        </div>
      </div>
    {/if}
    {#if (tab === "steps" || tab === "trace") && turn?.continuedFrom}
      <!-- A Continue is its own run with its own trace file; this names the run it picked up from. -->
      <div class="flex-shrink-0 border-b border-[color:var(--cortex-line)] px-4 py-2"><RunContinuation from={continuedFromLink(turn)} /></div>
    {/if}
    {#if tab === "context"}
      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4 space-y-4">
        {@render causeCard()}
        {#if trace.kind === "empty" || trace.kind === "error"}
          <div class="space-y-2">
            {#if turn?.context?.tokensUsed && turn.context.tokensUsed > 0}
              <div>
                <span
                  data-testid="turn-zero-prompt-badge"
                  class="inline-flex items-center rounded-[var(--cortex-r-chip)] border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-2)] px-[7px] py-[1px] font-mono text-[11px] tabular-nums leading-[1.4] text-[var(--cortex-text-2)]"
                >
                  Turn 0 prompt: {Math.round(turn.context.tokensUsed).toLocaleString("en-US")} tok
                </span>
              </div>
            {/if}
            <p class="m-0 text-[12px] text-[var(--cortex-text-3)]">{trace.kind === "error" ? `Could not load the trace: ${trace.message}` : trace.reason} The window breakdown needs the run trace.</p>
          </div>
        {:else}
          <ContextWindowPanel timeline={mainRun?.timeline ?? []} window={sessionContext.contextLimit ?? undefined} turnZeroPromptTokens={turn?.context?.tokensUsed} loading={trace.kind !== "ready"} live={turn?.streaming === true} onInspect={(c) => (inspectingCall = c.id)} />
        {/if}
        <ContextSources skills={turn?.skills} recall={turn?.recalled ? { reported: true, items: turn.recalled } : undefined} claimsFiltered={turn?.claimsFiltered} agentId={session?.stableAgentId} runId={turn?.runId} settledKey={turn?.streaming ? "" : "done"} />
        <section>
          <h4 class="m-0 mb-1.5 text-[11px] font-medium text-[var(--cortex-text-2)]">Session</h4>
          <dl class="m-0 divide-y divide-[color:var(--cortex-line)] rounded-lg border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-2)]/50">
            {#each [
              ["Session", sessionContext.sessionName],
              ["Provider", sessionContext.provider],
              ["Model", sessionContext.model],
              ["Context limit", sessionContext.contextLimit ? `${sessionContext.windowEstimated ? "~" : ""}${sessionContext.contextLimit.toLocaleString()}${sessionContext.windowEstimated ? " (not confirmed)" : ""}` : "–"],
              ["Usage", sessionContext.usagePct === null ? "–" : `${sessionContext.estimated || sessionContext.windowEstimated ? "~" : ""}${sessionContext.usagePct}%`],
              ["Total tokens", fmtNum(sessionContext.totalTokens)],
              ["Input tokens", `${sessionContext.inputEstimated ? "~" : ""}${sessionContext.inputTokens.toLocaleString()}`],
              ["Output tokens", `${sessionContext.outputEstimated ? "~" : ""}${sessionContext.outputTokens.toLocaleString()}`],
              ["Cache read", sessionContext.cacheReadTokens ? `${sessionContext.cachePartial ? "~" : ""}${sessionContext.cacheReadTokens.toLocaleString()}` : "–"],
              ["Cache write", sessionContext.cacheWriteTokens ? `${sessionContext.cachePartial ? "~" : ""}${sessionContext.cacheWriteTokens.toLocaleString()}` : "–"],
              ["Billed tokens", sessionContext.billedTokens ? sessionContext.billedTokens.toLocaleString() : "–"],
              ["Reasoning", sessionContext.reasoningTokens ? `${sessionContext.reasoningEstimated ? "~" : ""}${sessionContext.reasoningTokens.toLocaleString()}` : "–"],
              ["Sub-agent tokens", sessionContext.subAgentCount ? `${sessionContext.subAgentTokens.toLocaleString()} (${sessionContext.subAgentCount})` : "–"],
              ["Sub-agent cost", sessionContext.subAgentCount ? formatCost(sessionContext.subAgentCostUsd, sessionContext.subAgentCostKnown, sessionLocal) : "–"],
              ["Thinking (~)", sessionContext.thinkingTokens ? `~${sessionContext.thinkingTokens.toLocaleString()}` : "–"],
              ["Total cost", formatCost(sessionContext.costUsd, sessionContext.costKnown, sessionLocal)],
              ["Messages", String(sessionContext.messageCount)],
              ["User messages", String(sessionContext.userCount)],
              ["Assistant messages", String(sessionContext.assistantCount)],
              ["Session created", sessionContext.createdAt ? formatTs(sessionContext.createdAt) : "–"],
              ["Last activity", sessionContext.lastActivity ? formatTs(sessionContext.lastActivity) : "–"],
            ] as [label, value] (label)}
              <div class="flex items-baseline justify-between gap-4 px-3 py-2 text-[12px]">
                <dt class="flex-shrink-0 text-[var(--cortex-text-2)]">{label}</dt>
                <dd class="m-0 min-w-0 text-right tabular-nums text-[var(--cortex-text)]"><Tooltip text={value} class="min-w-0 max-w-full"><span class="block truncate">{value}</span></Tooltip></dd>
              </div>
            {/each}
          </dl>
        </section>

        {#if sessionContext.contextLimit}
          <section>
            <h4 class="m-0 mb-1.5 text-[11px] font-medium text-[var(--cortex-text-2)]">Context window</h4>
            <div class="rounded-lg border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-2)]/50 px-3 py-2.5">
              <div class="mb-1.5 flex items-baseline justify-between text-[12px]">
                <span class="text-[var(--cortex-text-2)]">Used</span>
                <span class="tabular-nums text-[var(--cortex-text)]">{sessionContext.usagePct ?? 0}%{sessionContext.estimated || sessionContext.windowEstimated ? " ~" : ""}{sessionContext.windowEstimated ? " (window not confirmed)" : ""}</span>
              </div>
              <div class="h-1.5 overflow-hidden rounded-full bg-[var(--cortex-surface-3)]" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={sessionContext.usagePct ?? 0} aria-label="Context window used">
                <div class="h-full rounded-full bg-accent-fill" style="width: {Math.min(100, Math.max(0, sessionContext.usagePct ?? 0))}%"></div>
              </div>
            </div>
          </section>
        {/if}

        <section>
          <h4 class="m-0 mb-1.5 text-[11px] font-medium text-[var(--cortex-text-2)]">Raw messages</h4>
          <div class="space-y-2">
            {#each sessionContext.rawMessages as m (m.id)}
              <details class="rounded-lg border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-2)]/50">
                <summary class="cursor-pointer px-3 py-2 text-[12px] text-[var(--cortex-text)]">
                  <span class="font-medium">{m.role}</span> · #{m.id} · {formatTs(m.ts)}
                  {#if m.tokens} · {m.tokens} tok{/if}
                </summary>
                <div class="border-t border-[color:var(--cortex-line)] px-3 py-2">
                  <p class="m-0 mb-2 whitespace-pre-wrap break-words text-[12px] text-[var(--cortex-text-2)]">{m.content.slice(0, 400)}{m.content.length > 400 ? "…" : ""}</p>
                  {#if m.role === "assistant"}
                    <button
                      type="button"
                      onclick={() => { onSelectTurn?.(m.id); tab = "steps"; }}
                      class="rounded-md border border-[color:var(--cortex-line)] px-2 py-1 text-[11px] text-[var(--cortex-text)] hover:bg-[var(--cortex-surface-3)]"
                    >Inspect turn</button>
                  {/if}
                </div>
              </details>
            {/each}
            {#if sessionContext.rawMessages.length === 0}
              <p class="m-0 text-[12px] text-[var(--cortex-text-2)]">No messages yet.</p>
            {/if}
          </div>
        </section>
      </div>
    {:else if tab === "steps" && turn}
      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {#key turn.id}
          <ChatTurnTimeline {turn} />
        {/key}
        {#if calls.length === 0 && !(turn.reasoningSteps?.length)}
          <p class="m-0 text-[12px] leading-relaxed text-[var(--cortex-text-2)]">This turn was answered directly: no thinking or tool calls were recorded.</p>
        {/if}
      </div>
    {:else if tab === "trace"}
      {#if trace.kind === "ready"}
        <div class="flex flex-shrink-0 items-center gap-2 px-4 py-2.5">
          <Button size="sm" icon="copy" onclick={copyJsonl}>Copy JSONL</Button>
          <Button size="sm" icon="download" onclick={downloadJsonl}>Download .jsonl</Button>
        </div>
      {/if}
      <div class="min-h-0 flex-1 overflow-y-auto {trace.kind === 'ready' ? 'space-y-2 px-4 pb-4' : 'space-y-3 p-4'}">
        {#if trace.kind === "ready"}
          {@render causeCard()}
          {#each trace.runs as run (run.runId)}
            {@render runBlock(run)}
          {/each}
        {:else if trace.kind === "loading"}
          <!-- No trace to draw (loading, missing or failed): the turn's receipt is still shown under the reason. -->
          <p class="m-0 text-[12px] text-[var(--cortex-text-2)]" role="status">Loading trace…</p>
        {:else if trace.kind === "error"}
          <p class="m-0 text-[12px] text-bad" role="alert">Could not load the trace ({trace.message}). Reopen this tab to retry.</p>
        {:else if trace.kind === "empty"}
          <p class="m-0 text-[12px] leading-relaxed text-[var(--cortex-text-2)]">{trace.reason}</p>
        {/if}
      </div>
    {:else if tab === "surface"}
      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4" data-testid="chat-surface-tab">
        <ChatToolSurface {sessionId} runId={turn?.runId} />
      </div>
    {/if}
    {#if tab === "ledger"}
      <ChatLedgerInspector embedded pathname="/chat" {onClose} onBackToOverview={botCtx ? backToHome : undefined} />
    {/if}
    {#if tab === "receipt" || receiptOpened}
      <!-- The turn's receipt: the same card the run view's Receipt tab shows. One site, not keyed by turn id:
           the section follows the run, so the card stays when the stored row replaces the live turn, and
           it stays mounted when the user changes tabs. -->
      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4" hidden={tab !== "receipt"} data-testid="chat-receipt-tab">
        <ChatTurnReceipt {turn} />
      </div>
    {/if}
    {/if}
  </div>
</aside>

<LlmCallDrawer timeline={mainRun?.timeline ?? []} openId={inspectingCall} onselect={(id) => (inspectingCall = id)} onclose={() => (inspectingCall = null)} contextWindow={sessionContext.contextLimit ?? undefined} />

<style>
  /* Compact tab spacing below 1360px so Context / Steps / Trace / Tool Surface / Receipt / Ledger
     all fit cleanly at 1280x720 without horizontal clipping. */
  @media (max-width: 1360px) {
    .inspector-tablist {
      gap: 2px;
      padding-inline: 8px;
    }
    .inspector-tab {
      padding-inline: 6px;
      font-size: 11.5px;
    }
  }

  .inspector-tab-scroll-btn {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    border: 0;
    padding: 0;
    cursor: pointer;
    color: var(--cortex-text-2);
    transition: color 120ms ease;
  }
  .inspector-tab-scroll-btn:hover {
    color: var(--cortex-text);
  }
  .inspector-tab-scroll-btn:focus-visible {
    outline: 2px solid var(--cortex-accent);
    outline-offset: -2px;
  }
  .inspector-tab-scroll-left {
    left: 0;
    background: linear-gradient(to right, var(--cortex-surface-1) 65%, transparent);
  }
  .inspector-tab-scroll-right {
    right: 0;
    background: linear-gradient(to left, var(--cortex-surface-1) 65%, transparent);
  }
</style>
