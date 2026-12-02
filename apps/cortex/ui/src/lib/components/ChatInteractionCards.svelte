<script lang="ts">
  // A chat turn paused on `request_user_input` (a DURABLE pause held off-thread): the user's
  // message, the agent's question, and a reply box shaped by the question's kind (yes/no,
  // options, form fields, or free text). The card is `QuestionCard` (@reactive-agents/svelte);
  // this adapter owns the Cortex wiring: the pending list from the chat store and the session
  // routes. Sending resumes the run on the server; the question, the answer and the reply then
  // land in the thread as ordinary exchanges and this card goes away. Dismiss is a DECISION sent
  // to the server (`onDismiss`), unlike the approval card's hide. A question asked LIVE (no
  // durable runs) is ChatLiveInteraction, inside the streaming turn.
  import { chatStore } from "$lib/stores/chat-store.js";
  import { toast } from "$lib/stores/toast-store.js";
  import StructuredQuestionForm from "$lib/components/StructuredQuestionForm.svelte";
  import { QuestionCard } from "@reactive-agents/svelte/components";
  import type { QuestionBusy } from "@reactive-agents/ui-core";
  import { replyToChatInteraction, type ChatPendingInteractionWire } from "$lib/chat-interactions.js";

  interface Props {
    sessionId: string;
  }
  const { sessionId: sessionIdProp }: Props = $props();
  const sessionId = $derived(sessionIdProp);

  const pending = $derived<readonly ChatPendingInteractionWire[]>(
    $chatStore.activeSessionId === sessionId ? $chatStore.activePendingInteractions : [],
  );

  /** runId -> what is in flight ("reply" | "dismiss"). */
  let busy = $state<Record<string, QuestionBusy>>({});
  let errors = $state<Record<string, string>>({});

  async function send(p: ChatPendingInteractionWire, reply: { value: unknown } | "dismiss") {
    busy = { ...busy, [p.runId]: reply === "dismiss" ? "dismiss" : "reply" };
    const { [p.runId]: _cleared, ...rest } = errors;
    errors = rest;
    const out = await replyToChatInteraction(sessionId, p.runId, reply);
    const { [p.runId]: _done, ...stillBusy } = busy;
    busy = stillBusy;
    if (!out.ok) {
      errors = { ...errors, [p.runId]: out.error };
      return;
    }
    if (out.status === "awaiting-interaction") toast.info("The agent has another question");
    else if (out.status === "awaiting-approval") toast.info("The run paused again", "It needs your approval to continue.");
    await chatStore.refreshActive();
  }
</script>

{#each pending as p (p.runId)}
  <div class="pause" data-testid="chat-interaction" data-run-id={p.runId}>
    <div class="ask-user"><div class="bubble">{p.userMessage}</div></div>
    <QuestionCard
      question={p}
      busy={busy[p.runId]}
      error={errors[p.runId]}
      labels={{ note: "The run continues once you answer. New messages wait until then." }}
      onReply={(value) => void send(p, { value })}
      onInvalid={(message) => (errors = { ...errors, [p.runId]: message })}
      onDismiss={() => void send(p, "dismiss")}
    >
      {#snippet structured({ questions, send: answer })}
        <StructuredQuestionForm {questions} onSend={answer} />
      {/snippet}
    </QuestionCard>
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
