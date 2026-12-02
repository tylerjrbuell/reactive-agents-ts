<script lang="ts" module>
  let formCount = 0;
</script>

<script lang="ts">
  /**
   * The form for a structured `request_user_input`: several typed questions answered at once
   * (single or multi choice, yes/no, number, text). Required questions are marked, and a problem
   * shows under the question it belongs to. Sending hands the id-keyed answer map to the caller.
   * The rules (what is required, ranges, picks) come from ui-core `buildAnswers`. Controls are
   * native elements styled with the `--ra-*` variables. Hooks: `data-testid="structured-question-form"`.
   */
  import {
    buildAnswers,
    isRequired,
    otherKey,
    type QuestionDraft,
    type StructuredAnswerValue,
    type StructuredQuestion,
  } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import { DEFAULT_QUESTION_LABELS, type QuestionCardLabels } from "@reactive-agents/ui-core";

  interface Props {
    questions: readonly StructuredQuestion[];
    /** Called with the answer map once every question passes; the caller sends it. */
    onSend: (answers: Readonly<Record<string, StructuredAnswerValue>>) => void;
    disabled?: boolean;
    labels?: Partial<QuestionCardLabels>;
  }
  const { questions, onSend, disabled = false, labels: labelsProp }: Props = $props();

  const labels = $derived({ ...DEFAULT_QUESTION_LABELS, ...labelsProp });
  const uid = `sq${++formCount}`;
  let draft = $state<QuestionDraft>({});
  let errors = $state<Readonly<Record<string, string>>>({});

  const fid = (q: StructuredQuestion): string => `${uid}-${q.id}`;
  const label = (q: StructuredQuestion): string => `${q.prompt}${isRequired(q) ? "" : ` ${labels.optionalSuffix}`}`;
  const set = (key: string, value: string | readonly string[]) => {
    draft = { ...draft, [key]: value };
    if (errors[key] !== undefined) {
      const { [key]: _gone, ...rest } = errors;
      errors = rest;
    }
  };
  const picked = (q: StructuredQuestion): readonly string[] => {
    const v = draft[q.id];
    return Array.isArray(v) ? (v as readonly string[]) : [];
  };
  const text = (key: string): string => {
    const v = draft[key];
    return typeof v === "string" ? v : "";
  };
  const toggle = (q: StructuredQuestion, value: string, on: boolean) => {
    const rest = picked(q).filter((v) => v !== value);
    set(q.id, on ? [...rest, value] : rest);
  };
  /** The empty option: a prompt to choose when an answer is required, "no answer" when it is optional. */
  const emptyLabel = (q: StructuredQuestion): string => (isRequired(q) ? labels.choose : labels.noAnswer);
  const yesNo = $derived([
    { value: "yes", label: labels.yes },
    { value: "no", label: labels.no },
  ]);

  function submit() {
    const out = buildAnswers(questions, draft);
    if (!out.ok) {
      errors = out.errors;
      return;
    }
    errors = {};
    onSend(out.answers);
  }
</script>

<form class="sq" data-testid="structured-question-form" onsubmit={(e) => { e.preventDefault(); submit(); }} novalidate>
  {#each questions as q (q.id)}
    {#if q.type === "multi-choice"}
      <fieldset class="group" aria-describedby={errors[q.id] ? `${fid(q)}-error` : undefined}>
        <legend>{label(q)}</legend>
        {#each q.options ?? [] as o (o.value)}
          <label class="check">
            <input type="checkbox" checked={picked(q).includes(o.value)} onchange={(e) => toggle(q, o.value, e.currentTarget.checked)} />
            <span>{o.label}{#if o.description}<span class="desc"> {o.description}</span>{/if}</span>
          </label>
        {/each}
        {#if q.allowOther}
          <input class="field" type="text" placeholder={labels.somethingElse} aria-label="{q.prompt}: {labels.somethingElse}" value={text(otherKey(q.id))} oninput={(e) => set(otherKey(q.id), e.currentTarget.value)} />
        {/if}
        {#if errors[q.id]}<p id="{fid(q)}-error" class="err" role="alert">{errors[q.id]}</p>{/if}
      </fieldset>
    {:else}
      <div class="group">
        <label class="lbl" for={fid(q)}>{label(q)}</label>
        {#if q.type === "single-choice"}
          <select class="field" id={fid(q)} value={text(q.id)} aria-invalid={errors[q.id] !== undefined} onchange={(e) => set(q.id, e.currentTarget.value)}>
            <option value="" disabled={isRequired(q)}>{emptyLabel(q)}</option>
            {#each q.options ?? [] as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
          </select>
          {#if q.allowOther}
            <input class="field" type="text" placeholder={labels.orSomethingElse} aria-label="{q.prompt}: {labels.somethingElse}" value={text(otherKey(q.id))} oninput={(e) => set(otherKey(q.id), e.currentTarget.value)} />
          {/if}
        {:else if q.type === "boolean"}
          <select class="field" id={fid(q)} value={text(q.id)} aria-invalid={errors[q.id] !== undefined} onchange={(e) => set(q.id, e.currentTarget.value)}>
            <option value="" disabled={isRequired(q)}>{emptyLabel(q)}</option>
            {#each yesNo as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
          </select>
        {:else if q.type === "number"}
          <input class="field mono" id={fid(q)} type="number" inputmode="decimal" value={text(q.id)} aria-invalid={errors[q.id] !== undefined} aria-describedby={errors[q.id] ? `${fid(q)}-error` : undefined} oninput={(e) => set(q.id, e.currentTarget.value)} />
        {:else}
          <input class="field" id={fid(q)} type="text" maxlength={q.maxLength} value={text(q.id)} aria-invalid={errors[q.id] !== undefined} aria-describedby={errors[q.id] ? `${fid(q)}-error` : undefined} oninput={(e) => set(q.id, e.currentTarget.value)} />
        {/if}
        {#if errors[q.id]}<p id="{fid(q)}-error" class="err" role="alert">{errors[q.id]}</p>{/if}
      </div>
    {/if}
  {/each}
  <div><RaButton type="submit" variant="primary" {disabled}>{labels.sendAnswers}</RaButton></div>
</form>

<style>
  .sq { display: grid; gap: 12px; max-width: var(--ra-measure); font-family: var(--ra-font); }
  .group { display: grid; gap: 6px; margin: 0; padding: 0; border: 0; min-width: 0; }
  legend, .lbl { padding: 0; font-size: var(--ra-text-xs); font-weight: 500; color: var(--ra-fg-muted); }
  legend { margin-bottom: 6px; }
  .check { display: flex; align-items: baseline; gap: 8px; font-size: var(--ra-text-sm); color: var(--ra-fg); }
  .desc { color: var(--ra-fg-subtle); font-size: var(--ra-text-xs); }
  .field {
    height: 28px;
    box-sizing: border-box;
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface);
    color: var(--ra-fg);
    font: inherit;
    padding: 0 8px;
  }
  .field:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .field[aria-invalid="true"] { border-color: var(--ra-bad); }
  .mono { font-family: var(--ra-font-mono); }
  .err { margin: 0; font-size: var(--ra-text-xs); color: var(--ra-bad); }
</style>
