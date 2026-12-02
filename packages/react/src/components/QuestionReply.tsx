import * as React from "react";
import {
  DEFAULT_QUESTION_LABELS,
  choiceOptions,
  formFields,
  formValue,
  freeTextAnswer,
  questionsOf,
  replyControl,
  type QuestionCardLabels,
  type StructuredAnswerValue,
  type StructuredQuestion,
} from "@reactive-agents/ui-core";
import { QuestionForm } from "./QuestionForm.js";
import { RaButton } from "./RaButton.js";

/** Props of {@link QuestionReply}. */
export interface QuestionReplyProps {
  /** `form` | `choice` | `confirmation`; anything else is free text. */
  readonly kind: string;
  readonly schema: unknown;
  /** Typed questions of a structured ask; they replace the kind's own control and send an id-keyed map. */
  readonly questions?: unknown;
  /** Called with the answer value; the caller sends it. */
  readonly onSend: (value: unknown) => void;
  /** Reports a required form field left blank. */
  readonly onInvalid?: ((message: string) => void) | undefined;
  readonly labels?: Partial<QuestionCardLabels>;
  readonly className?: string;
  /** Replaces the structured-question form. */
  readonly structured?: (ctx: {
    readonly questions: readonly StructuredQuestion[];
    readonly send: (answers: Readonly<Record<string, StructuredAnswerValue>>) => void;
  }) => React.ReactNode;
}

/**
 * The reply controls for a `request_user_input` question, shaped by its kind: yes/no, options, form
 * fields, or free text (with a free-text escape beside yes/no and options). A structured ask
 * (typed `questions`) replaces the kind's own control with {@link QuestionForm}. The host sends the
 * answer: `onSend` gets the value, `onInvalid` a required form field left blank. Rules: ui-core
 * `replyControl`, `choiceOptions`, `formFields`, `formValue`, `questionsOf`. Hooks:
 * `data-ra-question-reply`, `data-control`.
 */
export function QuestionReply({ kind, schema, questions, onSend, onInvalid, labels: labelsProp, className = "", structured: structuredRender }: QuestionReplyProps): React.ReactElement {
  const labels = { ...DEFAULT_QUESTION_LABELS, ...labelsProp };
  const structured = questionsOf({ questions, schema });
  const control = replyControl({ kind, schema });
  const [text, setText] = React.useState("");
  const [draft, setDraft] = React.useState<Record<string, string | boolean>>({});

  const sendText = (): void => {
    const t = freeTextAnswer(text);
    if (t === undefined) return;
    setText("");
    onSend(t);
  };

  const sendForm = (): void => {
    const { value, missing } = formValue(formFields(schema), draft);
    if (missing.length > 0) {
      onInvalid?.(`${labels.fillIn} ${missing.join(", ")}`);
      return;
    }
    setDraft({});
    onSend(value);
  };

  return (
    <div className={`ra-reply ${className}`.trim()} data-ra-question-reply="" data-control={structured.length > 0 ? "structured" : control}>
      {structured.length > 0 ? (
        structuredRender ? (
          structuredRender({ questions: structured, send: (a) => onSend(a) })
        ) : (
          <QuestionForm questions={structured} onSend={(a) => onSend(a)} labels={labels} />
        )
      ) : control === "confirmation" ? (
        <div className="ra-acts">
          <RaButton variant="primary" data-action="yes" onClick={() => onSend(true)}>
            {labels.yes}
          </RaButton>
          <RaButton data-action="no" onClick={() => onSend(false)}>
            {labels.no}
          </RaButton>
        </div>
      ) : control === "choice" ? (
        <div className="ra-acts">
          {choiceOptions(schema).map((option) => (
            <RaButton key={option} data-action="option" data-option={option} onClick={() => onSend(option)}>
              {option}
            </RaButton>
          ))}
        </div>
      ) : control === "form" ? (
        <form
          className="ra-reply-form"
          onSubmit={(e) => {
            e.preventDefault();
            sendForm();
          }}
        >
          {formFields(schema).map((field) => (
            <label key={field.name} className="ra-reply-field-row">
              <span className="ra-reply-lbl">
                {field.label}
                {field.required ? " *" : ""}
              </span>
              {field.type === "boolean" ? (
                <input type="checkbox" checked={draft[field.name] === true} onChange={(e) => setDraft({ ...draft, [field.name]: e.currentTarget.checked })} />
              ) : (
                <input
                  type={field.type === "number" ? "number" : "text"}
                  value={String(draft[field.name] ?? "")}
                  onChange={(e) => setDraft({ ...draft, [field.name]: e.currentTarget.value })}
                  className="ra-field ra-reply-input"
                />
              )}
            </label>
          ))}
          <div>
            <RaButton type="submit" variant="primary">
              {labels.send}
            </RaButton>
          </div>
        </form>
      ) : null}
      {structured.length === 0 && control !== "form" ? (
        <form
          className="ra-acts"
          onSubmit={(e) => {
            e.preventDefault();
            sendText();
          }}
        >
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={control === "text" ? labels.textPlaceholder : labels.otherPlaceholder}
            aria-label={labels.textLabel}
            className="ra-field ra-reply-input"
          />
          <RaButton type="submit" variant="primary" disabled={text.trim() === ""}>
            {labels.send}
          </RaButton>
        </form>
      ) : null}
    </div>
  );
}
