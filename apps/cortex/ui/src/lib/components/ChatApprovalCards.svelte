<script lang="ts">
  // A chat turn paused on a durable approval gate: the user's message, the gated tool call,
  // and Approve / Deny / Dismiss. The card is `ApprovalCard` (@reactive-agents/svelte); this
  // adapter owns the Cortex wiring: the pending list from the chat store, the session routes,
  // the shared "answered" clearing, and attaching the thread to the run that goes on.
  // Approve and Deny record the decision and answer at once; the run goes on in the background and
  // the thread attaches to it (the gated call, its progress and result stream in like any tool
  // call), so this card goes away immediately. If the run reaches another gate the card comes back
  // for that gate. Deny tells the agent no and the turn goes on; Dismiss and "Deny and stop" end the
  // turn (server `ChatApprovals.dismiss` / `denyAndStop`): the gate leaves every pending list.
  import { chatStore } from "$lib/stores/chat-store.js";
  import { ApprovalCard } from "@reactive-agents/svelte/components";
  import { approvalCardKey, type ApprovalDecision } from "@reactive-agents/ui-core";
  import { decideChatApproval, denyAndStopChatApproval, startChatApproval, type ChatPendingApprovalWire } from "$lib/chat-approvals.js";
  import ApprovalStopButton from "$lib/components/ApprovalStopButton.svelte";
  import { hiddenApprovalCards } from "$lib/chat-live-approval.js";
  import { clearApproval } from "$lib/stores/approval-watcher.js";
  import { redactSecrets } from "$lib/run-error.js";
  import { approvalLabelsForTool } from "$lib/mcp-approval-copy.js";

  interface Props {
    sessionId: string;
  }
  const { sessionId: sessionIdProp }: Props = $props();
  const sessionId = $derived(sessionIdProp);

  /** Gates decided on this page: their run goes on as the live turn, so the card is gone now (the store catches up when the turn ends). */
  let decided = $state<Record<string, true>>({});
  // When the attached turn ends the server's list is the truth again (a run that failed before it landed is still paused).
  $effect(() => {
    if (!$chatStore.sending) decided = {};
  });
  const pending = $derived<readonly ChatPendingApprovalWire[]>(
    $chatStore.activeSessionId === sessionId ? $chatStore.activePendingApprovals.filter((p) => decided[approvalCardKey(p)] !== true) : [],
  );

  /** runId -> the verb in flight. */
  let busy = $state<Record<string, ApprovalDecision | "dismiss">>({});
  let errors = $state<Record<string, string>>({});

  async function decide(p: ChatPendingApprovalWire, verb: ApprovalDecision, reason?: string) {
    busy = { ...busy, [p.runId]: verb };
    const { [p.runId]: _cleared, ...rest } = errors;
    errors = rest;
    // The decision is recorded and the run goes on in the background: the answer is immediate.
    const out = await startChatApproval(sessionId, p.runId, verb, reason);
    const { [p.runId]: _done, ...stillBusy } = busy;
    busy = stillBusy;
    if (!out.ok) {
      errors = { ...errors, [p.runId]: out.error };
      return;
    }
    // Answered: clear it everywhere (toast, Runs strip, run header) now.
    clearApproval(p.runId);
    // Back to the normal live view: the card goes, the thread attaches to the running turn
    // (the gated call, its progress and result stream in like any tool call).
    decided = { ...decided, [approvalCardKey(p)]: true };
    const attached = await chatStore.resumeActiveTurn(sessionId);
    if (!attached) {
      // The run ended before the page could attach: its stored exchange (or its next gate) is on the server.
      await chatStore.refreshActive();
    }
  }

  /** Dismiss: drop the paused turn for good (the run ends stopped and the gate leaves every pending list). */
  async function dismiss(p: ChatPendingApprovalWire) {
    busy = { ...busy, [p.runId]: "dismiss" };
    const out = await decideChatApproval(sessionId, p.runId, "dismiss");
    const { [p.runId]: _done, ...stillBusy } = busy;
    busy = stillBusy;
    if (!out.ok) {
      errors = { ...errors, [p.runId]: out.error };
      return;
    }
    clearApproval(p.runId);
    await chatStore.refreshActive();
  }

  /** Deny and stop: the turn ends with the gate; resolves with the refusal, if any. */
  async function denyAndStop(p: ChatPendingApprovalWire): Promise<string | undefined> {
    const out = await denyAndStopChatApproval(sessionId, p.runId);
    if (!out.ok) return out.error;
    clearApproval(p.runId);
    await chatStore.refreshActive();
    return undefined;
  }

  /** The word shown while a decision is on its way to the server (a moment: the run then streams live). */
  const busyText = (verb: ApprovalDecision | "dismiss" | undefined): string | undefined => (verb === "approve" ? "Starting the run…" : undefined);
</script>

{#each pending as p (p.runId)}
  <div class="pause" data-testid="chat-approval" data-run-id={p.runId}>
    <div class="ask-user"><div class="bubble">{p.userMessage}</div></div>
    <!-- Waiting on you: the amber rail (spec: one status vocabulary). A re-pause keeps the run id
         but has a new gate id, so the keyed card starts clean. -->
    {#if !$hiddenApprovalCards.has(approvalCardKey(p))}
      {#key approvalCardKey(p)}
        <ApprovalCard
          approval={p}
          busy={busy[p.runId]}
          busyText={busyText(busy[p.runId])}
          error={errors[p.runId]}
          mask={redactSecrets}
          labels={approvalLabelsForTool(p.toolName, { detail: "The run is paused until you decide; approve to continue.", note: "Deny: the agent is told no and the turn goes on. Dismiss: ends the turn, nothing runs." })}
          onApprove={() => void decide(p, "approve")}
          onDeny={(reason) => void decide(p, "deny", reason)}
          onDismiss={() => void dismiss(p)}
        />
        <ApprovalStopButton onStop={() => denyAndStop(p)} disabled={busy[p.runId] !== undefined} />
      {/key}
    {/if}
  </div>
{/each}

<style>
  .pause { display: grid; gap: 16px; }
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
