import { describe, expect, it } from "bun:test";
import { DETACH_AGENT_PATCH, boundAgentOf } from "./chat-agent-binding.js";

describe("boundAgentOf", () => {
  it("reads the agent a session is bound to", () => {
    expect(boundAgentOf({ boundAgent: { agentId: "a1", name: "Telegram agent" } })).toEqual({ agentId: "a1", name: "Telegram agent" });
  });

  it("falls back to the id when the name is blank", () => {
    expect(boundAgentOf({ boundAgent: { agentId: "a1", name: " " } })).toEqual({ agentId: "a1", name: "a1" });
  });

  it("a plain, detached or malformed binding is none", () => {
    expect(boundAgentOf(undefined)).toBeUndefined();
    expect(boundAgentOf({})).toBeUndefined();
    expect(boundAgentOf({ boundAgent: null })).toBeUndefined();
    expect(boundAgentOf({ boundAgent: { agentId: "" } })).toBeUndefined();
    expect(boundAgentOf({ boundAgent: "a1" })).toBeUndefined();
  });

  it("applying the detach patch to a bound config leaves a plain chat", () => {
    const cfg = { persona: { enabled: true }, boundAgent: { agentId: "a1", name: "n" } };
    expect(boundAgentOf({ ...cfg, ...DETACH_AGENT_PATCH })).toBeUndefined();
  });
});
