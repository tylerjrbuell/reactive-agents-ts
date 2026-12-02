<script lang="ts">
  /**
   * The human-in-the-loop prompt for a `request_user_input` question: the agent's question and a
   * reply control shaped by its kind (yes/no, options, form fields, free text, or a structured
   * form), then Dismiss. The card owns no request: the host sends the answer (`onReply`) and
   * passes `busy` and `error` back. Rules: ui-core `questionCardMode`, `cardDismissKind`.
   *
   * Dismiss is one of two things and the host picks which by the callback it passes: `onHide` only
   * takes the card off the screen (the question stays pending elsewhere), `onDismiss` is a
   * decision the host sends (the card shows `busy="dismiss"` while it is on its way). With both,
   * `onDismiss` wins. With neither there is no Dismiss button.
   *
   * Customise with snippets: `header` (the status line), `prompt` (the question text), `reply`
   * (the whole reply control), `structured` (only the structured-question form), `actions` (the
   * Dismiss row), plus `labels`, `icons` and `class`. Hooks: `data-ra-question`, `data-mode`,
   * `data-action` on Dismiss, `data-testid`.
   */
  import type { Snippet } from "svelte";
  import {
    cardDismissKind,
    questionCardMode,
    type QuestionBusy,
    type QuestionRequest,
    type StructuredAnswerValue,
    type StructuredQuestion,
  } from "@reactive-agents/ui-core";
  import QuestionReply from "./QuestionReply.svelte";
  import RaButton from "./RaButton.svelte";
  import RaStatus from "./RaStatus.svelte";
  import { DEFAULT_QUESTION_LABELS, type QuestionCardLabels } from "@reactive-agents/ui-core";

  interface Props {
    /** The question; `questions` holds the typed questions of a structured ask. */
    question: QuestionRequest & { readonly questions?: unknown };
    /** The person's answer (a value, or an id-keyed map for a structured ask). */
    onReply: (value: unknown) => void;
    /** Reports a required form field left blank. */
    onInvalid?: ((message: string) => void) | undefined;
    /** Dismiss only hides the card; the question stays pending. */
    onHide?: (() => void) | undefined;
    /** Dismiss is a decision the host sends. Wins over `onHide`. */
    onDismiss?: (() => void) | undefined;
    /** What is in flight: the reply controls are replaced by its status line. */
    busy?: QuestionBusy | undefined;
    /** Why the last answer was refused, or a form field is missing. */
    error?: string | undefined;
    labels?: Partial<QuestionCardLabels>;
    class?: string;
    header?: Snippet<[{ readonly question: QuestionRequest; readonly heading: string }]>;
    prompt?: Snippet<[{ readonly question: QuestionRequest }]>;
    /** Replaces the whole reply control; call `send(value)` with the answer. */
    reply?: Snippet<[{ readonly question: QuestionRequest; readonly send: (value: unknown) => void }]>;
    /** Replaces only the structured-question form. */
    structured?: Snippet<[{ readonly questions: readonly StructuredQuestion[]; readonly send: (answers: Readonly<Record<string, StructuredAnswerValue>>) => void }]>;
    /** Replaces the row under the reply control (Dismiss and the note). */
    actions?: Snippet<[{ readonly dismiss: (() => void) | undefined }]>;
  }

  const { question, onReply, onInvalid, onHide, onDismiss, busy, error, labels: labelsProp, class: className = "", header, prompt, reply, structured, actions }: Props = $props();

  const labels = $derived({ ...DEFAULT_QUESTION_LABELS, ...labelsProp });
  const mode = $derived(questionCardMode(busy));
  const dismissKind = $derived(cardDismissKind({ onHide, onDismiss }));
  const dismiss = $derived(dismissKind === "dismiss" ? onDismiss : dismissKind === "hide" ? onHide : undefined);
</script>

<div class="card {className}" data-ra-question data-mode={mode} data-testid="question-card" data-run-id={question.runId} data-interaction-id={question.interactionId}>
  {#if header}
    {@render header({ question, heading: labels.heading })}
  {:else}
    <p class="h"><RaStatus tone="attention" label={labels.heading} /></p>
  {/if}
  {#if prompt}
    {@render prompt({ question })}
  {:else}
    <p class="prompt">{question.prompt}</p>
  {/if}
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  {#if mode === "busy"}
    <p class="busy" aria-live="polite"><RaStatus tone="running" label={busy === "reply" ? labels.busyReply : labels.busyDismiss} /></p>
  {:else}
    <!-- A follow-up question keeps the same run: keyed on the interaction so it starts from a clean box. -->
    {#key question.interactionId}
      {#if reply}
        {@render reply({ question, send: onReply })}
      {:else}
        <QuestionReply kind={question.kind} schema={question.schema} questions={question.questions} onSend={onReply} {onInvalid} {labels} {structured} />
      {/if}
    {/key}
    {#if actions}
      {@render actions({ dismiss })}
    {:else if dismiss || labels.note}
      <div class="acts">
        {#if dismiss}<RaButton variant="ghost" data-action={dismissKind} onclick={() => dismiss?.()}>{labels.dismiss}</RaButton>{/if}
        {#if labels.note}<span class="note">{labels.note}</span>{/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .card {
    position: relative;
    display: grid;
    gap: 8px;
    padding-left: 20px;
    max-width: var(--ra-measure);
    font-family: var(--ra-font);
    font-size: var(--ra-text-sm);
  }
  .card::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 2px;
    border-radius: 2px;
    background: var(--ra-card-rail, var(--ra-warn));
  }
  .h, .prompt, .busy, .err { margin: 0; }
  .prompt { font-size: var(--ra-text-md); line-height: var(--ra-lh-read); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ra-fg); }
  .err { color: var(--ra-bad); overflow-wrap: anywhere; }
  .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .note { font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
</style>
