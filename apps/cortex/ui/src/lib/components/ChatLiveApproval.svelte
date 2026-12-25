<script lang="ts">
  // A streaming chat turn whose run waits LIVE on an approval (no durable runs): the
  // gated call and Approve / Deny. The run stays open; the decision goes to the shared
  // approval routes and the same turn continues (or tells the agent it was refused).
  // The card is `ApprovalCard` (@reactive-agents/svelte), the same one the durable pause shows;
  // this adapter owns the request and the "answered" clearing. Dismiss and "Deny and stop" deny the wait
  // and stop the run, so nothing stays pending (run header, Runs "Waiting on you").
  import { ApprovalCard } from "@reactive-agents/svelte/components";
  import { approvalCardKey, type ApprovalDecision } from "@reactive-agents/ui-core";
  import { decideLiveApproval, hiddenApprovalCards, type LiveApproval } from "$lib/chat-live-approval.js";
  import ApprovalStopButton from "$lib/components/ApprovalStopButton.svelte";
  import { clearApproval } from "$lib/stores/approval-watcher.js";
  import { redactSecrets } from "$lib/run-error.js";
  import { approvalLabelsForTool } from "$lib/mcp-approval-copy.js";

  interface Props {
    approval: LiveApproval;
  }
  const { approval }: Props = $props();

  let busy = $state<ApprovalDecision | "dismiss" | undefined>(undefined);
  let error = $state<string | undefined>(undefined);
  let answered = $state(false);
  const hidden = $derived($hiddenApprovalCards.has(approvalCardKey(approval)));

  /** `stop` (Dismiss, or Deny and stop) ends the run with the wait; plain Deny tells the agent no and the turn goes on. */
  async function decide(verb: ApprovalDecision, reason?: string, stop = false) {
    busy = stop ? "dismiss" : verb;
    error = undefined;
    // By gate: parallel sub-agents share the run id, and this card answers only its own request.
    const out = await decideLiveApproval(approval.runId, verb, reason, fetch, approval.gateId, stop);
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
    labels={approvalLabelsForTool(approval.toolName, { note: "Deny: the agent is told no and the turn goes on. Dismiss: ends the turn." })}
    onApprove={() => void decide("approve")}
    onDeny={(reason) => void decide("deny", reason)}
    onDismiss={() => void decide("deny", "Dismissed in Cortex chat.", true)}
  />
  <ApprovalStopButton
    disabled={busy !== undefined}
    onStop={async () => {
      await decide("deny", "Denied and stopped in Cortex chat.", true);
      return error;
    }}
  />
{/if}
