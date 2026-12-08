import { describe, expect, test } from "bun:test";
import { subAgentToolLabel } from "./tool-call-label.js";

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
  test("other tools are untouched", () => {
    expect(subAgentToolLabel("web-search", { background: true, action: "list" })).toBeUndefined();
  });
});
