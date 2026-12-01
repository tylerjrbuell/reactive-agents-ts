/**
 * The one-time Hub note for routes saved with the retired `ack.source: "model"`. The framework now runs
 * such a route as narration; the editor loads it as narration. Stored routes are not rewritten: the note
 * tells the owner, and disappears for good once dismissed (a per-viewer flag in localStorage).
 */
import type { HubRouteWire } from "./channel-hub.js";

/** What the Hub says about a route that used the old model-written acknowledgement. */
export const RETIRED_ACK_NOTE =
  "This route used the old model-written acknowledgement, which has been retired. It now sends your agent's own first line (narration).";

const KEY = "cortex.hub.retiredModelAckNoteDismissed";

/** The slice of `Storage` this note needs, so a test can pass a fake. */
export interface NoteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const browserStorage = (): NoteStorage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

/** Ids of saved routes whose ack source is the retired `model`. */
export const retiredModelAckRoutes = (routes: readonly HubRouteWire[]): string[] =>
  routes.filter((r) => typeof r.ack === "object" && r.ack !== null && r.ack.source === "model").map((r) => r.id);

/** True once the owner dismissed the note. Unavailable storage reads as not dismissed. */
export const ackNoteDismissed = (storage: NoteStorage | undefined = browserStorage()): boolean => {
  try {
    return storage?.getItem(KEY) === "1";
  } catch {
    return false;
  }
};

/** Remember the dismissal; storage that is unavailable only means the note returns next visit. */
export const dismissAckNote = (storage: NoteStorage | undefined = browserStorage()): void => {
  try {
    storage?.setItem(KEY, "1");
  } catch {
    /* storage unavailable: dismissed for this visit only */
  }
};
