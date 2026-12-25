// Run: bun run repo test packages/runtime/tests/approval-judge-deadline.test.ts
//
// QA round 5: the approval judge gave up after 3 s whatever the user set with
// `.withJudgment({ timeoutMs })`, and a shared local GPU needs about 4 s, so
// every gated call went to a person. These cells build real agents (scripted
// model) over a stub judge endpoint; no live model is contacted.
//
// Decision rule: the judge had enough time when the gated tool ran and no
// person was asked. It ran out of time when the tool did not run and the
// `ApprovalJudged` event says "escalate-to-human" without a confidence.
//
// Deadline, first positive finite value wins: `.withApprovalPolicy` answerForMe,
// `.withPolicy` tools.answerForMe, `.withJudgment`, the backend's default
// (10 s for ollama, else 3 s).
//
// RED-ON-CUT: drop the `timeoutMs` merge in runtime-construction.ts and the
// "raised with .withJudgment()" and the invalid-value cells fail.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import { ReactiveAgents } from "../src/builder.js";
import type { ApprovalPolicyConfig, JudgmentBuilderOptions } from "../src/builder/types.js";

const TOOL = "danger_tool";
const SLOW_MS = 4_000;
const NEVER = Number.POSITIVE_INFINITY;

const servers: Server[] = [];
const timers = new Set<ReturnType<typeof setTimeout>>();
const dirs: string[] = [];

/** A judge that approves `answerMs` after an approval question. Any other judgment question fails at once. */
const startJudge = async (answerMs: number): Promise<string> => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      if (!body.includes("escalate-to-human")) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (answerMs === NEVER) return;
      timers.add(setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          model: "x",
          answers: { verdict: { type: "choice", choice: "approve", probabilities: { approve: 0.95, deny: 0.03, "escalate-to-human": 0.02 }, confidence: 0.95 } },
        }));
      }, answerMs));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

afterEach(async () => {
  for (const t of timers) clearTimeout(t);
  timers.clear();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type AnswerForMe = NonNullable<ApprovalPolicyConfig["answerForMe"]>;
type JudgedEvent = Extract<AgentEvent, { _tag: "ApprovalJudged" }>;

interface Arm {
  readonly answerMs: number;
  readonly mode?: "block" | "detach";
  readonly judgment?: Omit<JudgmentBuilderOptions, "baseUrl">;
  readonly approval?: AnswerForMe;
  readonly policy?: AnswerForMe;
}

/** Run one agent whose first move is the gated call; the person, if asked, says no. */
const runArm = async (arm: Arm) => {
  const baseUrl = await startJudge(arm.answerMs);
  const mode = arm.mode ?? "block";
  const judged: JudgedEvent[] = [];
  let ran = 0;
  let humanAsked = 0;
  let b = ReactiveAgents.create()
    .withName("judge-deadline")
    .withProvider("test")
    .withTestScenario([{ toolCall: { name: TOOL, args: {} } }, { text: "FINAL ANSWER: finished." }])
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(4)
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
          handler: () => Effect.sync(() => { ran += 1; return "tool ran"; }),
        },
      ],
    })
    .withJudgment({ backend: "ollama", model: "x", ...arm.judgment, baseUrl })
    .withApprovalPolicy({
      tools: [TOOL],
      mode,
      answerForMe: arm.approval ?? {},
      onApprove: () => {
        humanAsked += 1;
        return { approve: false, reason: "human says no" };
      },
    });
  if (arm.policy !== undefined) b = b.withPolicy({ tools: { answerForMe: arm.policy } });
  if (mode === "detach") {
    const dir = mkdtempSync(join(tmpdir(), "ra-judge-deadline-"));
    dirs.push(dir);
    b = b.withDurableRuns({ dir, checkpointEvery: 1 });
  }
  const agent = await b.build();
  try {
    await agent.subscribe((e: AgentEvent) => { if (e._tag === "ApprovalJudged") judged.push(e); });
    const result = await agent.run("do the risky thing");
    return { ran, humanAsked, status: result.status, judged };
  } finally {
    await agent.dispose();
  }
};

describe("the approval judge gets the time its backend needs", () => {
  it("ollama, no timeout set, block mode: a 4 s answer runs the tool and asks no person", async () => {
    const r = await runArm({ answerMs: SLOW_MS });
    expect(r.judged.map((e) => e.decision)).toEqual(["approve"]);
    expect(r).toMatchObject({ ran: 1, humanAsked: 0 });
  }, 30_000);

  it("ollama, no timeout set, durable detach: a 4 s answer runs the tool and the run does not pause", async () => {
    const r = await runArm({ answerMs: SLOW_MS, mode: "detach" });
    expect(r.judged.map((e) => e.decision)).toEqual(["approve"]);
    expect(r.ran).toBe(1);
    expect(r.status).not.toBe("awaiting-approval");
  }, 30_000);
});

describe("a timeout the user sets is the approval judge's deadline", () => {
  it("raised with .withJudgment(): a 4 s answer from a backend with a 3 s default runs the tool", async () => {
    const r = await runArm({ answerMs: SLOW_MS, judgment: { backend: "jev", apiKey: "test-key", timeoutMs: 8_000 } });
    expect(r.judged.map((e) => e.decision)).toEqual(["approve"]);
    expect(r).toMatchObject({ ran: 1, humanAsked: 0 });
  }, 30_000);

  it("lowered with .withJudgment(): the judge gives up at 1 s and a person is asked", async () => {
    const r = await runArm({ answerMs: SLOW_MS, judgment: { timeoutMs: 1_000 } });
    expect(r.judged.map((e) => [e.decision, e.confidence])).toEqual([["escalate-to-human", undefined]]);
    expect(r.judged[0]!.latencyMs).toBeGreaterThanOrEqual(990);
    expect(r).toMatchObject({ ran: 0, humanAsked: 1 });
  }, 30_000);

  const precedence: ReadonlyArray<{ readonly name: string; readonly arm: Omit<Arm, "answerMs">; readonly deadlineMs: number }> = [
    { name: "the approval policy beats .withJudgment()", arm: { approval: { timeoutMs: 400 }, judgment: { timeoutMs: 8_000 } }, deadlineMs: 400 },
    { name: "the approval policy beats .withPolicy()", arm: { approval: { timeoutMs: 400 }, policy: { timeoutMs: 600 } }, deadlineMs: 400 },
    { name: ".withPolicy() beats .withJudgment()", arm: { policy: { timeoutMs: 600 }, judgment: { timeoutMs: 8_000 } }, deadlineMs: 600 },
    { name: "0 is ignored", arm: { approval: { timeoutMs: 0 }, policy: { timeoutMs: 600 } }, deadlineMs: 600 },
    { name: "a negative number is ignored", arm: { approval: { timeoutMs: -5 }, policy: { timeoutMs: 600 } }, deadlineMs: 600 },
    { name: "NaN is ignored", arm: { approval: { timeoutMs: Number.NaN }, policy: { timeoutMs: 600 } }, deadlineMs: 600 },
    { name: "Infinity is ignored", arm: { approval: { timeoutMs: NEVER }, policy: { timeoutMs: 600 } }, deadlineMs: 600 },
  ];

  for (const c of precedence) {
    it(`${c.name}: the judge gives up after ${c.deadlineMs}ms and a person is asked`, async () => {
      const r = await runArm({ answerMs: NEVER, ...c.arm });
      expect(r.judged.map((e) => e.decision)).toEqual(["escalate-to-human"]);
      expect(r.judged[0]!.latencyMs).toBeGreaterThanOrEqual(c.deadlineMs - 10);
      expect(r.judged[0]!.latencyMs).toBeLessThan(3_000);
      expect(r).toMatchObject({ ran: 0, humanAsked: 1 });
    }, 30_000);
  }
});
