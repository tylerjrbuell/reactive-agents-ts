<script lang="ts">
  /**
   * Steerable live drill-in session view for any row clicked in the unified
   * `● N running ⌄` → `Agents` popover or a `spawn-agent` turn status pill
   * (Item 344 Wave B).
   *
   * Replaces the read-only Inspector-only click behavior with a live session
   * surface featuring:
   * - Clean `← Back to parent` bar + live status badge + elapsed / tokens
   * - Streamed transcript & tool calls (`ChatTranscript`)
   * - Inline child-origin approval cards (`ChatLiveApproval`)
   * - Steer / follow-up composer + Stop control
   * - Secondary `Open inspector` / `Open trace` toggle keeping the Inspector drawer on demand.
   */
  import { portal } from "$lib/actions/portal.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import ChatTranscript from "$lib/components/ChatTranscript.svelte";
  import ChatLiveApproval from "$lib/components/ChatLiveApproval.svelte";
  import { dedupeSubAgentTurn, type ChatSubAgent } from "$lib/sub-agent-view.js";
  import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import type { LiveApproval } from "$lib/chat-live-approval.js";
  import type { SteerDrilledResult } from "$lib/floating-running-pill.js";
  import { formatRunDuration, runStatusLabel } from "$lib/bot-home-chat.js";
  import { createRunTranscriptStore, type RunTranscriptStore, type RunTranscriptView } from "$lib/stores/run-transcript-store.js";
  import { runTranscriptTurn } from "$lib/run-transcript.js";
  import { secondClock } from "$lib/stores/clock.js";
  import { previewLabelForAgentMessage } from "$lib/agent-message-envelope.js";
  import { isStaleInProgressSummary } from "$lib/stores/canonical-runs.js";
  import GuardedMarkdown from "$lib/components/GuardedMarkdown.svelte";

  export type DrilledAgentTarget =
    | { readonly kind: "subagent"; readonly agent: ChatSubAgent }
    | {
        readonly kind: "run";
        readonly run: BotAutonomousRunCard & {
          readonly tokensUsed?: number;
          readonly toolCalls?: number;
          readonly iterations?: number;
        };
      };

  interface Props {
    target: DrilledAgentTarget;
    parentLabel?: string;
    /** Optional fallback full error detail from the originating spawn pill when `agent.reason` is absent. */
    errorDetail?: string;
    pendingApprovals?: readonly LiveApproval[];
    onClose: () => void;
    onOpenInspector?: () => void;
    onSteer?: (message: string) => Promise<SteerDrilledResult | void> | SteerDrilledResult | void;
    onStop?: () => Promise<void> | void;
  }

  const {
    target,
    parentLabel = "Back to parent",
    errorDetail,
    pendingApprovals = [],
    onClose,
    onOpenInspector,
    onSteer,
    onStop,
  }: Props = $props();

  let draft = $state("");
  let steering = $state(false);
  let stopping = $state(false);
  let steerNote = $state<string | null>(null);
  let steerError = $state<string | null>(null);

  // Live transcript of an autonomous run: hydrated from the stored events, then streamed.
  const runId = $derived(target.kind === "run" ? target.run.runId : null);
  let runView = $state<RunTranscriptView | null>(null);
  let runStore = $state<RunTranscriptStore | null>(null);
  $effect(() => {
    const id = runId;
    if (id === null) return;
    const store = createRunTranscriptStore(id);
    runStore = store;
    const unsub = store.subscribe((v) => (runView = v));
    return () => {
      unsub();
      store.destroy();
      runStore = null;
      runView = null;
    };
  });
  const runEnded = $derived(runView !== null && runView.state.trace.ended !== undefined);
  const runStatus = $derived(
    target.kind !== "run" ? "" : target.run.status === "unknown" ? (runEnded ? "completed" : "running") : target.run.status,
  );
  const runTurn = $derived(
    runView !== null
      ? runTranscriptTurn(runView.state, { live: !runEnded && (runStatus === "running" || runStatus === "live" || runStatus === "awaiting-approval") })
      : null,
  );
  const now = $derived($secondClock);

  const title = $derived(
    target.kind === "subagent"
      ? target.agent.name
      : target.run.triggerLabel || target.run.runId.slice(0, 12),
  );

  const statusTone = $derived<"running" | "attention" | "done" | "failed" | "stopped" | "idle">(
    pendingApprovals.length > 0
      ? "attention"
      : target.kind === "run" && runView !== null && runView.load === "loading"
        ? "idle"
        : target.kind === "run" && runEnded && runTurn
          ? runTurn.cancelled
            ? "stopped"
            : runTurn.runFailed
              ? "failed"
              : "done"
      : target.kind === "subagent"
        ? target.agent.status === "running"
          ? "running"
          : target.agent.status === "failed"
            ? "failed"
            : "done"
        : runStatus === "running" || runStatus === "live"
          ? "running"
          : runStatus === "failed" || runStatus === "error"
            ? "failed"
            : runStatus === "stopped"
              ? "stopped"
              : runStatus === "awaiting-approval"
                ? "attention"
                : "done",
  );

  const statusLabel = $derived(
    pendingApprovals.length > 0
      ? "Paused — waiting on you"
      : target.kind === "subagent"
        ? target.agent.status === "running"
          ? "Running"
          : target.agent.status === "failed"
            ? "Failed"
            : "Completed"
        : runView !== null && runView.load === "loading"
          ? "Loading…"
          : runEnded && runTurn
            ? runTurn.cancelled
              ? "Stopped"
              : runTurn.runFailed
                ? "Failed"
                : "Completed"
            : runStatusLabel(runStatus),
  );

  const isLive = $derived(statusTone === "running" || statusTone === "attention");

  /** Plain mono chip next to the one status pill: the run's duration, never a second status. */
  const durationLabel = $derived.by(() => {
    if (target.kind !== "run") return null;
    const st = runView?.state;
    if (target.run.durationMs !== null && Number.isFinite(target.run.durationMs)) return formatRunDuration(target.run.durationMs);
    if (st?.startedAt !== undefined && st.endedAt !== undefined) return formatRunDuration(Math.max(0, st.endedAt - st.startedAt));
    const startedAt = st?.startedAt ?? target.run.startedAt;
    return isLive && startedAt > 0 ? formatRunDuration(Math.max(0, now - startedAt)) : null;
  });

  const composerDisabled = $derived(target.kind === "run" && !isLive);
  const taskLabel = $derived(
    target.kind === "run"
      ? (runView?.state.task ?? (target.run.summary && !isStaleInProgressSummary(target.run.summary) ? previewLabelForAgentMessage(target.run.summary) : ""))
      : "",
  );

  const resolvedErrorDetail = $derived.by(() => {
    const fromAgent = target.kind === "subagent" ? target.agent.reason?.trim() : undefined;
    const fromProp = errorDetail?.trim();
    return fromAgent || fromProp || null;
  });

  const tokensLabel = $derived.by(() => {
    const t = target.kind === "subagent" ? target.agent.tokens : target.run.tokensUsed;
    if (!t || t <= 0) return null;
    return t >= 1000 ? `${(t / 1000).toFixed(1)}k tok` : `${t} tok`;
  });

  async function handleSendSteer(e: Event): Promise<void> {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !onSteer || steering || composerDisabled) return;
    steering = true;
    steerNote = null;
    steerError = null;
    runStore?.addSteer(text);
    try {
      const res = await onSteer(text);
      if (res && typeof res === "object" && "ok" in res && res.ok === false) {
        steerError = res.error || "Could not send guidance to agent.";
        runStore?.dropFailedSteers();
        return;
      }
      draft = "";
      steerNote =
        res && typeof res === "object" && "message" in res && res.message
          ? res.message
          : "Guidance sent to agent.";
    } catch (err) {
      steerError = err instanceof Error ? err.message : "Could not send guidance to agent.";
      runStore?.dropFailedSteers();
    } finally {
      steering = false;
    }
  }

  async function handleStop(): Promise<void> {
    if (!onStop || stopping) return;
    stopping = true;
    try {
      await onStop();
    } finally {
      stopping = false;
    }
  }
</script>

<div use:portal={typeof document !== "undefined" ? document.body : undefined}>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="sheet-scrim" onclick={onClose} data-testid="subagent-session-scrim"></div>
  <div
    class="sheet"
    role="dialog"
    aria-label="Live session: {title}"
    data-testid="subagent-session-sheet"
    data-target-kind={target.kind}
  >
    <header class="sheet-head">
      <button type="button" class="back-btn" onclick={onClose} data-testid="drill-back-to-parent">
        <Icon name="back" size="sm" />
        <span>{parentLabel}</span>
      </button>
      <div class="head-actions">
        {#if onOpenInspector}
          <Button size="sm" variant="ghost" icon="trace" onclick={onOpenInspector} data-testid="drill-open-inspector">
            Open inspector
          </Button>
        {/if}
        {#if target.kind === "run"}
          <span data-testid="drill-open-trace">
            <Button
              size="sm"
              variant="ghost"
              icon="external"
              href="/run/{encodeURIComponent(target.run.runId)}"
            >
              Open trace
            </Button>
          </span>
        {/if}
        {#if isLive && onStop}
          <Button
            size="sm"
            variant="danger"
            icon="stop"
            disabled={stopping}
            onclick={() => void handleStop()}
            data-testid="drill-stop-btn"
          >
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        {/if}
      </div>
    </header>

    <div class="sheet-meta">
      <h2 class="sheet-title">{title}</h2>
      <div class="sheet-chips">
        <span data-testid="drill-status-pill"><Status tone={statusTone} label={statusLabel} /></span>
        {#if target.kind === "subagent" && (target.agent.attempts ?? 1) > 1}
          <span class="mono-chip" data-testid="subagent-attempts-chip">
            {target.agent.status === "running"
              ? `Attempt ${target.agent.attempts}`
              : `${target.agent.attempts} attempts`}
          </span>
        {/if}
        {#if durationLabel}
          <span class="mono-chip" data-testid="drill-duration">{durationLabel}</span>
        {/if}
        {#if tokensLabel}
          <span class="mono-chip">{tokensLabel}</span>
        {/if}
      </div>
    </div>

    <div class="sheet-body">
      {#if pendingApprovals.length > 0}
        <section class="sheet-approvals" data-testid="drill-inline-approvals">
          {#each pendingApprovals as appr (`${appr.runId}|${appr.gateId}`)}
            <ChatLiveApproval approval={appr} />
          {/each}
        </section>
      {/if}

      {#if resolvedErrorDetail && statusTone === "failed"}
        <section class="sheet-error" role="alert" data-testid="subagent-error-detail">
          <header class="sheet-error-head">
            <Icon name="alert" size="sm" />
            <span>Error details</span>
          </header>
          <pre class="sheet-error-body">{resolvedErrorDetail}</pre>
        </section>
      {/if}

      {#if target.kind === "subagent"}
        <div data-testid="drill-transcript"><ChatTranscript turn={dedupeSubAgentTurn(target.agent.turn)} /></div>
      {:else}
        {#if taskLabel}
          <section class="run-task" data-testid="run-task-prompt">
            <span class="run-task-label">Task</span>
            <div class="run-task-body"><GuardedMarkdown markdown={taskLabel} showCopy={false} /></div>
          </section>
        {/if}
        {#if runView !== null && (runView.load === "missing" || runView.load === "error")}
          <p class="run-note" role="status" data-testid="run-transcript-unavailable">
            {runView.load === "missing" ? "This run's events are no longer stored." : "Could not load this run's events."}
          </p>
        {/if}
        {#if runTurn && runView !== null && runView.load !== "loading"}
          <div data-testid="drill-transcript" data-run-id={target.run.runId}><ChatTranscript turn={dedupeSubAgentTurn(runTurn)} /></div>
        {:else if runView === null || runView.load === "loading"}
          <p class="run-note" data-testid="run-transcript-loading">Loading transcript…</p>
        {/if}
      {/if}
    </div>

    {#if onSteer}
      <form class="sheet-composer" onsubmit={(e) => void handleSendSteer(e)} data-testid="drill-steer-form">
        {#if steerError}
          <p class="steer-error" role="alert" data-testid="drill-steer-error">{steerError}</p>
        {:else if steerNote}
          <p class="steer-note" role="status" data-testid="drill-steer-note">{steerNote}</p>
        {/if}
        <div class="composer-row">
          <input
            type="text"
            class="steer-input"
            bind:value={draft}
            placeholder={composerDisabled ? "Run finished · follow up in the chat" : isLive ? `Steer ${title}…` : `Send a follow-up to ${title}…`}
            aria-label={isLive ? "Steer" : "Follow up"}
            disabled={composerDisabled}
            data-testid="drill-steer-input"
          />
          <Button type="submit" size="sm" variant="primary" icon="send" disabled={composerDisabled || steering || !draft.trim()} data-testid="drill-steer-send">
            {steering ? "Sending…" : isLive ? "Steer" : "Follow up"}
          </Button>
        </div>
      </form>
    {/if}
  </div>
</div>

<style>
  .sheet-scrim {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(0, 0, 0, 0.42);
    backdrop-filter: blur(1px);
  }
  .sheet {
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 61;
    width: min(620px, 94vw);
    display: flex;
    flex-direction: column;
    background: var(--cortex-canvas);
    border-left: 1px solid var(--cortex-line);
    box-shadow: -12px 0 36px rgba(0, 0, 0, 0.28);
  }
  .sheet-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .back-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: none;
    background: transparent;
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    padding: 4px 6px;
    border-radius: var(--cortex-r-ctl);
  }
  .back-btn:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .head-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .sheet-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .sheet-title {
    margin: 0;
    font-size: var(--cortex-t-md);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .sheet-chips {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .mono-chip {
    padding: 2px 7px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-2);
  }
  .sheet-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .sheet-approvals {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .sheet-error {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border: 1px solid color-mix(in srgb, var(--cortex-bad) 40%, var(--cortex-line));
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-bad-tint);
    min-width: 0;
  }
  .sheet-error-head {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-bad);
  }
  .sheet-error-body {
    margin: 0;
    max-height: 320px;
    overflow-y: auto;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    line-height: 1.5;
    color: var(--cortex-text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .run-task {
    display: grid;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text-2);
    max-height: 9em;
    overflow-y: auto;
  }
  .run-task-label {
    font-size: var(--cortex-t-2xs);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--cortex-text-3);
  }
  .run-note {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .sheet-composer {
    padding: 10px 14px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .steer-note {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-ok);
  }
  .steer-error {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-bad);
  }
  .composer-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .steer-input {
    flex: 1 1 auto;
    height: 34px;
    padding: 0 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    font-size: var(--cortex-t-sm);
  }
</style>
