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

describe("repetitionGuard — distinct targets and edits are never blocked", () => {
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

  it("blocks an exact repeat of a file-write (same path + same content)", () => {
    const fwInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
    const repeatCall = { name: "file-write", arguments: { path: "/tmp/validator.ts", content: "x" } } as any;
    const outcome = repetitionGuard(repeatCall, stateWithFileWrites(["/tmp/validator.ts", "/tmp/processor.ts"]), fwInput);
    expect(outcome.pass).toBe(false);
  });

  it("allows rewriting a file with DIFFERENT content", () => {
    const fwInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
    const updatedCall = { name: "file-write", arguments: { path: "/tmp/validator.ts", content: "updated" } } as any;
    const outcome = repetitionGuard(updatedCall, stateWithFileWrites(["/tmp/validator.ts", "/tmp/processor.ts"]), fwInput);
    expect(outcome.pass).toBe(true);
  });
});

describe("repetitionGuard — refused exact repeat names counts and step", () => {
  const fwInput = { requiredToolQuantities: {}, nextMovesPlanning: { maxBatchSize: 4 } } as KernelInput;
  const writes = (n: number) =>
    Array.from({ length: n }, (_, i) => [
      { type: "action", metadata: { toolCall: { name: "file-write", arguments: { path: `out-${i + 1}.txt`, content: `${i}` } } } },
      { type: "observation", content: "written", metadata: { observationResult: { success: true } } },
    ]).flat();

  it("an identical rewrite of out-1.txt after six writes names the prior count and identical step", () => {
    const rewrite = { name: "file-write", arguments: { path: "out-1.txt", content: "0" } } as any;
    const outcome = repetitionGuard(rewrite, makeState({ steps: writes(6) as any }), fwInput);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.observation).toStartWith("⚠️ You have already called file-write 6 times.");
    expect(outcome.observation).toContain("step 1");
    expect(outcome.observation).toContain("different arguments still runs");
    expect(outcome.detail).toMatchObject({ priorCalls: 6, identicalCalls: 1, identicalStep: 1 });
  });
});

describe("repetitionGuard — file-edit multi-region edits are never blocked", () => {
  function stateWithFileEdits(edits: Array<{ path: string; oldText: string }>): KernelState {
    const steps = edits.map(({ path, oldText }) => ({
      type: "action",
      metadata: { toolCall: { name: "file-edit", arguments: { path, oldText, newText: "x" } } },
    }));
    return makeState({ steps: steps as any, meta: {} as any });
  }

  it("does not block a 3rd+ file-edit to the SAME file when oldText differs", () => {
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

  it("blocks an identical file-edit repeat (same path, oldText, newText)", () => {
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

describe("repetitionGuard — canonical exact-(tool, canonicalArgs) matching", () => {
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

  it("runs 5 calls to a user tool with 5 distinct sku values", () => {
    const prior: Array<Record<string, unknown>> = [];
    for (const sku of ["C100", "C200", "C300", "C400", "C500"]) {
      expect(repetitionGuard(call({ sku }), lookupState(prior), rgInput).pass).toBe(true);
      prior.push({ sku });
    }
  });

  it("trips on an identical repeat", () => {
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
