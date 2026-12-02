<script lang="ts">
  /**
   * The reply controls for a `request_user_input` question, shaped by its kind: yes/no, options,
   * form fields, or free text (with a free-text escape beside yes/no and options). A structured
   * ask (typed `questions`) replaces the kind's own control with {@link QuestionForm}. The host
   * sends the answer: `onSend` gets the value, `onInvalid` a required form field left blank.
   * Rules: ui-core `replyControl`, `choiceOptions`, `formFields`, `formValue`, `questionsOf`.
   *
   * Customise with the `structured` snippet (replaces the structured-question form; it receives
   * `questions` and `send`), plus `labels` and `class`. Hooks: `data-ra-question-reply`, `data-control`.
   */
  import type { Snippet } from "svelte";
  import {
    choiceOptions,
    formFields,
    formValue,
    freeTextAnswer,
    questionsOf,
    replyControl,
    type StructuredAnswerValue,
    type StructuredQuestion,
  } from "@reactive-agents/ui-core";
  import QuestionForm from "./QuestionForm.svelte";
  import RaButton from "./RaButton.svelte";
  import { DEFAULT_QUESTION_LABELS, type QuestionCardLabels } from "@reactive-agents/ui-core";

  interface Props {
    /** `form` | `choice` | `confirmation`; anything else is free text. */
    kind: string;
    schema: unknown;
    /** Typed questions of a structured ask; they replace the kind's own control and send an id-keyed map. */
    questions?: unknown;
    /** Called with the answer value; the caller sends it. */
    onSend: (value: unknown) => void;
    /** Reports a required form field left blank. */
    onInvalid?: ((message: string) => void) | undefined;
    labels?: Partial<QuestionCardLabels>;
    class?: string;
    /** Replaces the structured-question form. */
    structured?: Snippet<[{ readonly questions: readonly StructuredQuestion[]; readonly send: (answers: Readonly<Record<string, StructuredAnswerValue>>) => void }]>;
  }
  const { kind, schema, questions, onSend, onInvalid, labels: labelsProp, class: className = "", structured: structuredSnippet }: Props = $props();

  const labels = $derived({ ...DEFAULT_QUESTION_LABELS, ...labelsProp });
  const structured = $derived(questionsOf({ questions, schema }));
  const control = $derived(replyControl({ kind, schema }));
  let text = $state("");
  let draft = $state<Record<string, string | boolean>>({});

  function sendText() {
    const t = freeTextAnswer(text);
    if (t === undefined) return;
    text = "";
    onSend(t);
  }

  function sendForm() {
    const { value, missing } = formValue(formFields(schema), draft);
    if (missing.length > 0) return onInvalid?.(`${labels.fillIn} ${missing.join(", ")}`);
    draft = {};
    onSend(value);
  }
</script>

<div class="reply {className}" data-ra-question-reply data-control={structured.length > 0 ? "structured" : control}>
  {#if structured.length > 0}
    {#if structuredSnippet}
      {@render structuredSnippet({ questions: structured, send: (a) => onSend(a) })}
    {:else}
      <QuestionForm questions={structured} onSend={(a) => onSend(a)} {labels} />
    {/if}
  {:else if control === "confirmation"}
    <div class="acts">
      <RaButton variant="primary" data-action="yes" onclick={() => onSend(true)}>{labels.yes}</RaButton>
      <RaButton data-action="no" onclick={() => onSend(false)}>{labels.no}</RaButton>
    </div>
  {:else if control === "choice"}
    <div class="acts">
      {#each choiceOptions(schema) as option (option)}
        <RaButton data-action="option" data-option={option} onclick={() => onSend(option)}>{option}</RaButton>
      {/each}
    </div>
  {:else if control === "form"}
    <form class="form" onsubmit={(e) => { e.preventDefault(); sendForm(); }}>
      {#each formFields(schema) as field (field.name)}
        <label class="field-row">
          <span class="lbl">{field.label}{field.required ? " *" : ""}</span>
          {#if field.type === "boolean"}
            <input type="checkbox" checked={draft[field.name] === true} onchange={(e) => (draft = { ...draft, [field.name]: e.currentTarget.checked })} />
          {:else}
            <input
              type={field.type === "number" ? "number" : "text"}
              value={String(draft[field.name] ?? "")}
              oninput={(e) => (draft = { ...draft, [field.name]: e.currentTarget.value })}
              class="field input"
            />
          {/if}
        </label>
      {/each}
      <div><RaButton type="submit" variant="primary">{labels.send}</RaButton></div>
    </form>
  {/if}
  {#if structured.length === 0 && control !== "form"}
    <form class="acts" onsubmit={(e) => { e.preventDefault(); sendText(); }}>
      <input
        type="text"
        bind:value={text}
        placeholder={control === "text" ? labels.textPlaceholder : labels.otherPlaceholder}
        aria-label={labels.textLabel}
        class="field input"
      />
      <RaButton type="submit" variant="primary" disabled={text.trim() === ""}>{labels.send}</RaButton>
    </form>
  {/if}
</div>

<style>
  .reply { display: grid; gap: 8px; font-family: var(--ra-font); }
  .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .form { display: grid; gap: 6px; }
  .field-row { display: flex; align-items: center; gap: 8px; font-size: var(--ra-text-xs); color: var(--ra-fg-muted); }
  .lbl { width: 8rem; flex: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .field {
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface);
    color: var(--ra-fg);
    font: inherit;
    padding: 0 8px;
  }
  .field:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .input { flex: 1; min-width: 12rem; height: 28px; box-sizing: border-box; }
</style>
