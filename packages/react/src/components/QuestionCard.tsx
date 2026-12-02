import * as React from "react";
import {
  DEFAULT_QUESTION_LABELS,
  cardDismissKind,
  questionCardMode,
  type QuestionBusy,
  type QuestionCardLabels,
  type QuestionRequest,
  type StructuredAnswerValue,
  type StructuredQuestion,
} from "@reactive-agents/ui-core";
import { QuestionReply } from "./QuestionReply.js";
import { RaButton } from "./RaButton.js";
import { RaStatus } from "./RaStatus.js";

/** Props of {@link QuestionCard}. */
export interface QuestionCardProps {
  /** The question; `questions` holds the typed questions of a structured ask. */
  readonly question: QuestionRequest & { readonly questions?: unknown };
  /** The person's answer (a value, or an id-keyed map for a structured ask). */
  readonly onReply: (value: unknown) => void;
  /** Reports a required form field left blank. */
  readonly onInvalid?: ((message: string) => void) | undefined;
  /** Dismiss only hides the card; the question stays pending. */
  readonly onHide?: (() => void) | undefined;
  /** Dismiss is a decision the host sends. Wins over `onHide`. */
  readonly onDismiss?: (() => void) | undefined;
  /** What is in flight: the reply controls are replaced by its status line. */
  readonly busy?: QuestionBusy | undefined;
  /** Why the last answer was refused, or a form field is missing. */
  readonly error?: string | undefined;
  readonly labels?: Partial<QuestionCardLabels>;
  readonly className?: string;
  readonly header?: (ctx: { readonly question: QuestionRequest; readonly heading: string }) => React.ReactNode;
  readonly prompt?: (ctx: { readonly question: QuestionRequest }) => React.ReactNode;
  /** Replaces the whole reply control; call `send(value)` with the answer. */
  readonly reply?: (ctx: { readonly question: QuestionRequest; readonly send: (value: unknown) => void }) => React.ReactNode;
  /** Replaces only the structured-question form. */
  readonly structured?: (ctx: {
    readonly questions: readonly StructuredQuestion[];
    readonly send: (answers: Readonly<Record<string, StructuredAnswerValue>>) => void;
  }) => React.ReactNode;
  /** Replaces the row under the reply control (Dismiss and the note). */
  readonly actions?: (ctx: { readonly dismiss: (() => void) | undefined }) => React.ReactNode;
}

/**
 * The human-in-the-loop prompt for a `request_user_input` question: the agent's question and a
 * reply control shaped by its kind (yes/no, options, form fields, free text, or a structured
 * form), then Dismiss. The card owns no request: the host sends the answer (`onReply`) and passes
 * `busy` and `error` back. Rules: ui-core `questionCardMode`, `cardDismissKind`.
 *
 * Dismiss is one of two things and the host picks which by the callback it passes: `onHide` only
 * takes the card off the screen (the question stays pending elsewhere), `onDismiss` is a decision
 * the host sends (the card shows `busy="dismiss"` while it is on its way). With both, `onDismiss`
 * wins. With neither there is no Dismiss button.
 *
 * Replace parts with the `header`, `prompt`, `reply`, `structured` and `actions` render props.
 * Hooks: `data-ra-question`, `data-mode`, `data-action` on Dismiss, `data-testid`.
 */
export function QuestionCard({ question, onReply, onInvalid, onHide, onDismiss, busy, error, labels: labelsProp, className = "", header, prompt, reply, structured, actions }: QuestionCardProps): React.ReactElement {
  const labels = { ...DEFAULT_QUESTION_LABELS, ...labelsProp };
  const mode = questionCardMode(busy);
  const dismissKind = cardDismissKind({ onHide, onDismiss });
  const dismiss = dismissKind === "dismiss" ? onDismiss : dismissKind === "hide" ? onHide : undefined;
  return (
    <div className={`ra-card ra-question-card ${className}`.trim()} data-ra-question="" data-mode={mode} data-testid="question-card" data-run-id={question.runId} data-interaction-id={question.interactionId}>
      {header ? (
        header({ question, heading: labels.heading })
      ) : (
        <p className="ra-card-h">
          <RaStatus tone="attention" label={labels.heading} />
        </p>
      )}
      {prompt ? prompt({ question }) : <p className="ra-card-prompt">{question.prompt}</p>}
      {error ? (
        <p className="ra-card-err" role="alert">
          {error}
        </p>
      ) : null}
      {mode === "busy" ? (
        <p className="ra-card-busy" aria-live="polite">
          <RaStatus tone="running" label={busy === "reply" ? labels.busyReply : labels.busyDismiss} />
        </p>
      ) : (
        <>
          {/* A follow-up question keeps the same run: keyed on the interaction so it starts from a clean box. */}
          <React.Fragment key={question.interactionId}>
            {reply ? (
              reply({ question, send: onReply })
            ) : (
              <QuestionReply kind={question.kind} schema={question.schema} questions={question.questions} onSend={onReply} onInvalid={onInvalid} labels={labels} structured={structured} />
            )}
          </React.Fragment>
          {actions ? (
            actions({ dismiss })
          ) : dismiss || labels.note ? (
            <div className="ra-acts">
              {dismiss ? (
                <RaButton variant="ghost" data-action={dismissKind} onClick={() => dismiss()}>
                  {labels.dismiss}
                </RaButton>
              ) : null}
              {labels.note ? <span className="ra-card-note">{labels.note}</span> : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
