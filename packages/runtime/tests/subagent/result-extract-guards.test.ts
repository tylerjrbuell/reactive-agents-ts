// Run: bun run repo test packages/runtime/tests/subagent/result-extract-guards.test.ts
//
// sub-agent-result-extract.ts reads a child's engine result defensively: an
// absent `metadata` or a drifted shape degrades to "no information", never to a
// throw. Zero tokens, pure functions.
//
// Red-on-cut: read `result.metadata` through a cast again (`(result.metadata as {...}).runLedger`)
// and the undefined-metadata cases throw a TypeError; drop the `ledger.every(isLedgerEntry)`
// check and the malformed-ledger cases return the bad array.
import { describe, expect, it } from "bun:test";
import type { TaskResult } from "@reactive-agents/core";
import {
  childCompletionEnvelope,
  extractChildRunLedger,
  extractDelegatedToolsUsed,
} from "../../src/builder/build-effect/sub-agent-result-extract.js";

describe("extractDelegatedToolsUsed", () => {
  it("undefined metadata, or metadata without reasoningSteps: no tools", () => {
    expect(extractDelegatedToolsUsed({})).toEqual([]);
    expect(extractDelegatedToolsUsed({ metadata: undefined })).toEqual([]);
    expect(extractDelegatedToolsUsed({ metadata: null })).toEqual([]);
    expect(extractDelegatedToolsUsed({ metadata: { reasoningSteps: "nope" } })).toEqual([]);
  });

  it("reads successful non-meta tools; a failed observation drops its action", () => {
    const out = extractDelegatedToolsUsed({
      metadata: {
        reasoningSteps: [
          { type: "action", metadata: { toolUsed: "file-read" } },
          { type: "observation", metadata: { observationResult: { success: true } } },
          { type: "action", metadata: { toolUsed: "http-get" } },
          { type: "observation", metadata: { observationResult: { success: false } } },
          { type: "action", metadata: { toolUsed: "final-answer" } },
        ],
      },
    });
    expect(out).toEqual(["file-read"]);
  });

  it("a non-object step is skipped, not a throw", () => {
    expect(extractDelegatedToolsUsed({ metadata: { reasoningSteps: [null, 3, { type: "action", metadata: { toolUsed: "grep" } }] } })).toEqual(["grep"]);
  });
});

describe("extractChildRunLedger", () => {
  const entry = { seq: 0, kind: "tool-invocation" };

  it("undefined metadata or no ledger: undefined", () => {
    expect(extractChildRunLedger({})).toBeUndefined();
    expect(extractChildRunLedger({ metadata: undefined })).toBeUndefined();
    expect(extractChildRunLedger({ metadata: {} })).toBeUndefined();
  });

  it("a well-formed ledger passes through", () => {
    const ledger = [entry, { seq: 1, kind: "verdict" }];
    const out: unknown = extractChildRunLedger({ metadata: { runLedger: ledger } });
    expect(out).toEqual(ledger);
  });

  it("malformed ledgers (not an array, junk element, unknown kind, missing seq) degrade to undefined", () => {
    const of = (runLedger: unknown) => extractChildRunLedger({ metadata: { runLedger } });
    expect(of("ledger")).toBeUndefined();
    expect(of({ 0: entry, length: 1 })).toBeUndefined();
    expect(of([entry, null])).toBeUndefined();
    expect(of([entry, "x"])).toBeUndefined();
    expect(of([{ seq: 1, kind: "not-a-kind" }])).toBeUndefined();
    expect(of([{ kind: "claim" }])).toBeUndefined();
  });
});

describe("childCompletionEnvelope", () => {
  it("a result with no metadata degrades to the success bit alone", () => {
    const bare = (success: boolean): TaskResult => Object.assign(Object.create(null), { success });
    expect(childCompletionEnvelope(bare(true)).completionStatus).toBe("completed");
    expect(childCompletionEnvelope(bare(false)).completionStatus).toBe("failed");
  });
});
