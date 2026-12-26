// Run: bun run repo test packages/runtime/tests/approval-batch-siblings-durable.test.ts
//
// One model turn makes several tool calls and one of them needs approval. On a
// real run store, the other calls of that turn are neither lost nor run twice,
// however often the run checkpoints. Real agents, scripted provider, zero tokens.
//
// The kernel half (which calls run, which are held) is pinned in reasoning's
// approval-batch-siblings.test.ts. This file pins the runtime half: the paused
// state the kernel hands over is the one a decision restores.
//
//   - `checkpointEvery` above 1 skips checkpoints by their number, and the paused
//     one was skipped like any other. The decision then restored a state from
//     before the pause, or found no checkpoint at all. Only `runStream()` reads
//     `checkpointEvery`; `run()` and every resumed leg checkpoint each iteration.
//   - `run()` returned a paused run without waiting for its checkpoint write.
//
// RED-ON-CUT:
//  - run-controller.ts `flush`: drop the write of the skipped checkpoint and the
//    runStream cases go red wherever the paused checkpoint's number is not a
//    multiple of `checkpointEvery`. The loop stop case goes red with them.
//  - agent/run-durable.ts: drop `durable.flush()` before a pause is persisted and
//    the slow store cases go red.
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { deserializeKernelState } from "@reactive-agents/reasoning";
import { ReactiveAgentBuilder } from "../src/builder.js";
import { installDurableCheckpointing, RunController } from "../src/run-controller.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";
import { RunStoreService, type RunStore } from "../src/services/run-store.js";
import { runStoreLayerFor } from "../src/services/run-store-layer.js";

const TASK = "Do the listed things.";
const TOOLS = ["free-a", "free-b", "gated-1", "gated-2"] as const;
const ANSWER: TestTurn = { text: "FINAL ANSWER: finished after the decision." };

const batch = (...names: string[]): TestTurn => ({
  toolCalls: names.map((name) => ({ id: `id-${name}`, name, args: { input: name } })),
});
const ASK: TestTurn = {
  toolCall: { name: "request_user_input", args: { kind: "choice", prompt: "Which?", schema: { options: ["red", "blue"] } } },
};

interface Setup {
  readonly dir: string;
  readonly every: number;
  readonly store?: RunStore;
  /** Tool names in the order their handlers ran, over every leg. */
  readonly ran: string[];
}

const build = (setup: Setup, script: readonly TestTurn[]) =>
  new ReactiveAgentBuilder()
    .withName("batch-siblings-durable")
    .withProvider("test")
    .withSystemPrompt("You are precise.")
    .withTestScenario([...script])
    .withTools({
      tools: TOOLS.map((name) => ({
        definition: {
          name,
          description: `Does ${name}.`,
          parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
          riskLevel: "low" as const,
          timeoutMs: 5_000,
          requiresApproval: false,
          source: "function" as const,
        },
        handler: () => Effect.sync(() => { setup.ran.push(name); return `${name} done`; }),
      })),
    })
    .withReasoning()
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(8)
    .withDurableRuns({
      dir: setup.dir,
      checkpointEvery: setup.every,
      ...(setup.store !== undefined ? { store: setup.store } : {}),
    })
    .withApprovalPolicy({ tools: ["gated-1", "gated-2"], mode: "detach" })
    .withUserInteraction()
    .build();

type Agent = Awaited<ReturnType<typeof build>>;

const withAgent = async (
  options: { readonly every: number; readonly script: readonly TestTurn[]; readonly store?: RunStore },
  body: (agent: Agent, setup: Setup) => Promise<void>,
): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "ra-batch-siblings-"));
  try {
    const setup: Setup = { dir, every: options.every, ran: [], ...(options.store !== undefined ? { store: options.store } : {}) };
    const agent = await build(setup, options.script);
    try {
      await body(agent, setup);
    } finally {
      await agent.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** What a first leg ends with, from `run()`'s result or `runStream()`'s last event. */
const START = {
  run: async (agent: Agent) => agent.run(TASK),
  runStream: async (agent: Agent) => {
    for await (const event of agent.runStream(TASK)) {
      if (event._tag === "StreamCompleted") return event;
      if (event._tag === "StreamError") throw new TypeError(event.cause);
    }
    throw new TypeError("the stream ended without StreamCompleted");
  },
} as const;
const ENTRIES = ["run", "runStream"] as const;

const latestState = async (setup: Setup, runId: string) => {
  const checkpoint = await Effect.runPromise(
    Effect.flatMap(RunStoreService, (store) => store.latestCheckpoint(runId)).pipe(
      Effect.provide(
        runStoreLayerFor({ dbPath: join(setup.dir, "runs.db"), ...(setup.store !== undefined ? { store: setup.store } : {}) }),
      ),
    ),
  );
  return checkpoint === undefined ? undefined : deserializeKernelState(checkpoint.stateJson);
};

type Leg = Pick<Awaited<ReturnType<Agent["run"]>>, "status" | "pendingApproval">;

/**
 * The leg paused for `gated`, and the store's newest checkpoint is that paused
 * state: the same gate, with `gated` and the calls held behind it. Returns the ids.
 */
const expectPausedOn = async (setup: Setup, leg: Leg, gated: string, held: readonly string[]) => {
  expect(leg.status).toBe("awaiting-approval");
  expect(leg.pendingApproval).toMatchObject({ toolName: gated, args: { input: gated } });
  const { runId, gateId } = leg.pendingApproval!;
  const stored = await latestState(setup, runId);
  expect(stored?.meta.awaitingApprovalFor?.gateId).toBe(gateId);
  expect(stored?.meta.pendingNativeToolCalls?.map((c) => c.name)).toEqual([gated, ...held]);
  return { runId, gateId };
};

for (const entry of ENTRIES) {
  for (const every of [1, 2, 3]) {
    describe(`${entry}(), checkpointEvery ${every}: a paused batch keeps its other calls`, () => {
      for (const decision of ["approve", "deny"] as const) {
        it(`[free-a, gated-1, free-b], ${decision}`, async () => {
          await withAgent({ every, script: [batch("free-a", "gated-1", "free-b"), ANSWER] }, async (agent, setup) => {
            const { runId } = await expectPausedOn(setup, await START[entry](agent), "gated-1", ["free-b"]);
            expect(setup.ran).toEqual(["free-a"]);

            const done = decision === "approve" ? await agent.approveRun(runId) : await agent.denyRun(runId, "no");
            expect(setup.ran).toEqual(decision === "approve" ? ["free-a", "gated-1", "free-b"] : ["free-a", "free-b"]);
            expect(done.status).not.toBe("awaiting-approval");
            expect(done.output).toContain("finished after the decision");
          });
        }, 30_000);

        it(`[gated-1, free-a, gated-2], ${decision} the first, then approve the second`, async () => {
          await withAgent({ every, script: [batch("gated-1", "free-a", "gated-2"), ANSWER] }, async (agent, setup) => {
            const first = await expectPausedOn(setup, await START[entry](agent), "gated-1", ["free-a", "gated-2"]);
            expect(setup.ran).toEqual([]);

            const again = decision === "approve" ? await agent.approveRun(first.runId) : await agent.denyRun(first.runId, "no");
            const second = await expectPausedOn(setup, again, "gated-2", []);
            expect(second.runId).toBe(first.runId);
            expect(second.gateId).not.toBe(first.gateId);
            const sofar = decision === "approve" ? ["gated-1", "free-a"] : ["free-a"];
            expect(setup.ran).toEqual(sofar);

            const done = await agent.approveRun(second.runId);
            expect(setup.ran).toEqual([...sofar, "gated-2"]);
            expect(done.status).not.toBe("awaiting-approval");
            expect(done.output).toContain("finished after the decision");
          });
        }, 30_000);
      }

      it("a run paused on a question restores the state that asked it", async () => {
        await withAgent({ every, script: [ASK, { match: "blue", text: "FINAL ANSWER: you picked blue" }, ANSWER] }, async (agent, setup) => {
          const asked = await START[entry](agent);
          expect(asked.status).toBe("awaiting-interaction");
          const { runId, interactionId } = asked.pendingInteraction!;
          expect((await latestState(setup, runId))?.meta.awaitingInteractionFor?.interactionId).toBe(interactionId);
          const done = await agent.respondToInteraction(runId, interactionId, "blue");
          expect(done.output).toContain("you picked blue");
        });
      }, 30_000);
    });
  }
}

/** An in-memory store that logs its checkpoint writes; each one takes `delayMs`. */
const recordingStore = (delayMs: number) => {
  const inner = makeInMemoryRunStore();
  const written: number[] = [];
  let open = 0;
  const openAtPause: number[] = [];
  const store: RunStore = {
    ...inner,
    putCheckpoint: (runId, iteration, stateJson) =>
      Effect.sync(() => { open += 1; }).pipe(
        Effect.zipRight(Effect.sleep(delayMs)),
        Effect.zipRight(inner.putCheckpoint(runId, iteration, stateJson)),
        Effect.zipRight(Effect.sync(() => { open -= 1; written.push(iteration); })),
      ),
    putApproval: (row) => Effect.sync(() => { openAtPause.push(open); }).pipe(Effect.zipRight(inner.putApproval(row))),
    putInteraction: (row) => Effect.sync(() => { openAtPause.push(open); }).pipe(Effect.zipRight(inner.putInteraction(row))),
  };
  return { store, written, openAtPause };
};

describe("the paused checkpoint is stored before the pause is announced", () => {
  for (const entry of ENTRIES) {
    it(`${entry}(), approval: a slow store has no open checkpoint write left`, async () => {
      const { store, openAtPause } = recordingStore(100);
      await withAgent({ every: 1, store, script: [batch("free-a", "gated-1", "free-b"), ANSWER] }, async (agent, setup) => {
        const { runId } = await expectPausedOn(setup, await START[entry](agent), "gated-1", ["free-b"]);
        expect(openAtPause).toEqual([0]);
        await agent.approveRun(runId);
        expect(setup.ran).toEqual(["free-a", "gated-1", "free-b"]);
      });
    }, 30_000);

    it(`${entry}(), question: a slow store has no open checkpoint write left`, async () => {
      const { store, openAtPause } = recordingStore(100);
      await withAgent({ every: 1, store, script: [ASK, ANSWER] }, async (agent) => {
        expect((await START[entry](agent)).status).toBe("awaiting-interaction");
        expect(openAtPause).toEqual([0]);
      });
    }, 30_000);
  }
});

describe("ordinary checkpoints stay throttled", () => {
  it("a completed runStream() with checkpointEvery 2 stores only every second checkpoint", async () => {
    const { store, written } = recordingStore(0);
    const again: TestTurn = { toolCall: { name: "free-a", args: { input: "again" } } };
    await withAgent({ every: 2, store, script: [batch("free-a"), batch("free-b"), again, ANSWER] }, async (agent, setup) => {
      const done = await START.runStream(agent);
      expect(done.success).toBe(true);
      expect(setup.ran).toEqual(["free-a", "free-b", "free-a"]);
      // Iterations 0 to 3 (a think and an act pass share a number): 1 and 3 are skipped, the last one included.
      expect([...new Set(written)]).toEqual([0, 2]);
    });
  }, 30_000);

  it("a loop stop keeps the kernel's final checkpoint, whatever its number", async () => {
    const { store } = recordingStore(0);
    await Effect.runPromise(store.createRun({ runId: "r", agentId: "a", task: "t", configHash: "h" }));
    const controller = new RunController(new AbortController());
    const durable = installDurableCheckpointing(controller, {
      runId: "r",
      runStoreLayer: runStoreLayerFor({ dbPath: "unused", store }),
      checkpointEvery: 2,
    });
    controller.onCheckpoint?.("pass 2", 2);
    controller.onCheckpoint?.("loop stopped", 3);
    await durable.interrupt("loop", "loop_graceful", {
      kind: "loop",
      reason: "loop_graceful",
      iteration: 2,
      toolsDone: [],
      unfinished: [],
    });
    expect((await Effect.runPromise(store.latestCheckpoint("r")))?.stateJson).toBe("loop stopped");
  });
});
