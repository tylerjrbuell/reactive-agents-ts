// Run: bun run repo test packages/runtime/tests/subagent/stop-approval-wait.test.ts
//
// Pins (GitHub issue 628, defect 1): stopping a run ends the live approval wait
// of its sub-agents. The controller a sub-agent gets layers its own over its
// parent's; the wait used to listen on a hook that wrapper did not carry, so a
// graceful stop of the root never reached it and the run hung until someone
// answered the card. Real builds, scripted provider, zero tokens.
//
// RED-ON-CUT: drop the `onInterruption` subscription in `runEnded`
// (engine/human-gate.ts), or the parent's one in `makeChildController`, and six
// cases fail. Three passed before the fix and pin what must stay true:
// terminate (it works through `signal`), a background sub-agent (the parent
// joins it inside a think step, which a stop cuts, and the run's end closes the
// child), and pause.
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { rootContext } from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../../src/builder.js";
import { makeChildController } from "../../src/builder/build-effect/child-run.js";
import { makeHumanGate, type HumanGateRequest } from "../../src/engine/human-gate.js";
import { RunController, type RunHandle } from "../../src/run-controller.js";
import type { AgentStreamEvent } from "../../src/stream-types.js";

const END_BOUND_MS = 8_000;

/** `promise`, or a failure naming `what` once the bound passes: a hang must fail, not stall the file. */
const within = async <A>(promise: Promise<A>, what: string): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TypeError(`${what} did not happen within ${END_BOUND_MS}ms`)), END_BOUND_MS);
  });
  try {
    return await Promise.race([promise, bound]);
  } finally {
    clearTimeout(timer);
  }
};

const gatedCall = (who: string): TestTurn => ({ match: who, toolCall: { name: "risky-tool", args: { input: who } } });
const spawn = (match: string, task: string, name: string, background = false): TestTurn => ({
  match,
  toolCall: { name: "spawn-agent", args: { task, name, ...(background ? { background } : {}) } },
});

const ONE_CHILD: readonly TestTurn[] = [
  gatedCall("CHILDWORK"),
  spawn("PARENTMARK", "CHILDWORK do the risky thing", "worker"),
  { text: "FINAL ANSWER: parent done" },
];

const TWO_CHILDREN: readonly TestTurn[] = [
  gatedCall("KIDONE"),
  gatedCall("KIDTWO"),
  {
    match: "PARENTMARK",
    toolCall: {
      name: "spawn-agents",
      args: { tasks: [{ task: "KIDONE risky", name: "one" }, { task: "KIDTWO risky", name: "two" }] },
    },
  },
  { text: "FINAL ANSWER: parent done" },
];

const TASK = "Delegate PARENTMARK work.";

type Gated = "risky-tool" | "file-read";

const riskyTool = (onExecute: () => void) => ({
  definition: {
    name: "risky-tool",
    description: "Mutates state, requires approval.",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: true }],
    riskLevel: "high" as const,
    requiresApproval: true,
    timeoutMs: 5_000,
    source: "function" as const,
  },
  handler: () =>
    Effect.sync(() => {
      onExecute();
      return "ran";
    }),
});

const buildAgent = (turns: readonly TestTurn[], onExecute: () => void, gated: Gated, durableDir?: string) => {
  const builder = ReactiveAgents.create()
    .withName("stop-parent")
    .withProvider("test")
    .withModel("test-model")
    .withDynamicSubAgents({ maxIterations: 6, maxRecursionDepth: 3 })
    // `file-read`: no custom tool, because a child that inherits one gets an
    // allowlist without `spawn-agent` and cannot start a grandchild.
    .withTools(gated === "file-read" ? {} : { tools: [riskyTool(onExecute)] })
    .withReasoning({ defaultStrategy: "reactive" })
    .withApprovalPolicy({ tools: [gated], mode: "detach" })
    .withTestScenario([...turns]);
  return (durableDir !== undefined ? builder.withDurableRuns({ dir: durableDir }) : builder).build();
};

type Agent = Awaited<ReturnType<typeof buildAgent>>;

interface Live {
  readonly agent: Agent;
  readonly handle: RunHandle;
  readonly events: AgentStreamEvent[];
  /** Resolves when the run's stream has ended. */
  readonly ended: Promise<void>;
  readonly executed: () => number;
  /** Resolves once `n` approval requests are waiting. */
  readonly waiting: (n: number) => Promise<Awaited<ReturnType<Agent["listPendingApprovals"]>>>;
}

/** Stream one run of a fresh agent; the body acts on it while its sub-agents wait. */
const withLiveRun = async (
  turns: readonly TestTurn[],
  body: (live: Live) => Promise<void>,
  opts: { readonly durable?: boolean; readonly gated?: Gated } = {},
): Promise<void> => {
  const dir = opts.durable === true ? mkdtempSync(join(tmpdir(), "ra-stop-wait-")) : undefined;
  let executed = 0;
  const agent = await buildAgent(turns, () => void (executed += 1), opts.gated ?? "risky-tool", dir);
  await agent.subscribe("ToolCallCompleted", (e) => {
    if (e.toolName === "file-read" && e.success) executed += 1;
  });
  const handle = agent.runStream(TASK);
  const events: AgentStreamEvent[] = [];
  const ended = (async () => {
    for await (const event of handle) events.push(event);
  })();
  const waiting: Live["waiting"] = (n) =>
    within(
      (async () => {
        for (;;) {
          const pending = await agent.listPendingApprovals();
          if (pending.length >= n) return pending;
          await new Promise((r) => setTimeout(r, 10));
        }
      })(),
      `${n} waiting approval request(s)`,
    );
  try {
    await body({ agent, handle, events, ended, executed: () => executed, waiting });
  } finally {
    handle.terminate();
    await within(ended, "stream end after terminate");
    await agent.dispose();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
};

/** Who asked, in order: the sub-agent's label, or `root` for the run's own call. */
const askedBy = (live: Live): string[] =>
  live.events.flatMap((e) => (e._tag === "ApprovalRequested" ? [e.subAgent ?? "root"] : []));

/** The run ended, no gated call ran, and no card is left. */
const expectEndedClean = async (live: Live): Promise<void> => {
  await within(live.ended, "run end");
  expect(live.executed()).toBe(0);
  expect(await live.agent.listPendingApprovals()).toEqual([]);
  expect(live.handle.children()).toEqual([]);
};

describe("stopping a run ends its sub-agents' approval waits", () => {
  it("handle.stop() on a non-durable parent", async () => {
    await withLiveRun(ONE_CHILD, async (live) => {
      await live.waiting(1);
      live.handle.stop();
      await expectEndedClean(live);
      expect(live.events.at(-1)?._tag).toBe("StreamCompleted");
    });
  }, 40_000);

  it("agent.stopRun() on a durable parent; the row is stopped and resumable", async () => {
    await withLiveRun(ONE_CHILD, async (live) => {
      await live.waiting(1);
      const runId = live.agent.activeRunIds()[0] ?? "";
      expect(await within(live.agent.stopRun(runId), "stopRun")).toBe(true);
      await expectEndedClean(live);
      const row = (await live.agent.listRuns()).find((r) => r.runId === runId);
      expect(row?.status).toBe("stopped");
      expect(row?.resumable).toBe(true);
    }, { durable: true });
  }, 40_000);

  it("two parallel waiting sub-agents both end", async () => {
    await withLiveRun(TWO_CHILDREN, async (live) => {
      await live.waiting(2);
      live.handle.stop();
      await expectEndedClean(live);
    });
  }, 40_000);

  it("stopping one child through its handle releases that child only", async () => {
    await withLiveRun(TWO_CHILDREN, async (live) => {
      await live.waiting(2);
      const one = live.handle.children().find((c) => c.name === "one");
      live.handle.child(one?.id ?? "")?.stop("enough");
      await within(
        (async () => {
          while (live.handle.children().some((c) => c.name === "one")) await new Promise((r) => setTimeout(r, 10));
        })(),
        "end of the stopped child",
      );
      expect((await live.agent.listPendingApprovals()).map((p) => p.args)).toEqual([{ input: "KIDTWO" }]);
      expect(live.handle.children().map((c) => c.name)).toEqual(["two"]);
      expect(live.handle.status()).toBe("running");
      live.handle.stop();
      await expectEndedClean(live);
    });
  }, 40_000);

  it("a waiting grandchild", async () => {
    const turns: readonly TestTurn[] = [
      { match: "GRANDWORK", toolCall: { name: "file-read", args: { path: "package.json" } } },
      {
        match: "CHILDWORK",
        toolCall: { name: "spawn-agent", args: { task: "GRANDWORK read it", name: "grandkid", tools: ["file-read"] } },
      },
      spawn("PARENTMARK", "CHILDWORK delegate again", "worker"),
      { text: "FINAL ANSWER: parent done" },
    ];
    await withLiveRun(turns, async (live) => {
      const pending = await live.waiting(1);
      expect(pending[0]?.toolName).toBe("file-read");
      expect(askedBy(live)[0]).toContain("grandkid");
      live.handle.stop();
      await expectEndedClean(live);
    }, { gated: "file-read" });
  }, 40_000);

  it("a background sub-agent the parent is waiting to join", async () => {
    const turns: readonly TestTurn[] = [
      gatedCall("CHILDWORK"),
      spawn("PARENTMARK", "CHILDWORK do the risky thing", "worker", true),
      { match: "PARENTMARK", text: "FINAL ANSWER: yielding while the worker runs" },
      { text: "FINAL ANSWER: parent done" },
    ];
    await withLiveRun(turns, async (live) => {
      await live.waiting(1);
      expect(askedBy(live)).toEqual(["worker"]);
      await within(
        (async () => {
          while (!JSON.stringify(live.events).includes("yielding while")) await new Promise((r) => setTimeout(r, 10));
        })(),
        "the parent's answer turn",
      );
      expect(live.handle.children().map((c) => c.name)).toEqual(["worker"]);
      live.handle.stop();
      await expectEndedClean(live);
    });
  }, 40_000);

  it("terminate()", async () => {
    await withLiveRun(ONE_CHILD, async (live) => {
      await live.waiting(1);
      live.handle.terminate();
      await expectEndedClean(live);
      expect(live.events.at(-1)?._tag).toBe("StreamCancelled");
    });
  }, 40_000);
});

describe("the gate under a sub-agent's controller", () => {
  const request: HumanGateRequest = {
    kind: "approval",
    runId: "root-run",
    gateId: "g-1",
    toolName: "risky-tool",
    args: {},
    requestedAt: 1,
  };

  /** Wait at a gate under `makeChildController(parent)`; `act` runs once the wait is up. */
  const waitUnderChild = (parent: RunController, act: Effect.Effect<void>) => {
    const gate = makeHumanGate();
    const { own, controller } = makeChildController(parent);
    return Effect.gen(function* () {
      const fiber = yield* Effect.fork(gate.ask(request));
      yield* Effect.sleep("10 millis");
      yield* act;
      yield* Effect.sleep("10 millis");
      const polled = yield* Fiber.poll(fiber);
      const pending = (yield* gate.pending()).length;
      yield* Fiber.interrupt(fiber);
      return { ended: polled._tag === "Some", pending, own };
    }).pipe(withRunScope(rootContext("root-run", "parent"), bindRun(runControllerSlot, controller)), Effect.runPromise);
  };

  it("a stop requested before the call asks ends the wait at once", async () => {
    const parent = new RunController(new AbortController());
    parent.stop();
    expect(await waitUnderChild(parent, Effect.void)).toMatchObject({ ended: true, pending: 0 });
  });

  it("a pause keeps the request waiting for its answer", async () => {
    const parent = new RunController(new AbortController());
    const out = await waitUnderChild(parent, Effect.sync(() => parent.pause()));
    expect(out).toMatchObject({ ended: false, pending: 1 });
  });
});
