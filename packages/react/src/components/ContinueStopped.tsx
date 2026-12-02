import * as React from "react";
import {
  continueBody,
  DEFAULT_EXTRA_ITERATIONS,
  MAX_EXTRA_ITERATIONS,
  resumeOfferOf,
  stopFacts,
  stopHeadline,
  stopKindChip,
  type ChipView,
  type ContinueBody,
  type IconRegistry,
  type ResumeAction,
  type ResumeOffer,
  type RunStopKind,
  type StopWire,
} from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";
import { RaStatus } from "./RaStatus.js";

/** Props of {@link ContinueStopped}. */
export interface ContinueStoppedProps {
  /** Why the run is not finished (the stop's `kind`; `crash` when the framework wrote no stop). */
  readonly kind: RunStopKind;
  /** What it had done and what was open; absent for a crash. */
  readonly stop?: StopWire | undefined;
  /** A Resume / Continue is running: the buttons are replaced by its status and taps are ignored. */
  readonly busy?: boolean;
  /** Why the last Resume / Continue was refused, in the host's plain wording. */
  readonly error?: string | undefined;
  /** Resume or Continue the same run. */
  readonly onContinue: (body: ContinueBody) => void;
  /** Run the turn again. Absent when the host cannot. */
  readonly onRetry?: (() => void) | undefined;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
  /** Replaces the chip and headline. */
  readonly header?: (ctx: { readonly chip: ChipView; readonly headline: string }) => React.ReactNode;
  /** Replaces the button row; call `act(action)` for a button of the offer. */
  readonly actions?: (ctx: { readonly offer: ResumeOffer; readonly act: (a: ResumeAction) => void; readonly busy: boolean }) => React.ReactNode;
  /** Replaces the icon of a button: receives the icon id. */
  readonly icon?: (id: string) => React.ReactNode;
}

/**
 * Why a run did not finish and how to continue it: a chip from the stop's kind (paused or stopped
 * by you, loop guard, budget, timeout, error, interrupted), the reason in plain words, the tools
 * already done (they do not run again) and the rows left, then the actions that fit why it stopped
 * (Resume for a pause; Continue and Retry for a stop; Retry with Adjust, a note and extra
 * iterations, for a failure). The wording and the offer come from ui-core (`stopHeadline`,
 * `stopFacts`, `resumeOfferOf`, `continueBody`); the host owns the request.
 *
 * Callbacks: `onContinue(body)` resumes the same run (the body carries a note and extra iterations
 * only from Adjust); `onRetry` runs the turn again. Without `onRetry` the card offers the
 * same-run action only. Hooks: `data-ra-continue-stopped`, `data-action` on every button,
 * `data-testid`.
 */
export function ContinueStopped({ kind, stop, busy = false, error, onContinue, onRetry, icons, className = "", header, actions, icon }: ContinueStoppedProps): React.ReactElement {
  const [note, setNote] = React.useState("");
  const [extra, setExtra] = React.useState(String(DEFAULT_EXTRA_ITERATIONS));
  const [inputError, setInputError] = React.useState<string | undefined>(undefined);
  const [adjusting, setAdjusting] = React.useState(false);
  const facts = stopFacts(stop);
  const chip = stopKindChip(kind);
  const headline = stopHeadline(kind, stop);
  const offer = resumeOfferOf(kind, { canRetry: onRetry !== undefined });

  /** A button of the offer: Retry runs the turn again; Resume and Continue pick the same run up as is. */
  const act = (a: ResumeAction): void => {
    if (busy) return;
    if (a.id === "retry") onRetry?.();
    else onContinue({});
  };

  const submit = (): void => {
    if (busy) return;
    const built = continueBody(note, extra);
    if (!built.ok) {
      setInputError(built.error);
      return;
    }
    setInputError(undefined);
    onContinue(built.body);
  };

  const buttonIcon = (id: string): React.ReactNode => (icon ? icon(id) : <RaIcon name={id} icons={icons} />);
  const shownError = inputError ?? error;

  return (
    <div className={`ra-stop ${className}`.trim()} data-ra-continue-stopped="" data-testid="continue-stopped">
      {header ? (
        header({ chip, headline })
      ) : (
        <>
          <p className="ra-stop-h">
            <RaStatus tone={chip.tone} label={chip.label} />
          </p>
          <p className="ra-stop-why">{headline}</p>
        </>
      )}
      {facts.length > 0 ? (
        <dl className="ra-stop-facts">
          {facts.map((f) => (
            <React.Fragment key={f.label}>
              <dt>{f.label}</dt>
              {f.list ? (
                <dd>
                  <ul className="ra-stop-left">
                    {f.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </dd>
              ) : (
                <dd className={f.mono ? "ra-mono" : undefined}>{f.items.join(", ")}</dd>
              )}
            </React.Fragment>
          ))}
        </dl>
      ) : null}
      {busy ? (
        <p className="ra-stop-busy" aria-live="polite">
          <RaStatus tone="running" label={offer.busy} />
        </p>
      ) : (
        <>
          {actions ? (
            actions({ offer, act, busy })
          ) : (
            <div className="ra-acts" data-testid="resume-actions">
              <RaButton variant="primary" data-action={offer.primary.id} onClick={() => act(offer.primary)}>
                {buttonIcon(offer.primary.icon)}
                {offer.primary.label}
              </RaButton>
              {offer.secondary.map((a) => (
                <RaButton key={a.id} variant="ghost" data-action={a.id} onClick={() => act(a)}>
                  {buttonIcon(a.icon)}
                  {a.label}
                </RaButton>
              ))}
              {offer.adjust ? (
                <RaButton variant="ghost" aria-expanded={adjusting} data-action="adjust" onClick={() => setAdjusting(!adjusting)}>
                  Adjust
                </RaButton>
              ) : null}
            </div>
          )}
          {offer.adjust && adjusting ? (
            <form
              className="ra-stop-adjust"
              data-testid="resume-adjust"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <p className="ra-stop-hint">{offer.adjust.reason}</p>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Tell the agent what to do differently (optional)"
                aria-label="Note for the agent"
                className="ra-field ra-stop-note"
              />
              <label className="ra-stop-steps">
                <span>More iterations</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={extra}
                  onChange={(e) => setExtra(e.target.value)}
                  aria-label="More iterations to allow"
                  className="ra-field ra-mono ra-stop-num"
                  size={3}
                />
                <span>up to {MAX_EXTRA_ITERATIONS}</span>
              </label>
              <div>
                <RaButton type="submit" data-action="submit-adjust">
                  {buttonIcon("play")}
                  {offer.adjust.continueLabel}
                </RaButton>
              </div>
            </form>
          ) : null}
          {shownError ? (
            <p className="ra-stop-err" role="alert">
              {shownError}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
