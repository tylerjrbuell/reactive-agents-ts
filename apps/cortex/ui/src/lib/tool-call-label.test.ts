import { describe, expect, test } from "bun:test";
import { MANAGE_AGENTS_TOOL, SPAWN_AGENT_TOOL, SPAWN_AGENTS_TOOL, subAgentToolLabel } from "./tool-call-label.js";

describe("subAgentToolLabel", () => {
  test("manage-agents shows the action and the child id", () => {
    expect(subAgentToolLabel("manage-agents", { action: "steer", id: "c-1", message: "go" })).toBe("manage-agents · steer c-1");
    expect(subAgentToolLabel("manage-agents", { action: "list" })).toBe("manage-agents · list");
    expect(subAgentToolLabel("manage-agents", { action: "await" })).toBe("manage-agents · await");
  });
  test("a manage-agents call with no readable action keeps the generic line", () => {
    expect(subAgentToolLabel("manage-agents", {})).toBeUndefined();
    expect(subAgentToolLabel("manage-agents", undefined)).toBeUndefined();
  });
  test("a background spawn says so; a foreground spawn does not", () => {
    expect(subAgentToolLabel("spawn-agent", { task: "x", background: true })).toBe("spawn-agent · background");
    expect(subAgentToolLabel("spawn-agents", { agents: [{ task: "x", background: true }] })).toBe("spawn-agents · background");
    expect(subAgentToolLabel("spawn-agent", { task: "x" })).toBeUndefined();
  });
  test("array or primitive arguments are not read as a record", () => {
    expect(subAgentToolLabel("manage-agents", [{ action: "list" }])).toBeUndefined();
    expect(subAgentToolLabel("spawn-agent", ["background"])).toBeUndefined();
    expect(subAgentToolLabel("spawn-agents", { agents: [["background"], null, "x"] })).toBeUndefined();
  });
  test("the delegation tool names are the framework's", () => {
    expect([MANAGE_AGENTS_TOOL, SPAWN_AGENT_TOOL, SPAWN_AGENTS_TOOL]).toEqual(["manage-agents", "spawn-agent", "spawn-agents"]);
  });
  test("other tools are untouched", () => {
    expect(subAgentToolLabel("web-search", { background: true, action: "list" })).toBeUndefined();
  });
});
