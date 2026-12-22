import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { InMemoryRunStoreLive, makeInMemoryRunStore } from "../../src/services/in-memory-run-store.js";
import { RunStoreLive } from "../../src/services/run-store.js";
import { runRunStoreContract } from "../../src/testing/run-store-contract.js";

// Each build opens a fresh database / empty store, so every contract test starts clean.
runRunStoreContract("sqlite :memory:", () => RunStoreLive(":memory:"));
runRunStoreContract("in-memory", () => InMemoryRunStoreLive);

describe("in-memory RunStore specifics", () => {
  it("shares nothing between two stores", async () => {
    const store = makeInMemoryRunStore();
    const other = makeInMemoryRunStore();
    await Effect.runPromise(store.createRun({ runId: "r1", agentId: "a", task: "t", configHash: "h" }));
    expect(await Effect.runPromise(other.getRun("r1"))).toBeUndefined();
  });

  it("prune deletes completed runs older than maxAgeDays by the injected clock", async () => {
    let clock = 1_000_000;
    const store = makeInMemoryRunStore({ now: () => clock });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* store.createRun({ runId: "old", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("old", "completed");
        clock += 10 * 86_400_000;
        yield* store.createRun({ runId: "fresh", agentId: "a", task: "t", configHash: "h" });
        yield* store.setStatus("fresh", "completed");
        const result = yield* store.prune({ keepCompleted: 0, maxAgeDays: 5 });
        expect(result).toEqual({ runsDeleted: 1, runsCompacted: 0 });
        expect(yield* store.getRun("old")).toBeUndefined();
        expect(yield* store.getRun("fresh")).toBeDefined();
      }),
    );
  });
});
