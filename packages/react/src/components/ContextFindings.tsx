import * as React from "react";
import { DEFAULT_CONTEXT_LABELS, fillLabel, type ContextFinding, type ContextLabels } from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";

/** Props of {@link ContextFindings}. */
export interface ContextFindingsProps {
  readonly findings: readonly ContextFinding[];
  /** Called with the finding whose action was pressed. Omit to draw no action. */
  readonly onInspect?: (finding: ContextFinding) => void;
  /** How many show before the disclosure. Default 5. */
  readonly limit?: number;
  readonly labels?: Partial<ContextLabels>;
  readonly className?: string;
}

/**
 * What is worth knowing about the run's context: pressure near the window, repeated tool results,
 * one result dominating, a clipped prompt. Inline callouts (no dismiss: they describe the record,
 * which does not change), each with an action that hands the finding to the host (`onInspect`,
 * usually "open the call"). The severity is a word, never colour alone. A long run can carry dozens
 * of repeats, so only the worst `limit` show and the rest sit behind a disclosure. Draws the
 * ui-core `ContextFinding[]` it is given. Hooks: `data-ra-context-findings`, `data-severity`,
 * `data-rule`.
 */
export function ContextFindings({ findings, onInspect, limit = 5, labels, className = "" }: ContextFindingsProps): React.ReactElement | null {
  const L = { ...DEFAULT_CONTEXT_LABELS, ...labels };
  const [all, setAll] = React.useState(false);
  if (findings.length === 0) return null;
  const visible = all ? findings : findings.slice(0, limit);
  const word = (s: ContextFinding["severity"]): string => (s === "critical" ? L.critical : s === "warn" ? L.warning : L.note);
  return (
    <>
      <ul className={`ra-fs ${className}`.trim()} data-ra-context-findings="" aria-label={L.findingsLabel}>
        {visible.map((f) => (
          <li key={f.id} className="ra-fs-f" data-severity={f.severity} data-rule={f.rule}>
            <span className="ra-fs-sev">{word(f.severity)}</span>
            <span className="ra-fs-msg">{f.message}</span>
            {onInspect ? (
              <RaButton size="sm" variant="ghost" onClick={() => onInspect(f)}>
                {L.inspect}
              </RaButton>
            ) : null}
          </li>
        ))}
      </ul>
      {findings.length > limit ? (
        <RaButton size="sm" variant="ghost" onClick={() => setAll(!all)} aria-expanded={all}>
          {all ? L.showFewer : fillLabel(L.showAll, { n: findings.length })}
        </RaButton>
      ) : null}
    </>
  );
}
