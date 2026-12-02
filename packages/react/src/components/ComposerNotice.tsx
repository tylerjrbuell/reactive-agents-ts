import * as React from "react";
import type { ComposerNoticeState, ComposerNoticeStore, IconRegistry } from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";

/** Props of {@link ComposerNotice}. */
export interface ComposerNoticeProps {
  /** The notice to render (from ui-core `createComposerNotice()`). */
  readonly notice: ComposerNoticeStore;
  /** Accessible name of the dismiss button. */
  readonly dismissLabel?: string;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
}

/**
 * A slim notice strip for the composer: one message, an optional action button (Restore, Undo),
 * and a dismiss button. Feed it a `notice` from `createComposerNotice()` (`@reactive-agents/ui-core`);
 * it renders nothing while the notice is empty. Place it where the composer is (the consumer decides
 * how it attaches, for example absolutely above the text box via `className`), so feedback about the
 * composer never lands in the global toast stack where it could cover Send. Announced politely
 * (`role="status"`); the action is a real button, reachable by keyboard. No animation under reduced motion.
 *
 * Customize: `--ra-*` variables; `className`; `dismissLabel`; the `icons` registry;
 * `data-ra-composer-notice` and `data-ra-notice-action` hooks.
 */
export function ComposerNotice({ notice, dismissLabel = "Dismiss", icons, className = "" }: ComposerNoticeProps): React.ReactElement | null {
  const subscribe = React.useMemo(() => (onChange: () => void): (() => void) => notice.subscribe(() => onChange()), [notice]);
  const current: ComposerNoticeState | null = React.useSyncExternalStore(subscribe, notice.get, notice.get);
  if (!current) return null;
  return (
    <div className={`ra-notice ${className}`.trim()} role="status" data-ra-composer-notice="">
      <span className="ra-notice-msg">{current.message}</span>
      {current.action ? (
        <RaButton variant="primary" data-ra-notice-action="" onClick={() => notice.runAction(current.id)}>
          {current.action.label}
        </RaButton>
      ) : null}
      <button type="button" className="ra-notice-x" aria-label={dismissLabel} onClick={() => notice.dismiss(current.id)}>
        <RaIcon name="x" size={14} icons={icons} />
      </button>
    </div>
  );
}
