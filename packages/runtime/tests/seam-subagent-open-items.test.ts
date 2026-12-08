// Run: bun run repo test packages/runtime/tests/seam-subagent-open-items.test.ts
//
// Pins two sub-agent seams (zero tokens, no model):
// (1) a child's checkpoint never reaches the parent's controller: the parent's
//     durable wiring turns its last noted state into the parent's resume
//     snapshot, so a forwarded child snapshot would overwrite it;
// (2) strict-ceiling reservations: concurrent children draw from one per-run pool.
//
// Red-on-cut: (1) restore `parent?.noteCheckpoint?.(...)` in makeChildController
// and "does not reach the parent" fails; (2) drop the `pool.outstanding += given`
// in resolveChildBudget and "two parallel spawns" fails; drop the release
// finalizer and "a finished child releases" fails.
import { describe, expect, it } from "bun:test";
import { Effect, Exit, Scope } from "effect";
import { rootContext, type RunControllerLike } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { addRunSpend } from "@reactive-agents/reasoning";
import { armRunBudget } from "../src/engine/run-budget-arm.js";
import { makeChildController } from "../src/builder/build-effect/child-run.js";
import { RunController } from "../src/run-controller.js";
import { childBudgetDecision, resolveChildBudget } from "../src/builder/build-effect/sub-agent-strict-budget.js";

describe("makeChildController: checkpoints", () => {
  it("a child iteration's checkpoint does not reach the parent's noteCheckpoint or inspect()", () => {
    const parentOwn = new RunController(new AbortController());
    const parentNotes: Array<{ iteration: number; snapshot: string }> = [];
    const parent: RunControllerLike = {
      drainSteering: () => parentOwn.drainSteering(),
      checkpoint: () => parentOwn.checkpoint(),
      signal: parentOwn.signal,
      noteCheckpoint: (snapshot, iteration) => {
        parentNotes.push({ iteration, snapshot: snapshot() });
        parentOwn.noteCheckpoint(snapshot, iteration);
      },
    };
    const parentState = JSON.stringify({ state: { steps: [], messages: [], meta: {} } });
    parent.noteCheckpoint?.(() => parentState, 2);

    const { own, controller } = makeChildController(parent);
    controller.noteCheckpoint?.(() => JSON.stringify({ state: { steps: [1], messages: [], meta: {} } }), 7);

    expect(parentNotes).toEqual([{ iteration: 2, snapshot: parentState }]);
    expect(parentOwn.inspect()?.iteration).toBe(2);
    // The child's own controller still records it (live inspection of the child).
    expect(own.inspect()?.iteration).toBe(7);
  });
});

const LIMITS = { costLimit: 1, strict: true } as const;

/** Run `body` as a strict-ceiling run: a run scope plus an armed meter. */
const inStrictRun = <A>(body: Effect.Effect<A, never, never>, limits = LIMITS) =>
  Effect.runPromise(
    withRunScope(rootContext("t", "parent"))(armRunBudget(() => body, limits)({ id: "t" })),
  );

describe("strict ceiling: concurrent children share one reservation pool", () => {
  it("two parallel spawns cannot together exceed the ceiling", async () => {
    const [a, b] = await inStrictRun(
      Effect.gen(function* () {
        const s1 = yield* Scope.make();
        const s2 = yield* Scope.make();
        const first = yield* resolveChildBudget(LIMITS).pipe(Scope.extend(s1));
        const second = yield* resolveChildBudget(LIMITS).pipe(Scope.extend(s2));
        return [first, second] as const;
      }),
    );
    expect(a.budgetLimits?.costLimit).toBe(1);
    expect(b.budgetLimits).toBeUndefined();
    expect(b.refusal).toContain("set aside for running sub-agents");
  });

  it("a finished child releases its unused share (its actual spend is folded)", async () => {
    const out = await inStrictRun(
      Effect.gen(function* () {
        const s1 = yield* Scope.make();
        const first = yield* resolveChildBudget(LIMITS).pipe(Scope.extend(s1));
        yield* addRunSpend({ tokens: 10, cost: 0.3 }); // the child's spend, folded before its scope closes
        yield* Scope.close(s1, Exit.void);
        const second = yield* Effect.scoped(resolveChildBudget(LIMITS));
        return { first, second };
      }),
    );
    expect(out.first.budgetLimits?.costLimit).toBe(1);
    expect(out.second.budgetLimits?.costLimit).toBeCloseTo(0.7, 6);
  });

  it("a half-share reservation leaves the other half for a second child", async () => {
    const [a, b, c] = await inStrictRun(
      Effect.gen(function* () {
        const s = yield* Scope.make();
        // Two children of a batch of 2, then a third spawn: nothing left.
        const x = yield* resolveChildBudget(LIMITS, 2).pipe(Scope.extend(s));
        const y = yield* resolveChildBudget(LIMITS, 2).pipe(Scope.extend(s));
        const z = yield* resolveChildBudget(LIMITS).pipe(Scope.extend(s));
        return [x, y, z] as const;
      }),
    );
    expect(a.budgetLimits?.costLimit).toBe(0.5);
    expect(b.budgetLimits?.costLimit).toBe(0.5);
    expect(c.refusal).toBeDefined();
  });

  it("a grandchild's pool is its own: a child run does not see the parent's reservations", async () => {
    // The pool is a per-run-scope cell; a fresh run scope starts empty.
    const out = await inStrictRun(Effect.scoped(resolveChildBudget(LIMITS)));
    const again = await inStrictRun(Effect.scoped(resolveChildBudget(LIMITS)));
    expect(out.budgetLimits?.costLimit).toBe(1);
    expect(again.budgetLimits?.costLimit).toBe(1);
  });

  it("with nothing reserved the decision is the unchanged remainder split", () => {
    expect(childBudgetDecision(LIMITS, 0.25, 1, 0)).toEqual({ budgetLimits: { costLimit: 0.75, strict: true } });
    expect(childBudgetDecision(LIMITS, 0, 3, 0).budgetLimits?.costLimit).toBe(0.333333);
  });
});
