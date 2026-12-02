<script lang="ts">
  // A streaming chat turn whose agent asked a question LIVE (no durable runs): the question
  // and its reply controls inline in the turn. The card is `QuestionCard` (@reactive-agents/svelte);
  // this adapter owns the request. The run stays open; the answer goes to the shared interaction
  // route and the same turn carries on with it. Same look as the approval card (the amber rail).
  // Dismiss HIDES this card only (`onHide`): the question stays pending (run header, Runs
  // "Waiting on you").
  import StructuredQuestionForm from "$lib/components/StructuredQuestionForm.svelte";
  import { QuestionCard } from "@reactive-agents/svelte/components";
  import { answerLiveInteraction, type LiveInteraction } from "$lib/chat-live-interaction.js";
  import { pendingInteractions } from "$lib/stores/interaction-watcher.js";

  interface Props {
    question: LiveInteraction;
  }
  const { question }: Props = $props();

  let busy = $state(false);
  let error = $state<string | undefined>(undefined);
  let answered = $state(false);
  let dismissed = $state(false);

  async function send(value: unknown) {
    busy = true;
    error = undefined;
    const out = await answerLiveInteraction(question, value);
    if (out.ok) {
      // Answered: clear it everywhere (Runs strip, run header) and drop this card.
      pendingInteractions.update((list) => list.filter((p) => !(p.runId === question.runId && p.interactionId === question.interactionId)));
      answered = true;
      return;
    }
    busy = false;
    error = out.error;
  }
</script>

{#if !answered && !dismissed}
  <QuestionCard
    {question}
    busy={busy ? "reply" : undefined}
    {error}
    onReply={(value) => void send(value)}
    onInvalid={(m) => (error = m)}
    onHide={() => (dismissed = true)}
  >
    {#snippet structured({ questions, send: answer })}
      <StructuredQuestionForm {questions} onSend={answer} />
    {/snippet}
  </QuestionCard>
{/if}
