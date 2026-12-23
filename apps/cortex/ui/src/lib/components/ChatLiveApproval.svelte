<script lang="ts">
  // A streaming chat turn whose run waits LIVE on an approval (no durable runs): the
  // gated call and Approve / Deny. The run stays open; the decision goes to the shared
  // approval routes and the same turn continues (or tells the agent it was refused).
  // The card is `ApprovalCard` (@reactive-agents/svelte), the same one the durable pause shows;
  // this adapter owns the request and the "answered" clearing. Dismiss HIDES the card only
  // (`onHide`); the approval stays pending (run header, Runs "Waiting on you").
  import { ApprovalCard } from "@reactive-agents/svelte/components";
  import { approvalCardKey, type ApprovalDecision } from "@reactive-agents/ui-core";
  import { decideLiveApproval, hiddenApprovalCards, hideApprovalCard, type LiveApproval } from "$lib/chat-live-approval.js";
  import { clearApproval } from "$lib/stores/approval-watcher.js";
  import { redactSecrets } from "$lib/run-error.js";
  import { approvalLabelsForTool } from "$lib/mcp-approval-copy.js";

  interface Props {
    approval: LiveApproval;
  }
  const { approval }: Props = $props();

  let busy = $state<ApprovalDecision | undefined>(undefined);
  let error = $state<string | undefined>(undefined);
  let answered = $state(false);
  const hidden = $derived($hiddenApprovalCards.has(approvalCardKey(approval)));

  async function decide(verb: ApprovalDecision, reason?: string) {
    busy = verb;
    error = undefined;
    // By gate: parallel sub-agents share the run id, and this card answers only its own request.
    const out = await decideLiveApproval(approval.runId, verb, reason, fetch, approval.gateId);
    if (out.ok) {
      // Answered: clear it everywhere (toast, Runs strip, run header) and drop this card;
      // the running tool row shows what the call is doing from here.
      clearApproval(approval.runId, approval.gateId);
      answered = true;
      return;
    }
    busy = undefined;
    error = out.error;
  }
</script>

{#if !hidden && !answered}
  <ApprovalCard
    {approval}
    {busy}
    busyText={busy === "approve" ? `Running ${approval.toolName}…` : undefined}
    {error}
    mask={redactSecrets}
    labels={approvalLabelsForTool(approval.toolName)}
    onApprove={() => void decide("approve")}
    onDeny={(reason) => void decide("deny", reason)}
    onHide={() => hideApprovalCard(approval)}
  />
{/if}
