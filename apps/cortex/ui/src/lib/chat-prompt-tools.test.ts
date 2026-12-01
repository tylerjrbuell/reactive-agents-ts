import { describe, expect, test } from "bun:test";
import { activeSessionTarget } from "./chat-prompt-tools.js";

const state = {
  activeSessionId: "s2",
  sessions: [
    { sessionId: "s1", agentConfig: { tools: ["a"] } },
    { sessionId: "s2", agentConfig: { tools: ["b"], mcpServerIds: ["m"] } },
  ],
};

describe("activeSessionTarget", () => {
  test("reads the active session's stored config and PATCHes that session", async () => {
    const patches: Array<[string, unknown]> = [];
    const t = activeSessionTarget(() => state, (id, patch) => void patches.push([id, patch]));
    expect(t?.getCfg()).toEqual({ tools: ["b"], mcpServerIds: ["m"] });
    await t?.apply({ tools: ["b", "x"], mcpServerIds: ["m"] });
    expect(patches).toEqual([["s2", { tools: ["b", "x"], mcpServerIds: ["m"] }]]);
  });

  test("no active session gives no target", () => {
    expect(activeSessionTarget(() => ({ activeSessionId: null, sessions: state.sessions }), () => {})).toBeNull();
    expect(activeSessionTarget(() => ({ activeSessionId: "gone", sessions: state.sessions }), () => {})).toBeNull();
  });

  test("getCfg reads the store again each call, so Undo sees changes made since", () => {
    let current = state;
    const t = activeSessionTarget(() => current, () => {});
    current = { ...state, sessions: [{ sessionId: "s2", agentConfig: { tools: ["changed"] } }] };
    expect(t?.getCfg()).toEqual({ tools: ["changed"] });
  });
});
