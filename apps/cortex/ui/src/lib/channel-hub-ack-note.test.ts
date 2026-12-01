import { describe, expect, it } from "bun:test";
import type { HubRouteWire } from "./channel-hub.js";
import { ackNoteDismissed, dismissAckNote, retiredModelAckRoutes, RETIRED_ACK_NOTE, type NoteStorage } from "./channel-hub-ack-note.js";

const route = (id: string, ack: HubRouteWire["ack"]): HubRouteWire => ({ id, match: { channelId: "ch" }, target: { agentId: "a" }, ack }) as HubRouteWire;

const memory = (): NoteStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

describe("retired model-written acknowledgement note", () => {
  it("names only the routes whose saved ack source is model", () => {
    const routes = [route("a", { source: "model" }), route("b", { source: "narration" }), route("c", { source: "canned" }), route("d", false), route("e", undefined), route("f", { afterMs: 1000 })];
    expect(retiredModelAckRoutes(routes)).toEqual(["a"]);
  });

  it("says the option was retired and what runs instead", () => {
    expect(RETIRED_ACK_NOTE).toBe("This route used the old model-written acknowledgement, which has been retired. It now sends your agent's own first line (narration).");
  });

  it("is shown until dismissed, and the dismissal persists", () => {
    const store = memory();
    expect(ackNoteDismissed(store)).toBe(false);
    dismissAckNote(store);
    expect(ackNoteDismissed(store)).toBe(true);
  });

  it("survives unavailable storage: not dismissed, dismiss does not throw", () => {
    const broken: NoteStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(ackNoteDismissed(broken)).toBe(false);
    expect(() => dismissAckNote(broken)).not.toThrow();
    expect(ackNoteDismissed(undefined)).toBe(false);
  });
});
