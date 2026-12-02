import * as React from "react";
import type { Composer as ComposerController, ComposerState } from "@reactive-agents/ui-core";

const NO_SUBSCRIBE = (): (() => void) => () => {};
const NO_STATE = (): undefined => undefined;

/**
 * The live state of a ui-core composer controller (`createComposer`), or `undefined` when none is
 * given. Re-renders on every change (the controller's store contract, through
 * `useSyncExternalStore`, so it is safe under concurrent rendering and renders on the server).
 * Create the controller once (`useMemo` or a module constant), not on every render.
 */
export function useComposerState(composer: ComposerController | undefined): ComposerState | undefined {
  const subscribe = React.useMemo(
    () =>
      composer
        ? (onChange: () => void): (() => void) => composer.subscribe(() => onChange())
        : NO_SUBSCRIBE,
    [composer],
  );
  const getSnapshot = composer ? composer.getState : NO_STATE;
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
