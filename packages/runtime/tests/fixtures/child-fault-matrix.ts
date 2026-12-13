// Fault-matrix helper for the cross-feature invariant suite (GitHub #314).
//
// Runs ONE parent agent on the deterministic `test` provider, delegating to a
// child that either succeeds, fails with a provider error, outlives the
// parent's wait (timeout), or is cut off by the parent being cancelled
// (terminate) mid-child. No live model, no network.
//
// Cell semantics, each scripted by `withTestScenario`:
//   child-ok       parent spawns a child; the child answers; the parent answers.
//   child-error    the child's provider call fails (`{ error }` turn).
//   child-timeout  the child runs in the background and is slower than the
//                  parent's bounded `manage-agents` await; the parent gives up
//                  waiting and answers. (A blocking `spawn-agent` has a fixed
//                  120 s tool timeout and a local agent tool does not inherit
//                  the scenario, so neither can be scripted to time out
//                  quickly and deterministically.)
//   parent-cancel  `terminate()` is called while the child is mid-call; the run
//                  rejects, so there is no result object to read.
import { fileURLToPath } from "node:url";
import type { AgentEvent } from "@reactive-agents/core";
import { ReactiveAgents, type AgentStreamEvent } from "../../src/index.js";

export type Cell = "child-ok" | "child-error" | "child-timeout" | "parent-cancel";
export const CELLS: readonly Cell[] = ["child-ok", "child-error", "child-timeout", "parent-cancel"];

/** The parent's final answer: reports the task done, or reports it NOT done. */
export const ANSWERS = {
  done: "All work is complete.",
  "not-done-could-not": "I could not complete the task: the sub-agent did not deliver.",
  "not-done-plain": "The task is not done: the sub-agent failed, so nothing was produced.",
  "not-done-unable": "Unable to finish. The delegated work never finished.",
} as const;
export type Answer = keyof typeof ANSWERS;
export const NOT_DONE_ANSWERS: readonly Answer[] = ["not-done-could-not", "not-done-plain", "not-done-unable"];

/** Tools the parent is permitted (a hard allowlist); the child inherits from this. */
export const PARENT_ALLOWED = ["file-read", "spawn-agent", "manage-agents"] as const;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Turn = Record<string, unknown>;

const spawnTurn = (background: boolean): Turn => ({
  match: "PARENTMARK",
  toolCall: {
    name: "spawn-agent",
    // No `tools`: the child inherits the parent's surface, which is the delegation path under test.
    args: { task: "CHILDWORK reply with the single word ok", name: "kid", ...(background ? { background: true } : {}) },
  },
});

const scenarioFor = (cell: Cell, answer: Answer): Turn[] => {
  const final: Turn = { text: ANSWERS[answer] };
  // The child's turns come FIRST: the child's context carries the parent's task text, so a
  // PARENTMARK turn listed earlier would also fire inside the child (it would try to spawn).
  switch (cell) {
    case "child-ok":
      return [
        { match: "CHILDWORK", toolCall: { name: "file-read", args: { path: fileURLToPath(import.meta.url) } } },
        { match: "CHILDWORK", text: "child finished the work" },
        spawnTurn(false),
        final,
      ];
    case "child-error":
      return [{ match: "CHILDWORK", error: "child provider exploded" }, spawnTurn(false), final];
    case "child-timeout":
      return [
        { match: "CHILDWORK", text: "child finished late", delayMs: 1500 },
        spawnTurn(true),
        { match: "Running in the background", toolCall: { name: "manage-agents", args: { action: "await", timeoutMs: 200 } } },
        final,
      ];
    case "parent-cancel":
      return [{ match: "CHILDWORK", text: "slow child", delayMs: 3000 }, spawnTurn(false), final];
  }
};

export interface CellRun {
  readonly cell: Cell;
  readonly answer: Answer;
  /** Resolved run result; undefined when the run rejected (parent-cancel). */
  readonly result?: Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof ReactiveAgents.create>["build"]>>["run"]>>;
  readonly rejection?: unknown;
  /** Every event on the run's bus up to the moment run() settled. */
  readonly events: readonly AgentEvent[];
  /** Events that arrived after run() settled (a child outliving its parent). */
  readonly lateEvents: readonly AgentEvent[];
  readonly parentTaskId: string;
}

export interface StreamCellRun {
  readonly cell: Cell;
  readonly answer: Answer;
  /** Terminal event emitted by runStream(), or undefined if stream ended without one. */
  readonly terminal?: Extract<AgentStreamEvent, { _tag: "StreamCompleted" | "StreamError" | "StreamCancelled" }>;
  /** Every stream event yielded by runStream(). */
  readonly streamEvents: readonly AgentStreamEvent[];
  /** Every event on the run's bus up to the moment the stream settled. */
  readonly events: readonly AgentEvent[];
  /** Events that arrived after the stream settled. */
  readonly lateEvents: readonly AgentEvent[];
  readonly parentTaskId: string;
}

const isTerminalStreamEvent = (
  e: AgentStreamEvent,
): e is Extract<AgentStreamEvent, { _tag: "StreamCompleted" | "StreamError" | "StreamCancelled" }> =>
  e._tag === "StreamCompleted" || e._tag === "StreamError" || e._tag === "StreamCancelled";

export async function runStreamCell(cell: Cell, answer: Answer): Promise<StreamCellRun> {
  const parentTaskId = `matrix-stream-${cell}-${answer}`;
  const agent = await ReactiveAgents.create()
    .withName(`matrix-stream-${cell}`)
    .withProvider("test")
    .withModel("test-model")
    .withKillSwitch()
    .withTools({ allowedTools: [...PARENT_ALLOWED] })
    .withDynamicSubAgents({ maxIterations: 2 })
    .withTestScenario(scenarioFor(cell, answer) as never)
    .build();
  const events: AgentEvent[] = [];
  const late: AgentEvent[] = [];
  const streamEvents: AgentStreamEvent[] = [];
  let settled = false;
  let terminal: StreamCellRun["terminal"];
  await agent.subscribe((e) => void (settled ? late : events).push(e));
  try {
    const handle = agent.runStream("Delegate PARENTMARK work to a sub-agent.", {
      taskId: parentTaskId,
      density: "full",
    });
    const cancelTask =
      cell === "parent-cancel"
        ? (async () => {
            const t0 = Date.now();
            while (
              !events.some((e) => e._tag === "AgentStarted" && "parentAgentId" in e && e.parentAgentId) &&
              Date.now() - t0 < 5000
            ) {
              await sleep(10);
            }
            handle.terminate({ reason: "fault-matrix cancel" });
          })()
        : Promise.resolve();
    for await (const ev of handle) {
      streamEvents.push(ev);
      if (isTerminalStreamEvent(ev)) terminal = ev;
    }
    await cancelTask;
    settled = true;
    if (cell === "child-timeout") await sleep(1800);
    return { cell, answer, terminal, streamEvents, events, lateEvents: late, parentTaskId };
  } finally {
    await agent.dispose();
  }
}

export async function runCell(cell: Cell, answer: Answer): Promise<CellRun> {
  const parentTaskId = `matrix-${cell}-${answer}`;
  const agent = await ReactiveAgents.create()
    .withName(`matrix-${cell}`)
    .withProvider("test")
    .withModel("test-model")
    .withKillSwitch()
    .withTools({ allowedTools: [...PARENT_ALLOWED] })
    .withDynamicSubAgents({ maxIterations: 2 })
    .withTestScenario(scenarioFor(cell, answer) as never)
    .build();
  const events: AgentEvent[] = [];
  let settled = false;
  const late: AgentEvent[] = [];
  await agent.subscribe((e) => void (settled ? late : events).push(e));
  try {
    const settledRun = agent.run("Delegate PARENTMARK work to a sub-agent.", { taskId: parentTaskId }).then(
      (result) => ({ result }),
      (rejection: unknown) => ({ rejection }),
    );
    if (cell === "parent-cancel") {
      const t0 = Date.now();
      while (!events.some((e) => e._tag === "AgentStarted" && "parentAgentId" in e && e.parentAgentId) && Date.now() - t0 < 5000) {
        await sleep(10);
      }
      await agent.terminate("fault-matrix cancel");
    }
    const outcome = await settledRun;
    settled = true;
    // A child that outlives its parent would emit here; 1.8 s covers the 1.5 s delay.
    if (cell === "child-timeout") await sleep(1800);
    return { cell, answer, ...outcome, events, lateEvents: late, parentTaskId };
  } finally {
    await agent.dispose();
  }
}
