import * as React from "react";
import type { IconRegistry } from "@reactive-agents/ui-core";
import { RaIcon } from "./icons.js";

/** Props of {@link ConfigSection}. */
export interface ConfigSectionProps {
  /** Section id: part of the element ids. */
  readonly id: string;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly title: string;
  /** Icon id (see `RaIcon`) shown before the title in the collapsible header. */
  readonly icon?: string | undefined;
  /** A plain, always-open panel instead of a collapsible one. */
  readonly flat?: boolean;
  /** With `flat`: keep the heading for screen readers only. */
  readonly hideTitle?: boolean;
  /** Prefix of the element ids (default `ra-config`). */
  readonly idPrefix?: string;
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
  /** A short summary beside the title (current value, count, on/off). */
  readonly head?: React.ReactNode;
  /** The section body (rendered while open, always when `flat`). */
  readonly children?: React.ReactNode;
}

/**
 * One section of a settings or config form. Collapsible by default (a header button with the icon,
 * the title and a short summary, then the body while `open`); `flat` makes it a plain panel with a
 * heading that is always open (for layouts where a nav picks what shows), and `hideTitle` keeps
 * that heading for screen readers only. The host owns the open state: pass `open` and handle
 * `onToggle`.
 *
 * Ids for deep links and scrolling: `{idPrefix}-section-{id}` (the section), `{idPrefix}-head-{id}`
 * (the header) and `{idPrefix}-panel-{id}` (the body). Hooks: `data-ra-config-section`,
 * `data-open`, `data-flat`.
 */
export function ConfigSection({ id, open, onToggle, title, icon, flat = false, hideTitle = false, idPrefix = "ra-config", icons, className = "", head, children }: ConfigSectionProps): React.ReactElement {
  if (flat) {
    return (
      <section id={`${idPrefix}-section-${id}`} className={`ra-set ${className}`.trim()} aria-labelledby={`${idPrefix}-head-${id}`} data-ra-config-section="" data-flat="true" data-open="true">
        {hideTitle ? (
          <h3 id={`${idPrefix}-head-${id}`} className="ra-sr-only">
            {title}
          </h3>
        ) : (
          <div className="ra-set-h">
            <h3 id={`${idPrefix}-head-${id}`}>{title}</h3>
            {head ? <span className="ra-set-sum">{head}</span> : null}
          </div>
        )}
        <div id={`${idPrefix}-panel-${id}`} className="ra-set-body">
          {children}
        </div>
      </section>
    );
  }
  return (
    <div id={`${idPrefix}-section-${id}`} className={`ra-shell ${className}`.trim()} data-ra-config-section="" data-flat="false" data-open={open}>
      <button type="button" id={`${idPrefix}-head-${id}`} className="ra-shell-trigger" aria-expanded={open} aria-controls={open ? `${idPrefix}-panel-${id}` : undefined} onClick={() => onToggle()}>
        {icon ? (
          <span className="ra-shell-icon">
            <RaIcon name={icon} icons={icons} />
          </span>
        ) : null}
        <span className="ra-shell-title">{title}</span>
        {head ? <span className="ra-shell-sum">{head}</span> : null}
        <span className={`ra-shell-chev${open ? " open" : ""}`} aria-hidden="true">
          <RaIcon name="down" icons={icons} />
        </span>
      </button>
      {open ? (
        <div id={`${idPrefix}-panel-${id}`} className="ra-shell-body" role="region" aria-labelledby={`${idPrefix}-head-${id}`}>
          {children}
        </div>
      ) : null}
    </div>
  );
}
