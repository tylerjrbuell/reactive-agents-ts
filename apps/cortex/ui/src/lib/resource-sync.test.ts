import { describe, expect, it } from "bun:test";
import {
  CORTEX_RESOURCE_CHANGED_TYPE,
  createResourceSyncHandler,
  parseResourceChangedMessage,
  type CortexResourceChangedEvent,
} from "./resource-sync.js";

describe("resource-sync (UI cortex.resource.changed listener)", () => {
  it("parses valid cortex.resource.changed messages and ignores unrelated or malformed frames", () => {
    const parsed = parseResourceChangedMessage({
      type: CORTEX_RESOURCE_CHANGED_TYPE,
      payload: { resource: "settings", action: "preference", id: "theme", ts: 12345 },
    });
    expect(parsed).toEqual({
      resource: "settings",
      action: "preference",
      id: "theme",
      ts: 12345,
    });

    expect(parseResourceChangedMessage(null)).toBeNull();
    expect(parseResourceChangedMessage({ type: "AgentConnected", payload: {} })).toBeNull();
    expect(
      parseResourceChangedMessage({
        type: CORTEX_RESOURCE_CHANGED_TYPE,
        payload: { resource: "unknown-resource", ts: 1 },
      }),
    ).toBeNull();
  });

  it("debounces bursts per resource into a single refresh call while keeping distinct resources independent", async () => {
    const counts: Record<string, number> = {};
    const seen: CortexResourceChangedEvent[] = [];
    const sync = createResourceSyncHandler({
      debounceMs: 20,
      handlers: {
        settings: () => {
          counts.settings = (counts.settings ?? 0) + 1;
        },
        inbox: () => {
          counts.inbox = (counts.inbox ?? 0) + 1;
        },
      },
      onEvent: (ev) => seen.push(ev),
    });

    expect(
      sync.handle({
        type: CORTEX_RESOURCE_CHANGED_TYPE,
        payload: { resource: "settings", action: "preference", id: "theme", ts: 1 },
      }),
    ).toBe(true);
    sync.handle({
      type: CORTEX_RESOURCE_CHANGED_TYPE,
      payload: { resource: "settings", action: "preference", id: "motion", ts: 2 },
    });
    sync.handle({
      type: CORTEX_RESOURCE_CHANGED_TYPE,
      payload: { resource: "inbox", action: "answer", id: "g-1", ts: 3 },
    });
    // Non-resource message returns false and is ignored
    expect(sync.handle({ type: "AgentCompleted", payload: {} })).toBe(false);

    // Before debounce settles, no handler ran yet
    expect(counts).toEqual({});

    await new Promise((r) => setTimeout(r, 45));
    expect(counts).toEqual({ settings: 1, inbox: 1 });
    expect(seen.map((e) => `${e.resource}:${e.id ?? ""}`)).toEqual([
      "settings:motion",
      "inbox:g-1",
    ]);

    sync.dispose();
  });

  it("clears pending timers on dispose", () => {
    let called = 0;
    const sync = createResourceSyncHandler({
      debounceMs: 50,
      handlers: {
        runs: () => {
          called++;
        },
      },
    });
    sync.handle({
      type: CORTEX_RESOURCE_CHANGED_TYPE,
      payload: { resource: "runs", action: "delete", id: "r-1", ts: 1 },
    });
    sync.dispose();
    sync.flush();
    expect(called).toBe(0);
  });

  it("dispatches approvals, interactions, budgets, and chat turn lifecycle invalidations", () => {
    const fired: string[] = [];
    const chatEvents: CortexResourceChangedEvent[] = [];
    const sync = createResourceSyncHandler({
      debounceMs: 0,
      handlers: {
        approvals: () => fired.push("approvals"),
        interactions: () => fired.push("interactions"),
        budgets: () => fired.push("budgets"),
        chat: () => fired.push("chat"),
      },
      onEvent: (ev) => {
        if (ev.resource === "chat") chatEvents.push(ev);
      },
    });
    expect(sync.handle({ type: CORTEX_RESOURCE_CHANGED_TYPE, payload: { resource: "approvals", ts: 1 } })).toBe(true);
    expect(sync.handle({ type: CORTEX_RESOURCE_CHANGED_TYPE, payload: { resource: "interactions", ts: 2 } })).toBe(true);
    expect(sync.handle({ type: CORTEX_RESOURCE_CHANGED_TYPE, payload: { resource: "budgets", ts: 3 } })).toBe(true);
    expect(
      sync.handle({
        type: CORTEX_RESOURCE_CHANGED_TYPE,
        payload: { resource: "chat", action: "turn-started", id: "sess-1", ts: 4 },
      }),
    ).toBe(true);
    expect(
      sync.handle({
        type: CORTEX_RESOURCE_CHANGED_TYPE,
        payload: { resource: "chat", action: "turn-ended", id: "sess-1", ts: 5 },
      }),
    ).toBe(true);
    expect(fired).toEqual(["approvals", "interactions", "budgets", "chat", "chat"]);
    expect(chatEvents.map((e) => `${e.action}:${e.id}`)).toEqual([
      "turn-started:sess-1",
      "turn-ended:sess-1",
    ]);
    sync.dispose();
  });
});
