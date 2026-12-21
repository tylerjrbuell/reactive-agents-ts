import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  MANAGE_AGENTS_TOOL,
  SPAWN_AGENT_TOOL,
  SPAWN_AGENTS_TOOL,
  runningToolLabel,
  subAgentToolLabel,
} from "./tool-call-label.js";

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

describe("runningToolLabel", () => {
  test("uses subAgentToolLabel for delegation tools when available", () => {
    expect(runningToolLabel("manage-agents", { action: "steer", id: "w-1" })).toBe(
      "manage-agents · steer w-1",
    );
    expect(runningToolLabel("spawn-agent", { task: "Research ETH", background: true })).toBe(
      "spawn-agent · background",
    );
  });

  test("formats non-delegation and foreground spawn args via loopArgs without raw JSON braces", () => {
    const label = runningToolLabel("spawn-agent", {
      task: "You are a crypto market researcher",
    });
    expect(label).toContain('task="You are a crypto market researcher"');
    expect(label.startsWith("{")).toBe(false);

    const searchLabel = runningToolLabel("web-search", { query: "bitcoin price" });
    expect(searchLabel).toBe('query="bitcoin price"');
  });

  test("ChatTranscript uses runningToolLabel instead of previewArgs for running tool pills", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "components/ChatTranscript.svelte"),
      "utf8",
    );
    expect(src).toContain("runningToolLabel(");
    expect(src).not.toContain("previewArgs(");
  });
});
