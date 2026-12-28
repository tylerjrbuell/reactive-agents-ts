<script lang="ts">
  // A streaming chat turn whose run waits LIVE on an approval (no durable runs):
  // renders the revamped `CortexApprovalCard` with one clean 3-action footer row
  // (`Approve once ▾`, `Deny`, `Stop turn`) — zero duplicate Dismiss or stop controls.
  import {
    approvalCardKey,
    type ApprovalDecision,
    type TrustGrantApprovalPayloadWire,
  } from "@reactive-agents/ui-core";
  import {
    decideLiveApproval,
    hiddenApprovalCards,
    type LiveApproval,
  } from "$lib/chat-live-approval.js";
  import type { BatchItemDecisionsWire } from "$lib/chat-approvals.js";
  import CortexApprovalCard from "$lib/components/CortexApprovalCard.svelte";
  import { clearApproval } from "$lib/stores/approval-watcher.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { redactSecrets } from "$lib/run-error.js";

  interface Props {
    approval: LiveApproval;
    /** Optional callback to open/drill into the sub-agent that requested approval. */
    onInspectSubAgent?: ((subAgentName: string) => void) | undefined;
  }
  const { approval, onInspectSubAgent }: Props = $props();

  let busy = $state<ApprovalDecision | "dismiss" | undefined>(undefined);
  let error = $state<string | undefined>(undefined);
  let answered = $state(false);
  const hidden = $derived($hiddenApprovalCards.has(approvalCardKey(approval)));
  const activeSession = $derived(
    $chatStore.activeSessionId
      ? $chatStore.sessions.find((s) => s.sessionId === $chatStore.activeSessionId)
      : undefined,
  );
  const workspaceRoot = $derived.by(() => {
    const raw = activeSession?.agentConfig?.workspace;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  });

  async function decide(
    verb: ApprovalDecision,
    reason?: string,
    stop = false,
    opts?: {
      readonly grant?: TrustGrantApprovalPayloadWire;
      readonly grants?: readonly TrustGrantApprovalPayloadWire[];
      readonly batchItemDecisions?: BatchItemDecisionsWire;
    },
  ) {
    busy = stop ? "dismiss" : verb;
    error = undefined;
    const out = await decideLiveApproval(
      approval.runId,
      verb,
      reason,
      fetch,
      approval.gateId,
      stop,
      opts,
    );
    if (out.ok) {
      clearApproval(approval.runId, approval.gateId);
      answered = true;
      return;
    }
    busy = undefined;
    error = out.error;
  }
</script>

{#if !hidden && !answered}
  <CortexApprovalCard
    {approval}
    {busy}
    busyText={busy === "approve" ? `Running ${approval.toolName}…` : busy === "dismiss" ? "Stopping turn…" : undefined}
    {error}
    mask={redactSecrets}
    scopeContext={{
      ...(activeSession?.sessionId ? { sessionId: activeSession.sessionId } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
    }}
    onApprove={(opts) => void decide("approve", undefined, false, opts)}
    onDeny={(reason) => void decide("deny", reason, false)}
    onStopTurn={() => void decide("deny", "Stopped turn in Cortex chat.", true)}
    {onInspectSubAgent}
  />
{/if}
