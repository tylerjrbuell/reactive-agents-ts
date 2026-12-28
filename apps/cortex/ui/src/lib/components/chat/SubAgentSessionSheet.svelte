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
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import ChatTranscript from "$lib/components/ChatTranscript.svelte";
  import ChatLiveApproval from "$lib/components/ChatLiveApproval.svelte";
  import type { ChatSubAgent } from "$lib/sub-agent-view.js";
  import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import type { LiveApproval } from "$lib/chat-live-approval.js";
  import type { SteerDrilledResult } from "$lib/floating-running-pill.js";
  import { formatRunDuration, runStatusLabel, runStatusTone } from "$lib/bot-home-chat.js";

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

  const title = $derived(
    target.kind === "subagent"
      ? target.agent.name
      : target.run.triggerLabel || target.run.runId.slice(0, 12),
  );

  const statusTone = $derived<"running" | "attention" | "done" | "failed" | "stopped">(
    pendingApprovals.length > 0
      ? "attention"
      : target.kind === "subagent"
        ? target.agent.status === "running"
          ? "running"
          : target.agent.status === "failed"
            ? "failed"
            : "done"
        : target.run.status === "running" || target.run.status === "live"
          ? "running"
          : target.run.status === "failed" || target.run.status === "error"
            ? "failed"
            : target.run.status === "stopped"
              ? "stopped"
              : target.run.status === "awaiting-approval"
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
        : runStatusLabel(target.run.status),
  );

  const isLive = $derived(statusTone === "running" || statusTone === "attention");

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
    if (!text || !onSteer || steering) return;
    steering = true;
    steerNote = null;
    steerError = null;
    try {
      const res = await onSteer(text);
      if (res && typeof res === "object" && "ok" in res && res.ok === false) {
        steerError = res.error || "Could not send guidance to agent.";
        return;
      }
      draft = "";
      steerNote =
        res && typeof res === "object" && "message" in res && res.message
          ? res.message
          : "Guidance sent to agent.";
    } catch (err) {
      steerError = err instanceof Error ? err.message : "Could not send guidance to agent.";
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
        <Status tone={statusTone} label={statusLabel} />
        {#if target.kind === "subagent" && (target.agent.attempts ?? 1) > 1}
          <span class="mono-chip" data-testid="subagent-attempts-chip">
            {target.agent.status === "running"
              ? `Attempt ${target.agent.attempts}`
              : `${target.agent.attempts} attempts`}
          </span>
        {/if}
        {#if target.kind === "run"}
          <Badge tone={runStatusTone(target.run.status)}>{formatRunDuration(target.run.durationMs)}</Badge>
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
        <ChatTranscript turn={target.agent.turn} />
      {:else}
        <div class="run-summary-card">
          <p class="run-summary">{target.run.summary || "Autonomous run output streams here."}</p>
          <dl class="run-stats">
            <div>
              <dt>Run ID</dt>
              <dd class="mono">{target.run.runId}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd class="mono">{formatRunDuration(target.run.durationMs)}</dd>
            </div>
            {#if target.run.toolCalls !== undefined}
              <div>
                <dt>Calls</dt>
                <dd class="mono">{target.run.toolCalls}</dd>
              </div>
            {/if}
            {#if tokensLabel}
              <div>
                <dt>Tokens</dt>
                <dd class="mono">{tokensLabel}</dd>
              </div>
            {/if}
          </dl>
        </div>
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
            placeholder={isLive ? `Steer ${title}…` : `Send a follow-up to ${title}…`}
            aria-label="Steer or send follow-up"
            data-testid="drill-steer-input"
          />
          <Button type="submit" size="sm" variant="primary" icon="send" disabled={steering || !draft.trim()}>
            {steering ? "Sending…" : isLive ? "Steer" : "Send"}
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
  .run-summary-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
  }
  .run-summary {
    margin: 0;
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text);
    line-height: 1.5;
  }
  .run-stats {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 10px;
  }
  .run-stats dt {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .run-stats dd {
    margin: 2px 0 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
  }
  .mono {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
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
