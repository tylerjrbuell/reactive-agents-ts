import * as React from "react";
import type { StatusTone } from "@reactive-agents/ui-core";

/** Props of {@link RaStatus}. */
export interface RaStatusProps {
  readonly tone: StatusTone;
  readonly label: string;
  readonly className?: string;
}

/**
 * A dot plus a label for a run or turn state (the shared ui-core `StatusTone` vocabulary). The
 * label always says the state, so colour is never the only cue. `running` pulses; the dot holds
 * still under reduced motion. Hooks: `data-ra-status`, `data-tone`.
 */
export function RaStatus({ tone, label, className = "" }: RaStatusProps): React.ReactElement {
  return (
    <span className={`ra-status ${className}`.trim()} data-ra-status="" data-tone={tone}>
      <span className="ra-status-dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
