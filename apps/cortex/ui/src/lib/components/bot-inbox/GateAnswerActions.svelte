<script lang="ts">
  /**
   * Inline action bar for answering a pending C1 `DecisionGate`.
   * Reused inside both `ChatLedgerInspector` (compact Right Inspector) and
   * `DecisionGatesPanel` (`/inbox` center triage queue).
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import type { BotInboxDecisionGate } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  interface Props {
    gate: BotInboxDecisionGate;
    workItemVersion?: number;
    compact?: boolean;
  }

  let { gate, workItemVersion, compact = false }: Props = $props();

  let draftAnswer = $state("");

  const inbox = $derived($botInboxStore);
  const busy = $derived(Boolean(inbox.gateBusyById[gate.gateId]));
  const gateError = $derived(inbox.gateErrorById[gate.gateId]);
  const isApproval = $derived(gate.kind === "approval");
  const canSubmitAnswer = $derived(!busy && draftAnswer.trim() !== "");

  async function submitDecision(decision: "approved" | "denied"): Promise<void> {
    if (busy) return;
    await botInboxStore.answerGate(gate.gateId, {
      decision,
      ...(workItemVersion !== undefined ? { expectedVersion: workItemVersion } : {}),
    });
  }

  async function submitAnswer(value: string): Promise<void> {
    const trimmed = value.trim();
    if (busy || !trimmed) return;
    const res = await botInboxStore.answerGate(gate.gateId, {
      answer: trimmed,
      ...(workItemVersion !== undefined ? { expectedVersion: workItemVersion } : {}),
    });
    if (res.ok) {
      draftAnswer = "";
    }
  }

  async function handleRefresh(): Promise<void> {
    botInboxStore.clearGateError(gate.gateId);
    await botInboxStore.refresh();
  }
</script>

{#if gate.status === "pending"}
  <div
    class="gate-actions"
    class:compact
    data-testid="gate-actions-{gate.gateId}"
  >
    {#if isApproval}
      <div class="btn-row">
        <button
          type="button"
          class="act-btn act-approve"
          disabled={busy}
          onclick={() => void submitDecision("approved")}
          use:tooltip={"Approve this pending gate"}
        >
          {busy ? "Working…" : "Approve"}
        </button>
        <button
          type="button"
          class="act-btn act-deny"
          disabled={busy}
          onclick={() => void submitDecision("denied")}
          use:tooltip={"Deny this pending gate"}
        >
          Deny
        </button>
      </div>
    {:else}
      {#if gate.options && gate.options.length > 0}
        <div class="opt-row" aria-label="Quick answer options">
          {#each gate.options as opt (opt)}
            <button
              type="button"
              class="opt-btn"
              disabled={busy}
              onclick={() => void submitAnswer(opt)}
              use:tooltip={`Answer with "${opt}"`}
            >
              {opt}
            </button>
          {/each}
        </div>
      {/if}
      <form
        class="answer-form"
        onsubmit={(e) => {
          e.preventDefault();
          void submitAnswer(draftAnswer);
        }}
      >
        <input
          type="text"
          class="answer-input"
          bind:value={draftAnswer}
          placeholder="Type answer…"
          aria-label="Answer for decision gate {gate.gateId}"
          disabled={busy}
        />
        <button
          type="submit"
          class="act-btn act-primary"
          disabled={!canSubmitAnswer}
          use:tooltip={"Submit answer to this gate"}
        >
          {busy ? "Working…" : "Answer"}
        </button>
      </form>
    {/if}

    {#if gateError}
      <div
        class="gate-err"
        class:is-conflict={gateError.conflict}
        role="alert"
        data-testid="gate-error-{gate.gateId}"
      >
        <div class="err-copy">
          <Icon name="alert" size="sm" />
          <span>{gateError.message}</span>
        </div>
        <button
          type="button"
          class="refresh-btn"
          onclick={() => void handleRefresh()}
          use:tooltip={"Reload the latest gate state from the ledger"}
        >
          Refresh
        </button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .gate-actions {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 2px;
  }
  .btn-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .opt-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }
  .answer-form {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .answer-input {
    flex: 1 1 auto;
    min-width: 0;
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-0, var(--cortex-canvas));
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    box-sizing: border-box;
  }
  .answer-input:focus {
    outline: none;
    border-color: var(--cortex-accent);
  }
  .answer-input:disabled {
    opacity: 0.6;
  }
  .act-btn,
  .opt-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    transition: background var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .compact .act-btn,
  .compact .opt-btn,
  .compact .answer-input {
    height: 26px;
    font-size: var(--cortex-t-2xs);
  }
  .compact .act-btn,
  .compact .opt-btn {
    padding: 0 8px;
  }
  .act-btn:disabled,
  .opt-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .act-approve {
    border-color: var(--cortex-ok, var(--cortex-accent));
    background: var(--cortex-ok-tint, var(--cortex-surface-2));
    color: var(--cortex-ok, var(--cortex-text));
  }
  .act-approve:hover:not(:disabled) {
    background: var(--cortex-surface-3, var(--cortex-surface-2));
  }
  .act-deny:hover:not(:disabled) {
    border-color: var(--cortex-bad);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
  }
  .act-primary {
    border-color: var(--cortex-accent);
    color: var(--cortex-accent);
    background: transparent;
  }
  .act-primary:hover:not(:disabled) {
    background: var(--cortex-surface-2);
  }
  .opt-btn {
    height: 24px;
    padding: 0 8px;
    border-radius: var(--cortex-r-chip);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
  }
  .opt-btn:hover:not(:disabled) {
    border-color: var(--cortex-accent);
    color: var(--cortex-text);
  }
  .gate-err {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border: 1px solid var(--cortex-bad);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-2xs);
    line-height: 1.35;
    flex-wrap: wrap;
  }
  .gate-err.is-conflict {
    border-color: var(--cortex-warn);
    background: var(--cortex-warn-tint);
    color: var(--cortex-text);
  }
  .err-copy {
    display: inline-flex;
    align-items: flex-start;
    gap: 5px;
    min-width: 0;
    flex: 1 1 140px;
  }
  .refresh-btn {
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    padding: 3px 8px;
    cursor: pointer;
    white-space: nowrap;
  }
  .refresh-btn:hover {
    border-color: var(--cortex-accent);
    color: var(--cortex-accent);
  }
  @media (prefers-reduced-motion: reduce) {
    .act-btn,
    .opt-btn {
      transition: none;
    }
  }
</style>
