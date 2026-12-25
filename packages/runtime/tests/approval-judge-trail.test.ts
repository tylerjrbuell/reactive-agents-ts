// Run: bun run repo test packages/runtime/tests/approval-judge-trail.test.ts
//
// QA round 5: a durable run that paused because the `answer-for-me` approval
// judge escalated, or never answered, left no record of what the judge did.
// These cells build real agents (scripted model, durable store, trace file) over
// a stub System-1 judge endpoint; no live model is contacted.
//
// Decision rule: the trail of a paused run is one `approval-judged` run-ledger
// entry in `latestCheckpoint` and in the run's trace file, with the judge's
// model, a rationale that names what happened, and the time the judge took. A resume by a fresh agent keeps that one entry and asks no judge.
//
// RED-ON-CUT (each verified by a temporary mutation):
//   - act.ts (reasoning) without `recordPausedJudgment`: every pause cell fails.
//   - run-envelope-config.ts without `answerForMe`: the policy `timeoutMs`
//     cells fail (the entry names no model).
//   - answer-for-me.ts (tools) without the event's `taskId`: the event cells fail.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { deserializeKernelState } from "@reactive-agents/reasoning";
import { loadTrace } from "@reactive-agents/trace";
import { ReactiveAgents } from "../src/builder.js";
import type { ApprovalPolicyConfig } from "../src/builder/types.js";
import { RunStoreLive, RunStoreService } from "../src/services/run-store.js";

const TOOL = "danger_tool";
const JUDGE_MODEL = "judge-model-x";
const CALL: TestTurn = { toolCall: { name: TOOL, args: {} } };
const DONE: TestTurn = { text: "FINAL ANSWER: finished." };

// ── Stub judge ───────────────────────────────────────────────────────────────

type Reply = (res: ServerResponse) => void;

const says = (choice: "approve" | "deny" | "escalate-to-human", confidence = 0.95): Reply => (res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ answers: { verdict: { type: "choice", choice, probabilities: { [choice]: confidence }, confidence } } }));
};
const neverAnswers: Reply = () => {};
const fails: Reply = (res) => {
  res.writeHead(500, { "Content-Type": "text/plain" });
  res.end("judge exploded");
};

const servers: Server[] = [];
const dirs: string[] = [];

/**
 * A judge that answers approval questions with `reply`. `asked` counts those
 * only: the harness also asks the judgment service other questions about a run,
 * and they fail here at once.
 */
const startJudge = async (reply: Reply): Promise<{ readonly url: string; readonly asked: () => number }> => {
  let asked = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      if (!body.includes("escalate-to-human")) return fails(res);
      asked += 1;
      reply(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked: () => asked };
};

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ── Agent and readers ────────────────────────────────────────────────────────

interface Setup {
  readonly dir: string;
  readonly judgeUrl: string;
  readonly policy: Pick<ApprovalPolicyConfig, "answerForMe" | "timeoutMs">;
  readonly turns: readonly TestTurn[];
  readonly onRan?: () => void;
  readonly subAgents?: boolean;
}

const buildAgent = (s: Setup) => {
  const b = ReactiveAgents.create()
    .withName("judge-trail")
    .withProvider("test")
    .withTestScenario([...s.turns])
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(6)
    .withTools({
      tools: [
        {
          definition: {
            name: TOOL,
            description: "gated marker tool",
            parameters: [],
            riskLevel: "low" as const,
            timeoutMs: 5_000,
            requiresApproval: true,
            source: "function" as const,
          },
          handler: () => Effect.sync(() => { s.onRan?.(); return "tool ran"; }),
        },
        {
          definition: {
            name: "note_tool",
            description: "ungated tool",
            parameters: [],
            riskLevel: "low" as const,
            timeoutMs: 5_000,
            requiresApproval: false,
            source: "function" as const,
          },
          handler: () => Effect.succeed("noted"),
        },
      ],
    })
    .withDurableRuns({ dir: s.dir, checkpointEvery: 1 })
    .withObservability({ tracing: { dir: join(s.dir, "traces") } })
    .withJudgment({ backend: "ollama", baseUrl: s.judgeUrl, model: JUDGE_MODEL })
    .withApprovalPolicy({ tools: [TOOL], mode: "detach", ...s.policy });
  return (s.subAgents ? b.withDynamicSubAgents({ maxIterations: 3 }) : b).build();
};

const newDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ra-judge-trail-"));
  dirs.push(dir);
  return dir;
};

type Entry = Readonly<Record<string, unknown>>;

const judged = (ledger: unknown): readonly Entry[] =>
  Array.isArray(ledger) ? ledger.filter((e: Entry) => e.kind === "approval-judged") : [];

/** The newest checkpoint of `runId`: its raw state and its `approval-judged` entries. */
const checkpointOf = async (dir: string, runId: string) => {
  const row = await Effect.runPromise(
    Effect.flatMap(RunStoreService, (store) => store.latestCheckpoint(runId)).pipe(
      Effect.provide(RunStoreLive(join(dir, "runs.db"))),
    ),
  );
  expect(row).toBeDefined();
  return { stateJson: row!.stateJson, entries: judged(deserializeKernelState(row!.stateJson).ledger) };
};

/** `approval-judged` entries in a recorded trace file. */
const tracedEntries = async (tracePath: string): Promise<readonly Entry[]> =>
  (await loadTrace(tracePath)).events.flatMap((e) => (e.kind === "ledger-entry" ? judged(e.entries) : []));

type JudgedEvent = Extract<AgentEvent, { _tag: "ApprovalJudged" }>;

// ── A paused run ─────────────────────────────────────────────────────────────

interface PauseCase {
  readonly name: string;
  readonly reply: Reply;
  readonly policy: Setup["policy"];
  readonly rationale: RegExp;
  readonly confidence?: number;
  readonly minLatencyMs?: number;
}

const PAUSES: readonly PauseCase[] = [
  { name: "the judge escalates", reply: says("escalate-to-human"), policy: { answerForMe: {} }, rationale: /escalated "danger_tool"/, confidence: 0.95 },
  { name: "the judge is not sure enough", reply: says("approve", 0.3), policy: { answerForMe: {} }, rationale: /low confidence \(0\.30 < /, confidence: 0.3 },
  { name: "the judge hits its own deadline", reply: neverAnswers, policy: { answerForMe: { timeoutMs: 300 } }, rationale: /timed out after 300ms/, minLatencyMs: 290 },
  { name: "the judge outlasts the policy's timeoutMs", reply: neverAnswers, policy: { answerForMe: { timeoutMs: 20_000 }, timeoutMs: 300 }, rationale: /no answer within 300ms/, minLatencyMs: 290 },
  { name: "the judge fails", reply: fails, policy: { answerForMe: {} }, rationale: /judge failed \(.*500/s },
];

describe("a run paused by the approval judge keeps the judge's answer", () => {
  for (const c of PAUSES) {
    for (const decision of ["approve", "deny"] as const) {
      it(`${c.name}: one entry at the pause, still one after a fresh agent's ${decision}`, async () => {
        const judge = await startJudge(c.reply);
        const dir = newDir();
        let ran = 0;
        const setup = { dir, judgeUrl: judge.url, policy: c.policy, onRan: () => { ran += 1; } };

        const first = await buildAgent({ ...setup, turns: [CALL, DONE] });
        let paused;
        try {
          paused = await first.run("do the risky thing");
        } finally {
          await first.dispose();
        }
        expect(paused.status).toBe("awaiting-approval");
        expect(ran).toBe(0);
        expect(judge.asked()).toBe(1);

        const runId = paused.pendingApproval!.runId;
        const atPause = await checkpointOf(dir, runId);
        expect(atPause.entries).toHaveLength(1);
        const entry = atPause.entries[0]!;
        expect(entry).toMatchObject({ toolName: TOOL, tier: "system1", decision: "escalate-to-human", model: JUDGE_MODEL });
        expect(entry.rationale).toMatch(c.rationale);
        expect(entry.confidence).toBe(c.confidence);
        expect(entry.latencyMs).toBeGreaterThanOrEqual(c.minLatencyMs ?? 0);
        expect(await tracedEntries(paused.metadata.tracePath!)).toEqual([entry]);

        // One more tool call after the decision, so the resumed run writes checkpoints of its own.
        const second = await buildAgent({ ...setup, turns: [{ toolCall: { name: "note_tool", args: {} } }, DONE] });
        let resumed;
        try {
          resumed = decision === "approve" ? await second.approveRun(runId) : await second.denyRun(runId, "no");
        } finally {
          await second.dispose();
        }
        expect(resumed.status ?? "completed").not.toBe("awaiting-approval");
        expect(ran).toBe(decision === "approve" ? 1 : 0);
        expect(judge.asked()).toBe(1);
        const atEnd = await checkpointOf(dir, runId);
        expect(atEnd.stateJson).not.toBe(atPause.stateJson); // written by the resumed run
        expect(atEnd.entries).toEqual([entry]);
      }, 30_000);
    }
  }
});

// ── The live event names its run ─────────────────────────────────────────────

describe("ApprovalJudged names the run whose call was judged", () => {
  it("a paused run's event carries the run's task id", async () => {
    const judge = await startJudge(says("escalate-to-human"));
    const agent = await buildAgent({ dir: newDir(), judgeUrl: judge.url, policy: { answerForMe: {} }, turns: [CALL, DONE] });
    try {
      const events: JudgedEvent[] = [];
      await agent.subscribe((e: AgentEvent) => { if (e._tag === "ApprovalJudged") events.push(e); });
      const result = await agent.run("do the risky thing", { taskId: "judged-run" });
      expect(result.status).toBe("awaiting-approval");
      expect(events.map((e) => [e.toolName, e.taskId])).toEqual([[TOOL, "judged-run"]]);
    } finally {
      await agent.dispose();
    }
  }, 30_000);

  it("a sub-agent's event carries the sub-agent's task id, its parent's carries the parent's", async () => {
    const judge = await startJudge(says("approve"));
    // Past the clipped "Parent task:" prefix a sub-agent inherits, so only the parent sees it.
    const task = `${"prime the delegation run with a long preamble. ".repeat(6)} ROOT_TRIGGER: begin.`;
    const agent = await buildAgent({
      dir: newDir(),
      judgeUrl: judge.url,
      // A sub-agent has no durable store: a judge that cannot decide asks a person, for at most this long.
      policy: { answerForMe: {}, timeoutMs: 1_000 },
      subAgents: true,
      turns: [
        { match: "ROOT_TRIGGER", toolCall: { name: "spawn-agent", args: { task: "CHILD_TRIGGER do the risky thing", name: "helper", tools: [TOOL] } } },
        { match: "CHILD_TRIGGER", ...CALL },
        { match: "child finished", ...CALL },
        { match: "tool ran|denied", text: "FINAL ANSWER: child finished" },
        DONE,
      ],
    });
    try {
      const events: JudgedEvent[] = [];
      const started: { readonly taskId: string; readonly child: boolean }[] = [];
      await agent.subscribe((e: AgentEvent) => {
        if (e._tag === "ApprovalJudged" && e.toolName === TOOL) events.push(e);
        if (e._tag === "AgentStarted") started.push({ taskId: e.taskId, child: e.parentAgentId !== undefined });
      });
      await agent.run(task, { taskId: "parent-run" });
      const childTaskId =started.find((s) => s.child)?.taskId;
      expect(childTaskId).toBeDefined();
      expect(childTaskId).not.toBe("parent-run");
      expect(events.map((e) => e.taskId)).toEqual([childTaskId, "parent-run"]);
    } finally {
      await agent.dispose();
    }
  }, 30_000);
});
