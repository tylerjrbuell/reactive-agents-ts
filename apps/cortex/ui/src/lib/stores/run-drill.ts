/**
 * Request to open a run's live transcript sheet (`SubAgentSessionSheet`, kind `run`) from anywhere
 * in the UI, such as the "Inspect run" button of an agent-message card. `FloatingRunningPill`
 * hosts the sheet: it reads this store, opens the run and clears the request.
 */
import { writable } from "svelte/store";

/** The run to open, or `null`. */
export const requestedRunDrill = writable<string | null>(null);

/** Ask the host to open `runId`'s transcript sheet. */
export function requestRunDrill(runId: string): void {
  requestedRunDrill.set(runId);
}
