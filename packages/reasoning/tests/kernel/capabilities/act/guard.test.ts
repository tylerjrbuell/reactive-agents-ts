import { describe, it, expect } from "bun:test";
import { repetitionGuard } from "../../../../src/kernel/capabilities/act/guard.js";
import type { KernelState, KernelInput } from "../../../../src/kernel/state/kernel-state.js";
import { withEvidence } from "../../tool-evidence-fixture.js";

function makeState(overrides: Partial<KernelState> = {}): KernelState {
  return withEvidence({
    iteration: 3, steps: [], meta: {}, taskId: "t1",
    ...overrides,
  } as KernelState);
}

const tc = { name: "web-search", arguments: { query: "season 1 episodes" } } as any;
const input = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;

// Each prior call returned the same results: since 2026-11-18 a call count alone
// no longer blocks distinct queries, so the stall pin needs a tool that stopped
// yielding (the case an exhausted stall is about).
function stateWithPriorCalls(n: number, stallCount: number): KernelState {
  const steps = Array.from({ length: n }, (_, i) => [
    { type: "action", metadata: { toolCall: { name: "web-search", arguments: { query: `q${i}` } } } },
    { type: "observation", content: "1. Same page - https://example.com", metadata: { observationResult: { success: true } } },
  ]).flat();
  return makeState({
    steps: steps as any,
    meta: { assessment: { requirementProgress: new Map([["answer", { stallCount }]]) } } as any,
  });
}

describe("repetitionGuard — stall-aware ceiling (FM-16 layer D-guard)", () => {
  it("does not block while stallCount is below the escalation-exhausted threshold", () => {
    const outcome = repetitionGuard(tc, stateWithPriorCalls(4, 1), input);
    expect(outcome.pass).toBe(true);
  });

  it("blocks with a requirement-naming nudge once stallCount exceeds the threshold", () => {
    const outcome = repetitionGuard(tc, stateWithPriorCalls(4, 5), input);
    expect(outcome.pass).toBe(false);
    if (!outcome.pass) {
      expect(outcome.observation).toContain("answer");
      expect(outcome.observation).not.toBe("⚠️ You have already called web-search 4 times. Stop repeating this tool. Use final-answer to respond now.");
    }
  });
});

describe("repetitionGuard — distinct-target carve-out (2026-08-15 rw-7 finding)", () => {
  function stateWithFileWrites(paths: string[]): KernelState {
    const steps = paths.map((path) => ({
      type: "action",
      metadata: { toolCall: { name: "file-write", arguments: { path, content: "x" } } },
    }));
    return makeState({ steps: steps as any, meta: {} as any });
  }

  it("does not block a 3rd file-write call when it targets a NEW path (multi-file edit task)", () => {
    const fwInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
    const thirdCall = { name: "file-write", arguments: { path: "/tmp/pipeline.ts", content: "fixed" } } as any;
    const outcome = repetitionGuard(thirdCall, stateWithFileWrites(["/tmp/validator.ts", "/tmp/processor.ts"]), fwInput);
    expect(outcome.pass).toBe(true);
  });

  it("still blocks a 3rd file-write call when it re-targets an ALREADY-written path (genuine repetition)", () => {
    const fwInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
    const thirdCall = { name: "file-write", arguments: { path: "/tmp/validator.ts", content: "retry" } } as any;
    const outcome = repetitionGuard(thirdCall, stateWithFileWrites(["/tmp/validator.ts", "/tmp/processor.ts"]), fwInput);
    expect(outcome.pass).toBe(false);
  });
});

// F5 (mechanism audit 2026-12-02, item 3; c8 run 01M8V79VPYMZQFK1YSK1282VHX):
// identical rewrites of out-1..out-5 were refused with "You have already called
// file-write 6 times. Stop repeating this tool." The count was six writes to six
// files; the refusal named no target and told the model to stop a tool whose
// unused targets still run. The refusal names the repeated target, its own
// count and the step where these exact arguments ran, and carries the count
// rule's inputs as trace data.
describe("repetitionGuard — a refused repeat names what was repeated (F5)", () => {
  const fwInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
  const writes = (n: number) =>
    Array.from({ length: n }, (_, i) => [
      { type: "action", metadata: { toolCall: { name: "file-write", arguments: { path: `out-${i + 1}.txt`, content: `${i}` } } } },
      { type: "observation", content: "written", metadata: { observationResult: { success: true } } },
    ]).flat();

  it("an identical rewrite of out-1.txt after six writes names out-1.txt, its count and the step", () => {
    const rewrite = { name: "file-write", arguments: { path: "out-1.txt", content: "0" } } as any;
    const outcome = repetitionGuard(rewrite, makeState({ steps: writes(6) as any }), fwInput);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    // The leading count sentence keeps its shape: trace attribution parses it.
    expect(outcome.observation).toStartWith("⚠️ You have already called file-write 6 times.");
    expect(outcome.observation).toContain("1 of them were on out-1.txt, with these exact arguments at step 1.");
    expect(outcome.observation).toContain("a file-write call on a target it has not used yet still runs");
    expect(outcome.observation).not.toContain("Stop repeating this tool");
    expect(outcome.detail).toMatchObject({ priorCalls: 6, threshold: 2, target: "out-1.txt", targetCalls: 1, identicalStep: 1 });
  });

  it("a changed rewrite names the target and its count, with no identical step", () => {
    const rewrite = { name: "file-write", arguments: { path: "out-2.txt", content: "new" } } as any;
    const outcome = repetitionGuard(rewrite, makeState({ steps: writes(6) as any }), fwInput);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.observation).toContain("1 of them were on out-2.txt. Stop repeating this call;");
    expect(outcome.detail).toMatchObject({ target: "out-2.txt", targetCalls: 1 });
    expect(outcome.detail).not.toHaveProperty("identicalStep");
  });
});

describe("repetitionGuard — file-edit distinct-target keys on path+oldText (final-review I-1)", () => {
  function stateWithFileEdits(edits: Array<{ path: string; oldText: string }>): KernelState {
    const steps = edits.map(({ path, oldText }) => ({
      type: "action",
      metadata: { toolCall: { name: "file-edit", arguments: { path, oldText, newText: "x" } } },
    }));
    return makeState({ steps: steps as any, meta: {} as any });
  }

  it("does not block a 3rd+ file-edit to the SAME file when oldText differs (canonical multi-edit use case)", () => {
    const feInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
    const thirdCall = { name: "file-edit", arguments: { path: "./big.ts", oldText: "region-3", newText: "x" } } as any;
    const outcome = repetitionGuard(
      thirdCall,
      stateWithFileEdits([
        { path: "./big.ts", oldText: "region-1" },
        { path: "./big.ts", oldText: "region-2" },
      ]),
      feInput,
    );
    expect(outcome.pass).toBe(true);
  });

  it("still blocks a 3rd+ file-edit when path AND oldText both repeat (genuine unproductive repeat)", () => {
    const feInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
    const thirdCall = { name: "file-edit", arguments: { path: "./big.ts", oldText: "region-1", newText: "x" } } as any;
    const outcome = repetitionGuard(
      thirdCall,
      stateWithFileEdits([
        { path: "./big.ts", oldText: "region-1" },
        { path: "./big.ts", oldText: "region-1" },
      ]),
      feInput,
    );
    expect(outcome.pass).toBe(false);
  });
});

describe("repetitionGuard — repetition is identical canonical arguments (plan 1 Task 6)", () => {
  const rgInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
  const lookupState = (argsList: Array<Record<string, unknown>>): KernelState =>
    makeState({
      steps: argsList.map((args) => ({
        type: "action",
        metadata: { toolCall: { name: "inventory_lookup", arguments: args } },
      })) as any,
      meta: {} as any,
    });
  const call = (args: Record<string, unknown>) => ({ name: "inventory_lookup", arguments: args }) as any;

  it("runs 5 calls to a user tool with 5 distinct sku values (no recognised target key)", () => {
    const prior: Array<Record<string, unknown>> = [];
    for (const sku of ["C100", "C200", "C300", "C400", "C500"]) {
      expect(repetitionGuard(call({ sku }), lookupState(prior), rgInput).pass).toBe(true);
      prior.push({ sku });
    }
  });

  it("still trips on the 3rd identical call", () => {
    const prior = [{ sku: "C100" }, { sku: "C100" }];
    expect(repetitionGuard(call({ sku: "C100" }), lookupState(prior), rgInput).pass).toBe(false);
  });

  it("key order and whitespace do not make two calls distinct", () => {
    const prior = [{ sku: "C1  00", region: "eu" }, { region: "eu", sku: " C1 00 " }];
    expect(repetitionGuard(call({ region: "eu", sku: "C1 00" }), lookupState(prior), rgInput).pass).toBe(false);
  });

  it("nested argument differences are distinct", () => {
    const prior = [{ f: { a: 1 } }, { f: { a: 2 } }];
    expect(repetitionGuard(call({ f: { a: 3 } }), lookupState(prior), rgInput).pass).toBe(true);
  });
});

describe("repetitionGuard — distinct args with identical results is still repetition", () => {
  const rgInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
  const stateWith = (calls: Array<{ args: Record<string, unknown>; result: string }>): KernelState =>
    makeState({
      steps: calls.flatMap(({ args, result }) => [
        { type: "action", metadata: { toolCall: { name: "inventory_lookup", arguments: args } } },
        { type: "observation", content: result, metadata: { observationResult: { success: true } } },
      ]) as any,
      meta: {} as any,
    });
  const call = (args: Record<string, unknown>) => ({ name: "inventory_lookup", arguments: args }) as any;

  it("trips when the model varies a no-op arg and the result never changes", () => {
    const prior = [1, 2, 3].map((attempt) => ({ args: { q: "status", attempt }, result: "pending" }));
    expect(repetitionGuard(call({ q: "status", attempt: 4 }), stateWith(prior), rgInput).pass).toBe(false);
  });

  it("passes when distinct args yield distinct results", () => {
    const prior = ["a", "b", "c"].map((sku) => ({ args: { sku }, result: `row-${sku}` }));
    expect(repetitionGuard(call({ sku: "d" }), stateWith(prior), rgInput).pass).toBe(true);
  });
});

