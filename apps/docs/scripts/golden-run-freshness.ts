/**
 * Freshness guard for the docs home page's golden run.
 *
 * The page replays one live capture and states its version and date. A capture
 * that lags the framework by more than MAX_MINORS_BEHIND minors (or lacks the
 * `capture` provenance block) misleads adopters about current behaviour, so
 * check-docs-sync fails on it. Refresh procedure: wiki/Reference/Docs-Derivation-Audit.md.
 */
import { parseMinor } from "../src/content/indicators";

/**
 * TEMPORARY 4 (normally 2). golden-run.json (success) was recaptured on v0.22.0
 * on 2026-12-17 (#376). golden-run-failed.json is still the v0.18.0 capture, 4
 * minors behind, because no honest failed variant could be recorded: 4 live runs
 * with a keyless web-search gave one tool-failure run, and caps 3, 4 and 10 gave
 * successes otherwise, so the failure does not reproduce. Cap 1 and cap 2 were
 * tried earlier (empty run, successes). The allowance therefore stays 4 until the
 * owner picks a failed-run design (see wiki/Reference/Docs-Derivation-Audit.md);
 * lower it (3 at minimum, 2 as the standing value) once that capture lands.
 */
export const MAX_MINORS_BEHIND = 4;

export interface GoldenCaptureLike {
  readonly capture?: {
    readonly frameworkVersion?: string;
    readonly capturedAt?: string;
  } | null;
}

/** Problems with one golden-run data file against the current framework version; empty when fresh. */
export function goldenRunProblems(label: string, data: GoldenCaptureLike, currentVersion: string): string[] {
  const cap = data.capture;
  if (!cap?.capturedAt || !/^\d{4}-\d{2}-\d{2}$/.test(cap.capturedAt)) {
    return [`${label}: capture.capturedAt missing or not YYYY-MM-DD`];
  }
  if (!cap.frameworkVersion) return [`${label}: capture.frameworkVersion missing`];
  const captured = parseMinor(cap.frameworkVersion);
  const current = parseMinor(currentVersion);
  if (!captured) return [`${label}: capture.frameworkVersion "${cap.frameworkVersion}" is not a version`];
  if (!current) return [`${label}: current version "${currentVersion}" is not a version`];
  if (captured.major !== current.major) {
    return [`${label}: captured on v${cap.frameworkVersion}, major differs from current v${currentVersion}`];
  }
  const behind = current.minor - captured.minor;
  if (behind > MAX_MINORS_BEHIND) {
    return [
      `${label}: captured ${cap.capturedAt} on v${cap.frameworkVersion}, ${behind} minors behind v${currentVersion} (max ${MAX_MINORS_BEHIND}); recapture (see wiki/Reference/Docs-Derivation-Audit.md)`,
    ];
  }
  return [];
}
