/**
 * Registers happy-dom's DOM globals for a test file, and removes them again.
 *
 * `bun test` run from the repo root does not apply this package's `bunfig.toml` preload, and
 * happy-dom's globals (`fetch`, `Request`) must not outlive a file in a single-process run (they
 * break every real-HTTP test after it), so each file acquires the DOM in `beforeAll` and releases it
 * in `afterAll` (see `useDom` in dom-harness.ts). The module also acquires the DOM once at load,
 * because the react-dom copy the harness loads feature-detects the DOM at evaluation time; the
 * harness releases it again straight after that load.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let active = false;

/** Register the DOM globals unless a DOM is already there. */
export function acquireDom(): void {
  if ("document" in globalThis) return;
  GlobalRegistrator.register();
  active = true;
}

/** Unregister the DOM globals this module registered (a no-op when it did not). */
export function releaseDom(): void {
  if (!active) return;
  active = false;
  GlobalRegistrator.unregister();
}

acquireDom();
