import * as React from "react";
import { DEFAULT_RECEIPT_LABELS, countLabelParts, receiptViewOf, type CountLabelParts, type ReceiptCardLabels, type ReceiptRow, type ReceiptSignatureState } from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";

/** Props of {@link ReceiptCard}. */
export interface ReceiptCardProps {
  /** The receipt, or `null` / `undefined` when the run has none. */
  readonly receipt: unknown;
  /** The result of checking the signature (the runtime's `verifyReceipt`, or a server's answer). */
  readonly signature?: ReceiptSignatureState | undefined;
  /** The copy at hand had a secret value removed by its keeper: a signed one then cannot match its signature, and the card says so. */
  readonly redacted?: boolean;
  /** Why there is no receipt, in the host's words (shown in the empty state). */
  readonly noneReason?: string | undefined;
  readonly labels?: Partial<ReceiptCardLabels>;
  /** Replaces the clipboard write of the copy action: receives the raw JSON. */
  readonly onCopy?: ((json: string) => void) | undefined;
  readonly className?: string;
}

/** How long the copy button reads "Copied" (the same as the Svelte card). */
const COPIED_MS = 1600;

function RowList({ rows }: { readonly rows: readonly ReceiptRow[] }): React.ReactElement {
  return (
    <dl className="ra-receipt-rows">
      {rows.map((row) => (
        <div key={row.id} className="ra-receipt-row" data-row={row.id} data-tone={row.tone}>
          <dt>{row.label}</dt>
          <dd>
            <span className={row.mono ? "ra-receipt-mono" : undefined}>{row.value}</span>
            {row.detail ? <span className="ra-receipt-detail">{row.detail}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A count label with its number in the mono style (ui-core `countLabelParts`). */
function CountLabel({ parts }: { parts: CountLabelParts }): React.ReactElement {
  return (
    <>
      {parts.before}
      <span className="ra-receipt-mono">{parts.count}</span>
      {parts.after}
    </>
  );
}

/**
 * The receipt of a run: graded evidence about how the answer was produced. Shows the verdict
 * (which grades the run's evidence trail, never whether the answer is true), the verifier's
 * verdict or that it did not run, how the run ended, the tools used, declared deliverables,
 * each harness intervention, recovered tool effects, provenance, the signature state, and a
 * copy action for the raw JSON. A run with no receipt shows an empty state.
 *
 * The card makes no request and checks no signature: pass the receipt (`AgentResult.receipt`,
 * `StreamCompleted.receipt`, or a stored copy) and, when you verified it, the result as
 * `signature`. A signed receipt without that reads "Signed, not checked". Every rule comes from
 * ui-core (`receiptViewOf`).
 *
 * Customise with `labels` (headings and button text), `onCopy` (replaces the clipboard write)
 * and `className`. Hooks: `data-ra-receipt`, `data-state`, `data-verdict`, `data-signature`,
 * `data-tone` on graded lines, `data-action="copy"`, `data-testid`.
 */
export function ReceiptCard({ receipt, signature, redacted = false, noneReason, labels: labelsProp, onCopy, className = "" }: ReceiptCardProps): React.ReactElement {
  const labels = { ...DEFAULT_RECEIPT_LABELS, ...labelsProp };
  const view = receiptViewOf(receipt, {
    ...(signature !== undefined ? { signature } : {}),
    ...(redacted ? { redacted } : {}),
    ...(noneReason !== undefined ? { noneReason } : {}),
  });
  const [copied, setCopied] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async (json: string): Promise<void> => {
    if (onCopy) onCopy(json);
    else {
      try {
        await navigator.clipboard.writeText(json);
      } catch {
        // No clipboard (insecure origin, denied permission): the raw JSON is on the card to select.
        return;
      }
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  const rootClass = `ra-receipt ${className}`.trim();

  if (view.state !== "present") {
    return (
      <div className={rootClass} data-ra-receipt="" data-state={view.state} data-testid="receipt-card">
        <p className="ra-receipt-h">{labels.heading}</p>
        <p className="ra-receipt-empty-title">{view.title}</p>
        <p className="ra-receipt-detail">{view.detail}</p>
      </div>
    );
  }

  return (
    <div className={rootClass} data-ra-receipt="" data-state="present" data-verdict={view.verdict.value} data-signature={view.signature.state} data-testid="receipt-card">
      <header className="ra-receipt-head">
        <div>
          <p className="ra-receipt-h">{labels.heading}</p>
          <p className="ra-receipt-sub">{labels.sub}</p>
        </div>
        <span className="ra-receipt-verdict" data-tone={view.verdict.tone} data-testid="receipt-verdict">
          <span className="ra-receipt-dot" aria-hidden="true" />
          {view.verdict.label}
        </span>
      </header>
      <p className="ra-receipt-meaning" data-testid="receipt-meaning">
        {view.verdict.meaning}
      </p>
      {view.verdict.confidencePct !== undefined ? (
        <p className="ra-receipt-conf">
          {labels.confidence} <span className="ra-receipt-mono">{`${view.verdict.confidencePct}%`}</span>{" "}
          <span className="ra-receipt-detail">{`${labels.confidenceOf}${view.verdict.method ? ` (${view.verdict.method})` : ""}`}</span>
        </p>
      ) : null}

      <RowList rows={view.rows} />

      <section data-section="tools">
        <p className="ra-receipt-legend">
          {labels.tools}
          {view.tools.ok !== undefined && view.tools.failed !== undefined ? (
            <span className="ra-receipt-detail">
              <CountLabel parts={countLabelParts(labels.callsOk, view.tools.ok)} />, <CountLabel parts={countLabelParts(labels.callsFailed, view.tools.failed)} />
            </span>
          ) : null}
        </p>
        {view.tools.used.length > 0 ? (
          <ul className="ra-receipt-chips">
            {view.tools.used.map((tool) => (
              <li key={tool} className="ra-receipt-mono">
                {tool}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ra-receipt-detail">{labels.noTools}</p>
        )}
      </section>

      {view.deliverables.length > 0 ? (
        <section data-section="deliverables">
          <p className="ra-receipt-legend">{labels.deliverables}</p>
          <ul className="ra-receipt-items">
            {view.deliverables.map((d, i) => (
              <li key={i} data-tone={d.produced ? "ok" : "warn"} data-produced={String(d.produced)}>
                <span className="ra-receipt-mark">{d.produced ? labels.produced : labels.missing}</span>
                <span className="ra-receipt-mono">{d.spec}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {view.interventions.length > 0 ? (
        <section data-section="interventions">
          <p className="ra-receipt-legend">
            {labels.interventions} <span className="ra-receipt-mono">{view.interventions.length}</span>
          </p>
          <ul className="ra-receipt-items">
            {view.interventions.map((it) => (
              <li key={it.id} className="ra-receipt-stack">
                <span>
                  <span className="ra-receipt-mono">{it.actor}</span>
                  {it.authorityClass ? <span className="ra-receipt-tag">{it.authorityClass}</span> : null}
                  {it.iteration !== undefined ? <span className="ra-receipt-detail">{`${labels.iteration} ${it.iteration}`}</span> : null}
                </span>
                {it.whatChanged ? <span>{it.whatChanged}</span> : null}
                {it.evidence ? <span className="ra-receipt-detail">{`${labels.evidence}: ${it.evidence}`}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {view.effects.length > 0 ? (
        <section data-section="effects">
          <p className="ra-receipt-legend">{labels.effects}</p>
          <ul className="ra-receipt-items">
            {view.effects.map((e) => (
              <li key={e.id} className="ra-receipt-stack">
                <span>
                  <span className="ra-receipt-mono">{e.toolName}</span> <span className="ra-receipt-tag">{e.status}</span>
                  {e.iteration !== undefined ? <span className="ra-receipt-detail">{`${labels.iteration} ${e.iteration}`}</span> : null}
                </span>
                {e.meaning ? <span className="ra-receipt-detail">{e.meaning}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {view.provenance.length > 0 ? (
        <section data-section="provenance">
          <p className="ra-receipt-legend">{labels.provenance}</p>
          <RowList rows={view.provenance} />
        </section>
      ) : null}

      <section data-section="signature">
        <p className="ra-receipt-legend">{labels.signature}</p>
        <p className="ra-receipt-sig" data-tone={view.signature.tone} data-testid="receipt-signature">
          <span className="ra-receipt-dot" aria-hidden="true" />
          {view.signature.label}
          {view.signature.alg ? (
            <>
              {" "}
              <span className="ra-receipt-mono">{view.signature.alg}</span>
            </>
          ) : null}
        </p>
        <p className="ra-receipt-detail">{view.signature.detail}</p>
      </section>

      <p className="ra-receipt-foot" data-testid="receipt-footnote">
        {view.footnote}
      </p>

      <div className="ra-receipt-acts">
        <RaButton variant="ghost" data-action="copy" onClick={() => void copy(view.rawJson)}>
          {copied ? labels.copied : labels.copy}
        </RaButton>
        <span className="ra-sr-only" aria-live="polite">
          {copied ? labels.copied : ""}
        </span>
      </div>
      <details className="ra-receipt-raw">
        <summary>{labels.showRaw}</summary>
        <pre className="ra-receipt-mono" data-testid="receipt-raw">
          {view.rawJson}
        </pre>
      </details>
    </div>
  );
}
