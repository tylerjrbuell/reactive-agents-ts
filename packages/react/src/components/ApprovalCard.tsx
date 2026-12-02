import * as React from "react";
import {
  DEFAULT_APPROVAL_LABELS,
  approvalCardMode,
  cardDismissKind,
  denyReasonOf,
  type ApprovalCardLabels,
  type ApprovalDecision,
  type ApprovalRequest,
  type CardMode,
  type IconRegistry,
  type ParamMask,
} from "@reactive-agents/ui-core";
import { ApprovalParams } from "./ApprovalParams.js";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";
import { RaStatus } from "./RaStatus.js";

/** Props of {@link ApprovalCard}. */
export interface ApprovalCardProps {
  /** The gated call. */
  readonly approval: ApprovalRequest;
  /** Approve it. */
  readonly onApprove: () => void;
  /** Deny it, with the person's reason (`undefined` when left blank). */
  readonly onDeny: (reason: string | undefined) => void;
  /** Dismiss only hides the card; the approval stays pending. */
  readonly onHide?: (() => void) | undefined;
  /** Dismiss is a decision the host sends. Wins over `onHide`. */
  readonly onDismiss?: (() => void) | undefined;
  /** The decision in flight: the buttons are replaced by its status line. */
  readonly busy?: ApprovalDecision | "dismiss" | undefined;
  /** The status line while `busy`, in the host's wording; defaults to the label for the verb. */
  readonly busyText?: string | undefined;
  /** Why the last decision was refused. */
  readonly error?: string | undefined;
  /** Redacts parameter text before it is shown (credential-shaped tokens). */
  readonly mask?: ParamMask | undefined;
  /** Start with the full parameters shown. */
  readonly expanded?: boolean;
  readonly labels?: Partial<ApprovalCardLabels>;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
  /** Replaces the status line at the top. */
  readonly header?: (ctx: { readonly approval: ApprovalRequest; readonly heading: string }) => React.ReactNode;
  /** Replaces the parameter block. */
  readonly parameters?: (ctx: { readonly approval: ApprovalRequest }) => React.ReactNode;
  /** Replaces the button row; call the functions for the verbs. */
  readonly actions?: (ctx: {
    readonly mode: CardMode;
    readonly approve: () => void;
    readonly deny: (reason?: string) => void;
    readonly dismiss: (() => void) | undefined;
    readonly busy: boolean;
  }) => React.ReactNode;
  /** Replaces the icon of a button: receives the icon id. */
  readonly icon?: (id: string) => React.ReactNode;
}

/**
 * The human-in-the-loop prompt for an approval gate: a run is paused on a tool call and the person
 * approves or denies it. Shows who wants to run which tool, its parameters (one row each, with a
 * full-text toggle), then Approve, Deny (which opens an optional reason) and Dismiss. The card
 * owns only its own UI state (the deny-reason row); the host performs the decision and passes
 * `busy`, `busyText` and `error` back. The rules come from ui-core (`approvalCardMode`,
 * `approvalArgRows`, `cardDismissKind`).
 *
 * Dismiss is one of two things and the host picks which by the callback it passes: `onHide` only
 * takes the card off the screen (the approval stays pending elsewhere), `onDismiss` is a decision
 * the host sends (the card shows `busy="dismiss"` while it is on its way). With both, `onDismiss`
 * wins. With neither there is no Dismiss button.
 *
 * Replace parts with the `header`, `parameters`, `actions` and `icon` render props. Hooks:
 * `data-ra-approval`, `data-ra-tool`, `data-mode`, `data-action` on every button, `data-testid`.
 * (The older, simpler `ApprovalGate` stays for back-compat.)
 */
export function ApprovalCard({
  approval,
  onApprove,
  onDeny,
  onHide,
  onDismiss,
  busy,
  busyText,
  error,
  mask,
  expanded = false,
  labels: labelsProp,
  icons,
  className = "",
  header,
  parameters,
  actions,
  icon,
}: ApprovalCardProps): React.ReactElement {
  const labels = { ...DEFAULT_APPROVAL_LABELS, ...labelsProp };
  const [denying, setDenying] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const mode = approvalCardMode({ busy, denying });
  const dismissKind = cardDismissKind({ onHide, onDismiss });
  const dismiss = dismissKind === "dismiss" ? onDismiss : dismissKind === "hide" ? onHide : undefined;
  const busyLine = busyText ?? (busy === "approve" ? labels.busyApprove : busy === "deny" ? labels.busyDeny : labels.busyDismiss);
  const buttonIcon = (id: string): React.ReactNode => (icon ? icon(id) : <RaIcon name={id} icons={icons} />);

  // The row and the typed reason stay until the host removes the card: a refused denial keeps both.
  const submitDeny = (): void => onDeny(denyReasonOf(reason));

  return (
    <div
      className={`ra-card ra-approval-card ${className}`.trim()}
      data-ra-approval=""
      data-ra-tool={approval.toolName}
      data-mode={mode}
      data-testid="approval-card"
      data-run-id={approval.runId}
      data-gate-id={approval.gateId}
    >
      {header ? (
        header({ approval, heading: labels.heading })
      ) : (
        <p className="ra-card-h">
          <RaStatus tone="attention" label={labels.heading} />
        </p>
      )}
      <p className="ra-card-what" data-ra-approval-text="">
        {approval.subAgent ? (
          <>
            <span className="ra-card-who" data-testid="approval-sub-agent">
              {approval.subAgent}
            </span>{" "}
            {labels.subAgentWants}
          </>
        ) : (
          labels.agentWants
        )}{" "}
        <span className="ra-card-tool">{approval.toolName}</span>.{labels.detail ? ` ${labels.detail}` : null}
      </p>
      {parameters ? parameters({ approval }) : <ApprovalParams args={approval.args} open={expanded} mask={mask} labels={labels} />}
      {error ? (
        <p className="ra-card-err" role="alert">
          {error}
        </p>
      ) : null}
      {mode === "busy" ? (
        <p className="ra-card-busy" aria-live="polite">
          <RaStatus tone="running" label={busyLine} />
        </p>
      ) : actions ? (
        actions({ mode, approve: onApprove, deny: (r) => onDeny(r), dismiss, busy: false })
      ) : mode === "deny-reason" ? (
        <form
          className="ra-acts"
          data-testid="approval-deny-form"
          onSubmit={(e) => {
            e.preventDefault();
            submitDeny();
          }}
        >
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={labels.reasonPlaceholder} aria-label={labels.reasonLabel} className="ra-field ra-card-reason" />
          <RaButton type="submit" variant="danger" data-action="deny-confirm">
            {labels.deny}
          </RaButton>
          <RaButton variant="ghost" data-action="back" onClick={() => setDenying(false)}>
            {labels.back}
          </RaButton>
        </form>
      ) : (
        <div className="ra-acts" data-testid="approval-actions">
          <RaButton variant="primary" data-action="approve" onClick={() => onApprove()}>
            {buttonIcon("check")}
            {labels.approve}
          </RaButton>
          <RaButton variant="danger" data-action="deny" onClick={() => setDenying(true)}>
            {labels.deny}
          </RaButton>
          {dismiss ? (
            <RaButton variant="ghost" data-action={dismissKind} onClick={() => dismiss()}>
              {labels.dismiss}
            </RaButton>
          ) : null}
          {labels.note ? <span className="ra-card-note">{labels.note}</span> : null}
        </div>
      )}
    </div>
  );
}
