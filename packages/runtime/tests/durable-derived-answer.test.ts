// Run: bun run repo test packages/runtime/tests/durable-derived-answer.test.ts
//
// A durable run derived from another one (a fork, or a `resumeRun` with
// `newRun`) can be answered, and keeps what its record says about it. Real
// agents, real stores, scripted provider, zero tokens.
//
//   Defect 1: a run derived from a checkpoint taken at an open gate pauses there
//   again before its first pass, so it had no checkpoint of its own and the
//   answer failed with DurableRunNotFoundError.
//   Defect 2: an answer rewrites the run row, and the rewrite dropped the row's
//   lineage and owner.
//
// RED-ON-CUT (agent/run-durable.ts, engine/durable-resume.ts):
//  - drop `seedFirstCheckpoint`: every case that answers a derived run fails.
//  - keep the origin's task id in that checkpoint: both task id cases fail.
//  - drop the existing row's `keptFields`: the lineage and owner cases fail.
//  - drop `checkpointCap`: the iteration cap case fails.
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { deserializeKernelState } from "@reactive-agents/reasoning";
import { ReactiveAgents } from "../src/builder.js";
import type { AgentResult } from "../src/builder/agent-result.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";
import { RunStoreService, type RunRecord, type RunStore } from "../src/services/run-store.js";
import { runStoreLayerFor } from "../src/services/run-store-layer.js";

const TASK = "do the risky thing";
const DONE: TestTurn = { text: "FINAL ANSWER: all done" };
const GATED: readonly TestTurn[] = [{ toolCall: { name: "risky-tool", args: { input: "go" } } }, DONE];
const ASKING: readonly TestTurn[] = [
  { toolCall: { name: "request_user_input", args: { kind: "choice", prompt: "Which?", schema: { options: ["red", "blue"] } } } },
  { match: "blue", text: "FINAL ANSWER: you picked blue" },
  DONE,
];

interface Setup {
  readonly dir: string;
  readonly store?: RunStore;
  readonly ran: string[];
}

const build = (setup: Setup, script: readonly TestTurn[], maxIterations = 6) =>
  ReactiveAgents.create()
    .withName("derived-answer")
    .withProvider("test")
    .withSystemPrompt("You are precise.")
    .withTestScenario([...script])
    .withTools({
      tools: [
        {
          definition: {
            name: "risky-tool",
            description: "Mutates state, requires approval.",
            parameters: [{ name: "input", type: "string", description: "Input", required: true }],
            riskLevel: "low",
            timeoutMs: 5_000,
            requiresApproval: false,
            source: "function",
          },
          handler: (args: Record<string, unknown>) =>
            Effect.sync(() => {
              setup.ran.push(String(args["input"]));
              return "ran";
            }),
        },
      ],
    })
    .withReasoning()
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(maxIterations)
    .withDurableRuns({ dir: setup.dir, ...(setup.store !== undefined ? { store: setup.store } : {}) })
    .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
    .withUserInteraction()
    .build();

type Agent = Awaited<ReturnType<typeof build>>;

const withSetup = async (body: (setup: Setup) => Promise<void>, store?: RunStore): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "ra-derived-answer-"));
  try {
    await body({ dir, ran: [], ...(store !== undefined ? { store } : {}) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const withAgent = async <A>(agent: Agent, body: (agent: Agent) => Promise<A>): Promise<A> => {
  try {
    return await body(agent);
  } finally {
    await agent.dispose();
  }
};

const idOf = (result: AgentResult): string => {
  if (result.runId === undefined) throw new TypeError("the result names no run");
  return result.runId;
};

const rowOf = async (agent: Agent, runId: string): Promise<RunRecord> => {
  const row = (await agent.listRuns()).find((r) => r.runId === runId);
  if (row === undefined) throw new TypeError(`no row for ${runId}`);
  return row;
};

const inStore = <A>(setup: Setup, read: (store: RunStore) => Effect.Effect<A>): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(RunStoreService, read).pipe(
      Effect.provide(
        runStoreLayerFor({ dbPath: join(setup.dir, "runs.db"), ...(setup.store !== undefined ? { store: setup.store } : {}) }),
      ),
    ),
  );

const approvalIds = async (agent: Agent) => (await agent.listPendingApprovals()).map((p) => p.runId).sort();

const DERIVE = {
  fork: (agent: Agent, runId: string) => agent.fork(runId),
  newRun: (agent: Agent, runId: string) => agent.resumeRun(runId, { newRun: true }),
} as const;
const KINDS = ["fork", "newRun"] as const;

/** Pause a fresh run at its gate, derive a run from that step, and hand both ids over. */
const derivedAtGate = async (agent: Agent, kind: (typeof KINDS)[number]) => {
  const origin = await agent.run(TASK);
  expect(origin.status).toBe("awaiting-approval");
  const originId = idOf(origin);
  const derived = await DERIVE[kind](agent, originId);
  expect(derived.status).toBe("awaiting-approval");
  const derivedId = idOf(derived);
  expect(derivedId).not.toBe(originId);
  expect(await approvalIds(agent)).toEqual([originId, derivedId].sort());
  return { originId, derivedId };
};

const expectLineage = (kind: (typeof KINDS)[number], row: RunRecord, result: AgentResult, originId: string): void => {
  if (kind === "fork") {
    expect(row.forkedFrom).toBe(originId);
    expect(typeof row.forkedAtIteration).toBe("number");
    expect(row.continuedFrom).toBeUndefined();
    expect(result.receipt?.forkedFrom).toBe(originId);
  } else {
    expect(row.continuedFrom).toBe(originId);
    expect(row.forkedFrom).toBeUndefined();
    expect(result.continuedFrom).toBe(originId);
  }
};

describe("a run derived at an open approval gate", () => {
  for (const kind of KINDS) {
    it(`${kind}: approve runs the call once, keeps the lineage, and leaves the origin answerable`, async () => {
      await withSetup(async (setup) =>
        withAgent(await build(setup, GATED), async (agent) => {
          const { originId, derivedId } = await derivedAtGate(agent, kind);
          const before = await rowOf(agent, derivedId);
          const result = await agent.approveRun(derivedId);
          expect(result.success).toBe(true);
          expect(result.runId).toBe(derivedId);
          expect(setup.ran).toEqual(["go"]);
          const row = await rowOf(agent, derivedId);
          expect(row.status).toBe("completed");
          expectLineage(kind, row, result, originId);
          expect(row.forkedAtIteration).toBe(before.forkedAtIteration);

          expect((await rowOf(agent, originId)).status).toBe("awaiting-approval");
          expect(await approvalIds(agent)).toEqual([originId]);
          const own = await agent.approveRun(originId);
          expect(own.runId).toBe(originId);
          expect(own.continuedFrom).toBeUndefined();
          expect(setup.ran).toEqual(["go", "go"]);
          expect((await rowOf(agent, originId)).status).toBe("completed");
        }),
      );
    }, 45_000);

    it(`${kind}: deny never runs the call and keeps the lineage`, async () => {
      await withSetup(async (setup) =>
        withAgent(await build(setup, GATED), async (agent) => {
          const { originId, derivedId } = await derivedAtGate(agent, kind);
          const result = await agent.denyRun(derivedId, "no");
          expect(result.runId).toBe(derivedId);
          expect(result.status).toBeUndefined();
          expect(setup.ran).toEqual([]);
          expectLineage(kind, await rowOf(agent, derivedId), result, originId);
          expect(await approvalIds(agent)).toEqual([originId]);
        }),
      );
    }, 45_000);

    it(`${kind}: a fresh agent on the same store answers it`, async () => {
      await withSetup(async (setup) => {
        const { originId, derivedId } = await withAgent(await build(setup, GATED), (agent) => derivedAtGate(agent, kind));        await withAgent(await build(setup, [DONE]), async (agent) => {
          const result = await agent.approveRun(derivedId);
          expect(result.success).toBe(true);
          expect(setup.ran).toEqual(["go"]);
          expectLineage(kind, await rowOf(agent, derivedId), result, originId);
          await agent.approveRun(originId);
          expect(setup.ran).toEqual(["go", "go"]);
        });
      });
    }, 45_000);

    it(`${kind}: a question is answered the same way`, async () => {
      await withSetup(async (setup) =>
        withAgent(await build(setup, ASKING), async (agent) => {
          const origin = await agent.run(TASK);
          expect(origin.status).toBe("awaiting-interaction");
          const originId = idOf(origin);
          const derivedId = idOf(await DERIVE[kind](agent, originId));
          const asked = (await agent.listPendingInteractions()).find((p) => p.runId === derivedId);
          const result = await agent.respondToInteraction(derivedId, asked?.interactionId ?? "", "blue");
          expect(result.output).toContain("you picked blue");
          expectLineage(kind, await rowOf(agent, derivedId), result, originId);
          expect((await agent.listPendingInteractions()).map((p) => p.runId)).toEqual([originId]);
        }),
      );
    }, 45_000);
  }

  it("works on a supplied in-memory store", async () => {
    await withSetup(async (setup) =>
      withAgent(await build(setup, GATED), async (agent) => {
        const { originId, derivedId } = await derivedAtGate(agent, "fork");
        const result = await agent.approveRun(derivedId);
        expect(setup.ran).toEqual(["go"]);
        expectLineage("fork", await rowOf(agent, derivedId), result, originId);
      }), makeInMemoryRunStore());
  }, 45_000);

  it("a fork's first checkpoint is its own: its task id, none of the origin's spend", async () => {
    await withSetup(async (setup) =>
      withAgent(await build(setup, GATED), async (agent) => {
        const { originId, derivedId } = await derivedAtGate(agent, "fork");
        const stateOf = async (runId: string) => {
          const checkpoint = await inStore(setup, (store) => store.latestCheckpoint(runId));
          return deserializeKernelState(checkpoint?.stateJson ?? "");
        };
        expect((await stateOf(originId)).tokens).toBeGreaterThan(0);
        expect(await stateOf(derivedId)).toMatchObject({ taskId: derivedId, tokens: 0 });
      }),
    );
  }, 45_000);

  it("the answered fork runs under its own task id", async () => {
    await withSetup(async (setup) =>
      withAgent(await build(setup, GATED), async (agent) => {
        const { originId, derivedId } = await derivedAtGate(agent, "fork");
        const started: string[] = [];
        await agent.subscribe("AgentStarted", (e) => void started.push(e.taskId));
        const result = await agent.approveRun(derivedId);
        expect(result.taskId).toBe(derivedId);
        expect(started).toEqual([derivedId]);
        expect(derivedId).not.toBe(originId);
      }),
    );
  }, 45_000);

  it("the answered fork keeps the iterations it was given past the fork point", async () => {
    // The origin pauses on its second model call of three. A fork gets three
    // more; under the agent's plain cap the answered fork could not call the
    // tool again after its approval.
    const read = (input: string): TestTurn => ({ toolCall: { name: "risky-tool", args: { input } } });
    await withSetup(async (setup) =>
      withAgent(await build(setup, [read("a"), read("b"), read("c"), DONE], 3), async (agent) => {
        const first = await agent.run(TASK);
        const second = await agent.approveRun(idOf(first));
        expect(second.status).toBe("awaiting-approval");
        const fork = await agent.fork(idOf(second));
        const next = await agent.approveRun(idOf(fork));
        expect(next.status).toBe("awaiting-approval");
        expect(next.pendingApproval?.args).toEqual({ input: "c" });
      }),
    );
  }, 45_000);
});

describe("an answered run keeps what its record says", () => {
  it("the owner of a streamed run survives its approval", async () => {
    await withSetup(async (setup) =>
      withAgent(await build(setup, GATED), async (agent) => {
        for await (const _ of agent.runStream(TASK, { identity: { userId: "u1", orgId: "o1" } })) void _;
        const runId = (await approvalIds(agent))[0] ?? "";
        expect(await rowOf(agent, runId)).toMatchObject({ userId: "u1", orgId: "o1" });
        await agent.approveRun(runId);
        expect(await rowOf(agent, runId)).toMatchObject({ status: "completed", userId: "u1", orgId: "o1" });
      }),
    );
  }, 45_000);

  it("a fork of a continuation does not take its continuedFrom", async () => {
    await withSetup(async (setup) =>
      withAgent(await build(setup, GATED), async (agent) => {
        const { derivedId } = await derivedAtGate(agent, "newRun");
        const forkId = idOf(await agent.fork(derivedId));
        await agent.approveRun(forkId);
        const row = await rowOf(agent, forkId);
        expect(row.forkedFrom).toBe(derivedId);
        expect(row.continuedFrom).toBeUndefined();
      }),
    );
  }, 45_000);
});

describe("a run that was not derived", () => {
  it("gets no extra checkpoint and no lineage, before or after its answer", async () => {
    await withSetup(async (setup) =>
      withAgent(await build(setup, GATED), async (agent) => {
        const writes: string[] = [];
        const store = setup.store;
        if (store === undefined) throw new TypeError("the case needs the in-memory store");
        const put = store.putCheckpoint;
        Object.assign(store, {
          putCheckpoint: (runId: string, iteration: number, json: string) => {
            writes.push(`${iteration}:${json.includes("awaitingApprovalFor")}`);
            return put(runId, iteration, json);
          },
        });
        const runId = idOf(await agent.run(TASK));
        // Pass boundaries, then the paused state once.
        expect(writes.filter((w) => w.endsWith(":true"))).toEqual(["1:true"]);
        expect(writes[0]).toBe("0:false");
        writes.length = 0;
        const result = await agent.approveRun(runId);
        // Only passes after the approval, never the restored paused state again.
        expect(writes.filter((w) => w.endsWith(":true"))).toEqual([]);
        expect(result.continuedFrom).toBeUndefined();
        const row = await rowOf(agent, runId);
        expect([row.forkedFrom, row.forkedAtIteration, row.continuedFrom, row.userId, row.orgId]).toEqual(Array(5).fill(undefined));
      }), makeInMemoryRunStore());
  }, 45_000);
});
