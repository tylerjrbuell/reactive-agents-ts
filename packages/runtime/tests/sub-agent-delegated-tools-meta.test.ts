// Run: bun run repo test packages/runtime/tests/sub-agent-delegated-tools-meta.test.ts
//
// Pin: "did the child do real work" uses the core META_TOOLS set. A child whose
// only successful tool calls were harness meta tools (todo, activate-skill,
// discover-tools, checkpoint) did no real work; a domain tool still counts.
import { describe, expect, it } from "bun:test";
import { extractDelegatedToolsUsed } from "../src/builder/build-effect/sub-agent-result-extract.js";

const resultWithCalls = (tools: readonly string[]): { readonly metadata: unknown } => {
  const reasoningSteps = tools.flatMap((toolUsed) => [
    { type: "action", content: `${toolUsed}({})`, metadata: { toolUsed } },
    { type: "observation", content: "ok", metadata: { observationResult: { success: true } } },
  ]);
  return { metadata: { reasoningSteps } };
};

describe("extractDelegatedToolsUsed excludes core META_TOOLS", () => {
  it("a todo-only child did no real work", () => {
    expect(extractDelegatedToolsUsed(resultWithCalls(["todo"]))).toEqual([]);
  });

  it("activate-skill, discover-tools and checkpoint are not real work either", () => {
    expect(
      extractDelegatedToolsUsed(resultWithCalls(["activate-skill", "discover-tools", "checkpoint", "final-answer"])),
    ).toEqual([]);
  });

  it("a domain tool alongside todo still counts", () => {
    expect(extractDelegatedToolsUsed(resultWithCalls(["todo", "file-read"]))).toEqual(["file-read"]);
  });
});
