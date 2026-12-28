<script lang="ts">
  // A chat turn paused on a durable approval gate: renders the revamped
  // `CortexApprovalCard` (backed by `@reactive-agents/svelte`'s `ApprovalCard`)
  // with one clean 3-action footer row (`Approve once ▾`, `Deny`, `Stop turn`) —
  // zero duplicate Dismiss or stop controls.
  import { chatStore } from "$lib/stores/chat-store.js";
  import { pausedTurnFromApproval } from "$lib/stores/chat-hydrate.js";
  import {
    approvalCardKey,
    type ApprovalDecision,
    type TrustGrantApprovalPayloadWire,
  } from "@reactive-agents/ui-core";
  import {
    denyAndStopChatApproval,
    startChatApproval,
    type BatchItemDecisionsWire,
    type ChatPendingApprovalWire,
  } from "$lib/chat-approvals.js";
  import ChatTranscript from "$lib/components/ChatTranscript.svelte";
  import CortexApprovalCard from "$lib/components/CortexApprovalCard.svelte";
  import { hiddenApprovalCards } from "$lib/chat-live-approval.js";
  import { clearApproval } from "$lib/stores/approval-watcher.js";
  import { redactSecrets } from "$lib/run-error.js";

  interface Props {
    sessionId: string;
  }
  const { sessionId: sessionIdProp }: Props = $props();
  const sessionId = $derived(sessionIdProp);

  /** Gates decided on this page: their run goes on as the live turn, so the card is gone now (the store catches up when the turn ends). */
  let decided = $state<Record<string, true>>({});
  $effect(() => {
    if (!$chatStore.sending) decided = {};
  });
  const pending = $derived<readonly ChatPendingApprovalWire[]>(
    $chatStore.activeSessionId === sessionId
      ? $chatStore.activePendingApprovals.filter((p) => decided[approvalCardKey(p)] !== true)
      : [],
  );
  const activeSession = $derived($chatStore.sessions.find((s) => s.sessionId === sessionId));
  const workspaceRoot = $derived.by(() => {
    const raw = activeSession?.agentConfig?.workspace;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  });

  /** runId -> the verb in flight. */
  let busy = $state<Record<string, ApprovalDecision | "dismiss">>({});
  let errors = $state<Record<string, string>>({});

  async function decide(
    p: ChatPendingApprovalWire,
    verb: ApprovalDecision,
    reason?: string,
    opts?: {
      readonly grant?: TrustGrantApprovalPayloadWire;
      readonly grants?: readonly TrustGrantApprovalPayloadWire[];
      readonly batchItemDecisions?: BatchItemDecisionsWire;
    },
  ) {
    busy = { ...busy, [p.runId]: verb };
    const { [p.runId]: _cleared, ...rest } = errors;
    errors = rest;
    const out = await startChatApproval(sessionId, p.runId, verb, reason, undefined, opts);
    const { [p.runId]: _done, ...stillBusy } = busy;
    busy = stillBusy;
    if (!out.ok) {
      errors = { ...errors, [p.runId]: out.error };
      return;
    }
    clearApproval(p.runId);
    decided = { ...decided, [approvalCardKey(p)]: true };
    const attached = await chatStore.resumeActiveTurn(sessionId);
    if (!attached) {
      await chatStore.refreshActive();
    }
  }

  /** Stop turn: deny the gate and end the turn (no further model call). */
  async function stopTurn(p: ChatPendingApprovalWire) {
    busy = { ...busy, [p.runId]: "dismiss" };
    const { [p.runId]: _cleared, ...rest } = errors;
    errors = rest;
    const out = await denyAndStopChatApproval(sessionId, p.runId);
    const { [p.runId]: _done, ...stillBusy } = busy;
    busy = stillBusy;
    if (!out.ok) {
      errors = { ...errors, [p.runId]: out.error };
      return;
    }
    clearApproval(p.runId);
    await chatStore.refreshActive();
  }

  const busyText = (verb: ApprovalDecision | "dismiss" | undefined): string | undefined =>
    verb === "approve" ? "Starting the run…" : verb === "dismiss" ? "Stopping turn…" : undefined;
</script>

{#each pending as p (p.runId)}
  {@const pausedTurn = pausedTurnFromApproval(p)}
  <div class="pause" data-testid="chat-approval" data-run-id={p.runId}>
    <div class="ask-user"><div class="bubble">{p.userMessage}</div></div>
    {#if pausedTurn}
      <div class="paused-work" data-testid="paused-turn-context">
        <ChatTranscript turn={pausedTurn} answerCopy={false} />
      </div>
    {/if}
    {#if !$hiddenApprovalCards.has(approvalCardKey(p))}
      {#key approvalCardKey(p)}
        <CortexApprovalCard
          approval={p}
          busy={busy[p.runId]}
          busyText={busyText(busy[p.runId])}
          error={errors[p.runId]}
          mask={redactSecrets}
          scopeContext={{ sessionId, ...(workspaceRoot ? { workspaceRoot } : {}) }}
          onApprove={(opts) => void decide(p, "approve", undefined, opts)}
          onDeny={(reason) => void decide(p, "deny", reason)}
          onStopTurn={() => void stopTurn(p)}
        />
      {/key}
    {/if}
  </div>
{/each}

<style>
  .pause { display: grid; gap: 16px; }
  .paused-work { min-width: 0; }
  .ask-user { display: flex; justify-content: flex-end; }
  .bubble {
    max-width: 78%;
    padding: 10px 14px;
    border-radius: var(--cortex-r-panel) var(--cortex-r-panel) 4px var(--cortex-r-panel);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-md);
    line-height: var(--cortex-lh-read);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
