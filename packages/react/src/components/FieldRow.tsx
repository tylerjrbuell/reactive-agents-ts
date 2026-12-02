import * as React from "react";

/** Props of {@link FieldRow}. */
export interface FieldRowProps {
  readonly label: string;
  /** Id of the control: the label's target, and the base of the hint id (`<for>-hint`). */
  readonly htmlFor?: string;
  /** Alias of `htmlFor`, the name the Svelte block uses. `htmlFor` wins when both are given. */
  readonly for?: string;
  /** Plain help text under the label. */
  readonly description?: string;
  /** Rich help under the label; wins over `description`. */
  readonly help?: React.ReactNode;
  /** The control column. */
  readonly control?: React.ReactNode;
  /** A wider control column. */
  readonly wide?: boolean;
  readonly className?: string;
}

/**
 * One labelled row of a settings form: the label and its help on the left, the control on the
 * right (stacked on a narrow container). The label points at the control by `htmlFor`; give the
 * control `aria-describedby="<id>-hint"` to tie the help text to it. Hook: `data-ra-field-row`.
 */
export function FieldRow({ label, htmlFor: htmlForProp, for: forProp, description, help, control, wide = false, className = "" }: FieldRowProps): React.ReactElement {
  const htmlFor = htmlForProp ?? forProp;
  const hint = help ?? description;
  return (
    <div className={`ra-row${wide ? " wide" : ""} ${className}`.trim()} data-ra-field-row="">
      <div className="ra-row-text">
        {htmlFor ? (
          <label className="ra-row-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="ra-row-label">{label}</span>
        )}
        {hint ? (
          <p className="ra-row-help" id={htmlFor ? `${htmlFor}-hint` : undefined}>
            {hint}
          </p>
        ) : null}
      </div>
      {control ? <div className="ra-row-control">{control}</div> : null}
    </div>
  );
}
