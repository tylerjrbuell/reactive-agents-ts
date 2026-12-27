<script lang="ts">
  /**
   * The next step for an interrupted chat turn (stopped or paused by you, loop guard, budget,
   * timeout, error). When the latest assistant turn is a run that failed or was stopped and
   * the session's durable store holds a resumable run, the stop is shown under the thread
   * with the actions that fit why it stopped (ui-core `resumeOfferOf`, drawn by the `ContinueStopped` block of `@reactive-agents/svelte`). Resume / Continue call the
   * framework's `resumeRun` through the server as a live turn (`resumeChatRun`): the thread fills
   * in while the run works. Retry runs the turn again. The offered run is also published so a
   * bare "continue" in the composer resumes it. A streamed turn carries no run stamp, so the
   * stored run is looked up after each turn ends. Rules: ui-core `resume-rules.ts`; Cortex routes: `lib/loop-stop-resume.ts`.
   */
  import { chatStore } from "$lib/stores/chat-store.js";
  import { continueOffer } from "$lib/stores/chat-continue-offer.js";
  import { resumeChatRun, resumeOffer } from "$lib/stores/chat-resume-offer.js";
  import { ContinueStopped } from "@reactive-agents/svelte/components";
  import { continueTarget, continueKindOf, type ContinueBody, type ResumableRunWire } from "@reactive-agents/ui-core";
  import { fetchChatResumable, loopStopHint } from "$lib/loop-stop-resume.js";
  import { iterationCountOfTurn } from "$lib/turn-iterations.js";

  interface Props {
    sessionId: string;
    /** Run the latest turn again (the card's Retry). */
    onRetry?: (() => void) | undefined;
    /** Compact context then retry (offered when context sits >= 70% of input budget). */
    onCompactRetry?: (() => void) | undefined;
  }
  const { sessionId, onRetry, onCompactRetry }: Props = $props();

  const turns = $derived($chatStore.activeSessionId === sessionId ? $chatStore.activeTurns : []);
  const sending = $derived($chatStore.sending);
  /** A signature of the thread's tail, so the lookup reruns when a turn ends, not on every token. */
  const tail = $derived(`${turns.length}:${turns.at(-1)?.id ?? ""}:${turns.at(-1)?.runFailed ? "f" : "-"}`);

  let resumable = $state<ResumableRunWire[]>([]);
  /** The stored-run lookup for the current tail has answered (the hint waits for it). */
  let lookedUp = $state(false);
  let busyRun = $state<string | undefined>(undefined);
  let error = $state<string | undefined>(undefined);

  $effect(() => {
    void tail;
    void sending;
    const id = sessionId;
    const last = turns.at(-1);
    // Only a settled failed assistant turn can be continued: skip the request otherwise.
    lookedUp = false;
    if (sending || last?.role !== "assistant" || last.runFailed === undefined) {
      resumable = [];
      return;
    }
    let live = true;
    void fetchChatResumable(id).then((runs) => {
      if (!live) return;
      resumable = runs;
      lookedUp = true;
    });
    return () => {
      live = false;
    };
  });

  const target = $derived(continueTarget(turns, sending, resumable));
  const hint = $derived(loopStopHint(turns, sending, target, lookedUp));
  // A reply the person Paused reads "Paused by you", whatever the stored stop kind says.
  const kind = $derived(target ? continueKindOf(target.kind, turns.at(-1)) : undefined);

  // A max-iterations stop reads "10 of 10 iterations": the live turn's reported count and cap ride on the stop.
  const stopView = $derived(target?.stop ? { ...target.stop, ...iterationCountOfTurn(turns.at(-1)) } : undefined);

  // Publish the offered stop so the latest reply shows one card per stop, not this one and its own error note.
  $effect(() => {
    continueOffer.set(kind);
    return () => continueOffer.set(undefined);
  });

  // Publish the run so a bare "continue" typed in the composer resumes it (chat-resume-offer.ts).
  $effect(() => {
    resumeOffer.set(target && kind ? { sessionId, runId: target.runId, kind } : undefined);
    return () => resumeOffer.set(undefined);
  });

  async function onContinue(runId: string, body: ContinueBody): Promise<void> {
    busyRun = runId;
    error = undefined;
    // The same path the composer uses: the run goes on as the session's live turn.
    const out = await resumeChatRun(sessionId, runId, body);
    busyRun = undefined;
    if (out.ok) resumable = [];
    else error = out.error;
  }
</script>

{#if target && kind}
  <div class="card rail rail-attention" data-testid="chat-continue" data-run-id={target.runId}>
    <ContinueStopped {kind} stop={stopView} busy={busyRun === target.runId} {error} onContinue={(b) => void onContinue(target.runId, b)} {onRetry} {onCompactRetry} />
  </div>
{:else if hint}
  <p class="hint" data-testid="chat-continue-hint">{hint}</p>
{/if}

<style>
  .card { padding-left: 20px; }
  .hint { margin: 0; max-width: var(--cortex-measure); font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
