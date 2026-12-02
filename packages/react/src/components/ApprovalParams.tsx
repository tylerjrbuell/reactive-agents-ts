import * as React from "react";
import { DEFAULT_APPROVAL_LABELS, approvalArgRows, approvalArgsNeedDetail, approvalFullArgs, type ParamMask } from "@reactive-agents/ui-core";

/** Props of {@link ApprovalParams}. */
export interface ApprovalParamsProps {
  readonly args: unknown;
  /** Start with the full parameters shown instead of the summary rows. */
  readonly open?: boolean;
  /** Redacts text before it is shown. Default: values are shown as they are. */
  readonly mask?: ParamMask | undefined;
  /** Text of the toggle in each state. */
  readonly labels?: { readonly showFull?: string; readonly showSummary?: string };
}

/**
 * The parameters of a gated tool call, shown once: one quiet row per argument (long values clipped
 * to a line) and, when a row loses something (a long, multi-line or nested value), a toggle that
 * swaps the rows for the full text. Summary and full text are never visible together. `mask`
 * redacts credential-shaped text in both. Hooks: `data-testid` `approval-params`,
 * `approval-params-full`, `approval-params-toggle`.
 */
export function ApprovalParams({ args, open = false, mask, labels }: ApprovalParamsProps): React.ReactElement | null {
  const rows = approvalArgRows(args, mask);
  const detail = approvalArgsNeedDetail(args) ? approvalFullArgs(args, mask) : "";
  // The initial state only; the person owns it after.
  const [expanded, setExpanded] = React.useState(open);
  const showFull = expanded && detail !== "";
  if (rows.length === 0) return null;
  return (
    <>
      {showFull ? (
        <pre className="ra-approval-full" data-testid="approval-params-full">
          {detail}
        </pre>
      ) : (
        <dl className="ra-approval-args" data-testid="approval-params">
          {rows.map((row) => (
            <React.Fragment key={row.key}>
              <dt>{row.key}</dt>
              <dd>{row.value}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {detail !== "" ? (
        <button type="button" className="ra-approval-toggle" aria-expanded={showFull} data-testid="approval-params-toggle" onClick={() => setExpanded(!expanded)}>
          {showFull ? (labels?.showSummary ?? DEFAULT_APPROVAL_LABELS.showSummary) : (labels?.showFull ?? DEFAULT_APPROVAL_LABELS.showFull)}
        </button>
      ) : null}
    </>
  );
}
