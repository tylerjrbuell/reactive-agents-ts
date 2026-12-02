import * as React from "react";
import {
  DEFAULT_QUESTION_LABELS,
  buildAnswers,
  isRequired,
  otherKey,
  type QuestionCardLabels,
  type QuestionDraft,
  type StructuredAnswerValue,
  type StructuredQuestion,
} from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";

/** Props of {@link QuestionForm}. */
export interface QuestionFormProps {
  readonly questions: readonly StructuredQuestion[];
  /** Called with the answer map once every question passes; the caller sends it. */
  readonly onSend: (answers: Readonly<Record<string, StructuredAnswerValue>>) => void;
  readonly disabled?: boolean;
  readonly labels?: Partial<QuestionCardLabels>;
}

/**
 * The form for a structured `request_user_input`: several typed questions answered at once (single
 * or multi choice, yes/no, number, text). Required questions are marked, and a problem shows under
 * the question it belongs to. Sending hands the id-keyed answer map to the caller. The rules (what
 * is required, ranges, picks) come from ui-core `buildAnswers`. Controls are native elements styled
 * with the `--ra-*` variables. Hook: `data-testid="structured-question-form"`.
 */
export function QuestionForm({ questions, onSend, disabled = false, labels: labelsProp }: QuestionFormProps): React.ReactElement {
  const labels = { ...DEFAULT_QUESTION_LABELS, ...labelsProp };
  const uid = React.useId();
  const [draft, setDraft] = React.useState<QuestionDraft>({});
  const [errors, setErrors] = React.useState<Readonly<Record<string, string>>>({});

  const fid = (q: StructuredQuestion): string => `${uid}-${q.id}`;
  const label = (q: StructuredQuestion): string => `${q.prompt}${isRequired(q) ? "" : ` ${labels.optionalSuffix}`}`;
  const set = (key: string, value: string | readonly string[]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((errs) => {
      if (errs[key] === undefined) return errs;
      const { [key]: _gone, ...rest } = errs;
      return rest;
    });
  };
  const picked = (q: StructuredQuestion): readonly string[] => {
    const v = draft[q.id];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  };
  const text = (key: string): string => {
    const v = draft[key];
    return typeof v === "string" ? v : "";
  };
  const toggle = (q: StructuredQuestion, value: string, on: boolean): void => {
    const rest = picked(q).filter((v) => v !== value);
    set(q.id, on ? [...rest, value] : rest);
  };
  /** The empty option: a prompt to choose when an answer is required, "no answer" when it is optional. */
  const emptyLabel = (q: StructuredQuestion): string => (isRequired(q) ? labels.choose : labels.noAnswer);
  const yesNo = [
    { value: "yes", label: labels.yes },
    { value: "no", label: labels.no },
  ];

  const submit = (): void => {
    const out = buildAnswers(questions, draft);
    if (!out.ok) {
      setErrors(out.errors);
      return;
    }
    setErrors({});
    onSend(out.answers);
  };

  return (
    <form
      className="ra-sq"
      data-testid="structured-question-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      noValidate
    >
      {questions.map((q) =>
        q.type === "multi-choice" ? (
          <fieldset key={q.id} className="ra-sq-group" aria-describedby={errors[q.id] ? `${fid(q)}-error` : undefined}>
            <legend>{label(q)}</legend>
            {(q.options ?? []).map((o) => (
              <label key={o.value} className="ra-sq-check">
                <input type="checkbox" checked={picked(q).includes(o.value)} onChange={(e) => toggle(q, o.value, e.currentTarget.checked)} />
                <span>
                  {o.label}
                  {o.description ? <span className="ra-sq-desc"> {o.description}</span> : null}
                </span>
              </label>
            ))}
            {q.allowOther ? (
              <input
                className="ra-field"
                type="text"
                placeholder={labels.somethingElse}
                aria-label={`${q.prompt}: ${labels.somethingElse}`}
                value={text(otherKey(q.id))}
                onChange={(e) => set(otherKey(q.id), e.currentTarget.value)}
              />
            ) : null}
            {errors[q.id] ? (
              <p id={`${fid(q)}-error`} className="ra-sq-err" role="alert">
                {errors[q.id]}
              </p>
            ) : null}
          </fieldset>
        ) : (
          <div key={q.id} className="ra-sq-group">
            <label className="ra-sq-lbl" htmlFor={fid(q)}>
              {label(q)}
            </label>
            {q.type === "single-choice" ? (
              <>
                <select className="ra-field" id={fid(q)} value={text(q.id)} aria-invalid={errors[q.id] !== undefined} onChange={(e) => set(q.id, e.currentTarget.value)}>
                  <option value="" disabled={isRequired(q)}>
                    {emptyLabel(q)}
                  </option>
                  {(q.options ?? []).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {q.allowOther ? (
                  <input
                    className="ra-field"
                    type="text"
                    placeholder={labels.orSomethingElse}
                    aria-label={`${q.prompt}: ${labels.somethingElse}`}
                    value={text(otherKey(q.id))}
                    onChange={(e) => set(otherKey(q.id), e.currentTarget.value)}
                  />
                ) : null}
              </>
            ) : q.type === "boolean" ? (
              <select className="ra-field" id={fid(q)} value={text(q.id)} aria-invalid={errors[q.id] !== undefined} onChange={(e) => set(q.id, e.currentTarget.value)}>
                <option value="" disabled={isRequired(q)}>
                  {emptyLabel(q)}
                </option>
                {yesNo.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : q.type === "number" ? (
              <input
                className="ra-field ra-mono"
                id={fid(q)}
                type="number"
                inputMode="decimal"
                value={text(q.id)}
                aria-invalid={errors[q.id] !== undefined}
                aria-describedby={errors[q.id] ? `${fid(q)}-error` : undefined}
                onChange={(e) => set(q.id, e.currentTarget.value)}
              />
            ) : (
              <input
                className="ra-field"
                id={fid(q)}
                type="text"
                maxLength={q.maxLength}
                value={text(q.id)}
                aria-invalid={errors[q.id] !== undefined}
                aria-describedby={errors[q.id] ? `${fid(q)}-error` : undefined}
                onChange={(e) => set(q.id, e.currentTarget.value)}
              />
            )}
            {errors[q.id] ? (
              <p id={`${fid(q)}-error`} className="ra-sq-err" role="alert">
                {errors[q.id]}
              </p>
            ) : null}
          </div>
        ),
      )}
      <div>
        <RaButton type="submit" variant="primary" disabled={disabled}>
          {labels.sendAnswers}
        </RaButton>
      </div>
    </form>
  );
}
