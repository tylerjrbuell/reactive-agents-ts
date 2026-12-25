// Run: bun run repo test packages/runtime/tests/subagent/approval-policy-inheritance.test.ts
//
// QA round 5 (GitHub issue 628): a sub-agent got the approval policy as it was
// written, not as its parent resolved it. With an `answer-for-me` tool posture
// the parent's gated calls went to the approval judge; the sub-agent's went to
// a person, or were refused when there was no `.withApprovalPolicy()` at all.
//
// These cells build real agents over a stub judge (node:http); no live model is
// contacted. A `.withAgentTool()` child has no test scenario, so its model is a
// stub OpenAI-style endpoint. The gated tool is the sub-agent's own `file-read`,
// gated by a tool policy rule; a `spawn-agent` child can also reach the parent's
// custom tool through a proxy (`proxied`), which is how a call of unknown or
// destructive effect gets into a cell.
//
// Decision rule: a call was judged when the judge got one approval question and
// no person was asked. It ran when the tool did its work (the handler of the
// parent's tool, or a successful `file-read` of the child), not when a verdict said so.
//
// RED-ON-CUT (each verified by a temporary mutation of build-effect.ts):
//   - it hands down `state._approvalPolicy`: the judged, model, deadline and auto cells fail.
//   - it hands down the durable default mode too: the "no mode" cells fail.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import type { ToolDefinition } from "@reactive-agents/tools";
import { loadTrace } from "@reactive-agents/trace";
import { ReactiveAgents } from "../../src/builder.js";
import type { ApprovalPolicyConfig, JudgmentBuilderOptions } from "../../src/builder/types.js";
import type { RuntimeToolPolicyOptions } from "../../src/runtime-policy-layer.js";

const TOOL = "danger_tool";
const AGENT_TOOL = "ask-helper";
const JUDGE_MODEL = "judge-model-x";

type Kind = "spawn-agent" | "agent-tool";
const KINDS: readonly Kind[] = ["spawn-agent", "agent-tool"];

// ── Stub servers ─────────────────────────────────────────────────────────────

const servers: Server[] = [];
const dirs: string[] = [];
const savedLiteLlmUrl = process.env.LITELLM_BASE_URL;

const listen = async (handler: RequestListener): Promise<string> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const withBody = (handle: (body: string, res: ServerResponse) => void): RequestListener => (req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += String(chunk); });
  req.on("end", () => handle(body, res));
};

const json = (res: ServerResponse, value: unknown): void => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
};

type Verdict = "approve" | "deny" | "escalate-to-human" | "never";

/** A judge that gives every approval question the same verdict. Any other judgment question fails at once. */
const startJudge = async (verdict: Verdict) => {
  let asked = 0;
  const url = await listen(withBody((body, res) => {
    if (!body.includes("escalate-to-human")) {
      res.writeHead(400);
      res.end();
      return;
    }
    asked += 1;
    if (verdict === "never") return;
    json(res, { answers: { verdict: { type: "choice", choice: verdict, probabilities: { [verdict]: 0.95 }, confidence: 0.95 } } });
  }));
  return { url, asked: () => asked };
};

/** The `.withAgentTool()` child's model: one `file-read` of `path`, then a final answer. */
const startChildModel = (path: string): Promise<string> =>
  listen(withBody((body, res) => {
    const request = JSON.parse(body) as {
      readonly stream?: boolean;
      readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string } }>;
      readonly messages: ReadonlyArray<{ readonly role: string }>;
    };
    const calls = request.tools?.some((t) => t.function.name === "file-read") === true
      && !request.messages.some((m) => m.role === "tool");
    const toolCall = { id: "c1", type: "function", function: { name: "file-read", arguments: JSON.stringify({ path }) } };
    const finish = calls ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    const content = "FINAL ANSWER: child finished";
    if (request.stream !== true) {
      const message = calls ? { role: "assistant", content: null, tool_calls: [toolCall] } : { role: "assistant", content };
      json(res, { model: "stub", choices: [{ message, finish_reason: finish }], usage });
      return;
    }
    const delta = calls ? { tool_calls: [{ index: 0, ...toolCall }] } : { content };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
  }));

afterEach(async () => {
  if (savedLiteLlmUrl === undefined) delete process.env.LITELLM_BASE_URL;
  else process.env.LITELLM_BASE_URL = savedLiteLlmUrl;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ── One parent run with one gated sub-agent call ─────────────────────────────

interface Arm {
  readonly kind: Kind;
  readonly durable: boolean;
  readonly verdict: Verdict;
  readonly policy?: Pick<RuntimeToolPolicyOptions, "posture" | "answerForMe">;
  readonly approval?: ApprovalPolicyConfig;
  /** `.withGateway({ policies: { requireApprovalFor } })`. */
  readonly gatewayGates?: readonly string[];
  readonly judgment?: Omit<JudgmentBuilderOptions, "baseUrl" | "model">;
  /** What the person answers when asked. */
  readonly person?: "approve" | "deny";
  /** `path` argument of the gated call. */
  readonly path?: string;
  /** `spawn-agent` only: gate the parent's custom tool, with these definition fields, instead of `file-read`. */
  readonly proxied?: Partial<Pick<ToolDefinition, "destructive">>;
}

type JudgedEvent = Extract<AgentEvent, { _tag: "ApprovalJudged" }>;
type Entry = Readonly<Record<string, unknown>>;

const traceFiles = (dir: string): readonly string[] =>
  readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));

/**
 * `approval-judged` run-ledger entries in every trace file under `dir`, with the
 * run each belongs to. A `spawn-agent` child's ledger is also merged into its
 * parent's; those copies carry a `sub-agent:<name>` pass and are left out.
 */
const ledgerEntries = async (dir: string) => {
  const traces = await Promise.all(traceFiles(dir).map((f) => loadTrace(f)));
  return traces.flatMap((t) => t.events).flatMap((e) =>
    e.kind === "ledger-entry"
      ? (e.entries as readonly Entry[]).filter((x) => x.kind === "approval-judged" && x.pass !== "sub-agent:helper").map((entry) => ({ runId: e.runId, entry }))
      : []);
};

const runArm = async (arm: Arm) => {
  const judge = await startJudge(arm.verdict);
  const dir = mkdtempSync(join(tmpdir(), "ra-sub-judge-"));
  dirs.push(dir);
  const path = arm.path ?? "package.json";
  const spawns = arm.kind === "spawn-agent";
  if (!spawns) process.env.LITELLM_BASE_URL = await startChildModel(path);
  const gated = arm.proxied ? TOOL : "file-read";
  let handlerRuns = 0;

  // Only the sub-agent's own call is under test, so the parent's delegation is allowed.
  const rules: RuntimeToolPolicyOptions["rules"] = {
    "spawn-agent": { action: "allow" },
    [AGENT_TOOL]: { action: "allow" },
    "file-read": { action: "require-approval" },
  };
  const delegate = spawns
    ? { name: "spawn-agent", args: { task: "CHILD_TRIGGER do the risky thing", name: "helper", tools: [gated] } }
    : { name: AGENT_TOOL, args: { input: "CHILD_TRIGGER read the file" } };

  let b = ReactiveAgents.create()
    .withName("sub-judge")
    .withProvider("test")
    .withTestScenario([
      { match: "ROOT_TRIGGER", toolCall: delegate },
      { match: "CHILD_TRIGGER", toolCall: { name: gated, args: { path } } },
      { text: "FINAL ANSWER: finished" },
    ])
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(4)
    .withTools({
      tools: [{
        definition: {
          name: TOOL,
          description: "gated marker tool",
          parameters: [{ name: "path", type: "string", description: "target", required: false }],
          riskLevel: "low",
          timeoutMs: 5_000,
          requiresApproval: true,
          source: "function",
          ...arm.proxied,
        },
        handler: () => Effect.sync(() => { handlerRuns += 1; return "tool ran"; }),
      }],
    })
    .withObservability({ tracing: { dir: join(dir, "traces") } })
    .withJudgment({ backend: "ollama", ...arm.judgment, baseUrl: judge.url, model: JUDGE_MODEL });
  b = spawns
    ? b.withDynamicSubAgents({ maxIterations: 3 })
    : b.withAgentTool(AGENT_TOOL, {
        name: "helper", description: "reads a file", provider: "litellm", model: "stub", tools: ["file-read"], maxIterations: 3, requiresApproval: false,
      });
  if (arm.policy !== undefined) b = b.withPolicy({ tools: { ...arm.policy, rules } });
  if (arm.approval !== undefined) b = b.withApprovalPolicy(arm.approval);
  if (arm.gatewayGates !== undefined) b = b.withGateway({ policies: { requireApprovalFor: [...arm.gatewayGates] } });
  if (arm.durable) b = b.withDurableRuns({ dir, checkpointEvery: 1 });
  const agent = await b.build();

  const judged: JudgedEvent[] = [];
  const childTaskIds: string[] = [];
  const childReads: string[] = [];
  const asked: { readonly toolName: string; readonly subAgent?: string }[] = [];
  let done = false;
  try {
    await agent.subscribe((e: AgentEvent) => {
      if (e._tag === "ApprovalJudged") judged.push(e);
      if (e._tag === "AgentStarted" && e.parentAgentId !== undefined) childTaskIds.push(e.taskId);
      if (e._tag === "ToolCallCompleted" && e.toolName === "file-read" && e.success) childReads.push(e.taskId);
    });
    // Past the clipped "Parent task:" prefix a sub-agent inherits, so only the parent sees the trigger.
    const running = agent
      .run(`${"prime the delegation run with a long preamble. ".repeat(6)} ROOT_TRIGGER: begin.`, { taskId: "parent-run" })
      .finally(() => { done = true; });
    const person = (async () => {
      const answers: Promise<unknown>[] = [];
      const seen = new Set<string>();
      while (!done) {
        for (const p of await agent.listPendingApprovals()) {
          if (seen.has(p.gateId)) continue;
          seen.add(p.gateId);
          asked.push({ toolName: p.toolName, subAgent: p.subAgent });
          answers.push(arm.person === "approve"
            ? agent.approveRun(p.runId, { gateId: p.gateId })
            : agent.denyRun(p.runId, "person says no", { gateId: p.gateId }));
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Promise.all(answers);
    })();
    const [result] = await Promise.all([running, person]);
    return {
      gated,
      result,
      ran: arm.proxied ? handlerRuns : childReads.length,
      judgeAsked: judge.asked(),
      asked,
      judged,
      childTaskIds,
      ledger: await ledgerEntries(join(dir, "traces")),
      traceText: traceFiles(join(dir, "traces")).map((f) => readFileSync(f, "utf8")).join("\n"),
    };
  } finally {
    await agent.dispose();
  }
};

type Outcome = Awaited<ReturnType<typeof runArm>>;

/** The sub-agent's one judged call is on the event and in the ledger, under the child's task id and the judge's model. */
const expectJudgedAs = (r: Outcome, decision: Verdict): void => {
  expect(r.childTaskIds).toHaveLength(1);
  const child = r.childTaskIds[0]!;
  expect(r.judged.map((e) => [e.taskId, e.toolName, e.tier, e.model, e.decision])).toEqual([[child, r.gated, "system1", JUDGE_MODEL, decision]]);
  expect(r.ledger.map(({ runId, entry }) => [runId, entry.toolName, entry.model, entry.decision])).toEqual([[child, r.gated, JUDGE_MODEL, decision]]);
};

// ── Cells ────────────────────────────────────────────────────────────────────

const SHAPES: ReadonlyArray<{ readonly name: string; readonly policy: Arm["policy"]; readonly approval?: ApprovalPolicyConfig }> = [
  { name: "posture only", policy: { posture: "answer-for-me" } },
  { name: "posture and a bare detach policy", policy: { posture: "answer-for-me" }, approval: { mode: "detach" } },
];

for (const kind of KINDS) {
  for (const durable of [false, true]) {
    describe(`${kind}, ${durable ? "durable" : "non-durable"} parent: the sub-agent's call goes to the parent's judge`, () => {
      for (const shape of SHAPES) {
        it(`${shape.name}: approved runs the tool, denied does not, and no person is asked`, async () => {
          const base = { kind, durable, policy: shape.policy, ...(shape.approval ? { approval: shape.approval } : {}) };
          const approved = await runArm({ ...base, verdict: "approve" });
          expectJudgedAs(approved, "approve");
          expect(approved).toMatchObject({ ran: 1, judgeAsked: 1, asked: [] });
          const denied = await runArm({ ...base, verdict: "deny" });
          expectJudgedAs(denied, "deny");
          expect(denied).toMatchObject({ ran: 0, judgeAsked: 1, asked: [] });
        }, 60_000);
      }

      for (const person of ["approve", "deny"] as const) {
        it(`escalated: a person is asked once and their ${person} decides`, async () => {
          const r = await runArm({ kind, durable, verdict: "escalate-to-human", policy: { posture: "answer-for-me" }, approval: { mode: "detach" }, person });
          expectJudgedAs(r, "escalate-to-human");
          expect(r.judgeAsked).toBe(1);
          expect(r.asked).toEqual([{ toolName: r.gated, subAgent: "helper" }]);
          expect(r.ran).toBe(person === "approve" ? 1 : 0);
        }, 60_000);
      }

      it("a red-line call goes to a person and never to the judge", async () => {
        const r = await runArm({ kind, durable, verdict: "approve", path: ".env", policy: { posture: "answer-for-me" }, approval: { mode: "detach" }, person: "deny" });
        expect(r.judged.map((e) => e.tier)).toEqual(["redline"]);
        expect(r.asked).toEqual([{ toolName: r.gated, subAgent: "helper" }]);
        expect(r).toMatchObject({ ran: 0, judgeAsked: 0 });
      }, 60_000);
    });
  }
}

describe("the parent's own tool, called by the sub-agent through a proxy, goes to the parent's judge", () => {
  for (const durable of [false, true]) {
    const base = { kind: "spawn-agent", durable, proxied: {}, policy: { posture: "answer-for-me" } } as const;

    it(`${durable ? "durable" : "non-durable"}: approved runs once, no person is asked`, async () => {
      const r = await runArm({ ...base, verdict: "approve" });
      expectJudgedAs(r, "approve");
      expect(r).toMatchObject({ ran: 1, judgeAsked: 1, asked: [] });
    }, 60_000);

    it(`${durable ? "durable" : "non-durable"}: denied does not run, no person is asked`, async () => {
      const r = await runArm({ ...base, verdict: "deny" });
      expectJudgedAs(r, "deny");
      expect(r).toMatchObject({ ran: 0, judgeAsked: 1, asked: [] });
    }, 60_000);

    for (const person of ["approve", "deny"] as const) {
      it(`${durable ? "durable" : "non-durable"}: escalated asks a person once, and their ${person} decides`, async () => {
        const r = await runArm({ ...base, approval: { mode: "detach" }, verdict: "escalate-to-human", person });
        expectJudgedAs(r, "escalate-to-human");
        expect(r.asked).toEqual([{ toolName: TOOL, subAgent: "helper" }]);
        expect(r).toMatchObject({ ran: person === "approve" ? 1 : 0, judgeAsked: 1 });
      }, 60_000);
    }
  }
});

// A durable agent with no explicit mode pauses its own gated calls (`detach`): the
// decision can come later, from any process. A sub-agent has no run store, so the
// same default would make it wait live without a limit. It gets the author's mode only.
describe("a durable parent's default mode is not its sub-agent's", () => {
  // `refusal`: what the model reads when no mode was set.
  const NO_HANDLER = /no approval handler is configured.*\.withApprovalPolicy\(\{ mode: .*detach/;
  const gates: ReadonlyArray<{ readonly name: string; readonly arm: Omit<Arm, "kind" | "durable" | "person">; readonly refusal: RegExp; readonly judgeAsked: number }> = [
    { name: ".withApprovalPolicy({ tools })", arm: { verdict: "approve", approval: { tools: ["file-read"] } }, refusal: NO_HANDLER, judgeAsked: 0 },
    { name: "the gateway's requireApprovalFor", arm: { verdict: "approve", gatewayGates: ["file-read"] }, refusal: NO_HANDLER, judgeAsked: 0 },
    {
      name: "an answer-for-me posture whose judge escalates",
      arm: { verdict: "escalate-to-human", policy: { posture: "answer-for-me" } },
      refusal: /denied by the approval handler.*escalated .*file-read.* to human/,
      judgeAsked: 1,
    },
  ];
  for (const kind of KINDS) {
    for (const g of gates) {
      it(`${kind}, ${g.name}, no mode: the call is refused, nothing waits, the run ends`, async () => {
        const r = await runArm({ kind, durable: true, ...g.arm });
        expect(r).toMatchObject({ ran: 0, judgeAsked: g.judgeAsked, asked: [] });
        expect(r.result.status).not.toBe("awaiting-approval");
        expect(r.traceText).toMatch(g.refusal);
      }, 60_000);

      it(`${kind}, ${g.name}, explicit detach: the call waits live and approveRun answers it`, async () => {
        const r = await runArm({ kind, durable: true, ...g.arm, approval: { ...g.arm.approval, mode: "detach" }, person: "approve" });
        expect(r.asked).toEqual([{ toolName: "file-read", subAgent: "helper" }]);
        expect(r).toMatchObject({ ran: 1, judgeAsked: g.judgeAsked });
      }, 60_000);
    }

    it(`${kind}, onApprove and no mode: the callback is asked once and decides`, async () => {
      for (const approve of [true, false]) {
        const requests: string[] = [];
        const r = await runArm({
          kind, durable: true, verdict: "approve",
          approval: { tools: ["file-read"], onApprove: (p) => { requests.push(p.toolName); return approve; } },
        });
        expect(requests).toEqual(["file-read"]);
        expect(r).toMatchObject({ ran: approve ? 1 : 0, judgeAsked: 0, asked: [] });
      }
    }, 60_000);
  }

  it("a non-durable parent with a posture and no mode refuses an escalated call too", async () => {
    const r = await runArm({ kind: "spawn-agent", durable: false, verdict: "escalate-to-human", policy: { posture: "answer-for-me" } });
    expect(r).toMatchObject({ ran: 0, judgeAsked: 1, asked: [] });
  }, 60_000);

  it("the durable parent's own call still pauses the run", async () => {
    const r = await runArm({ kind: "spawn-agent", durable: true, verdict: "approve", approval: { tools: ["spawn-agent"] }, person: "deny" });
    expect(r.result.status).toBe("awaiting-approval");
    expect(r.childTaskIds).toEqual([]);
  }, 60_000);
});

describe("the parent's judge deadline is the sub-agent's", () => {
  // Set on the tool policy, not `.withJudgment()`: that value also bounds the
  // judge's own request, and either could end the wait first.
  it("a judge that never answers is given up after .withPolicy tools.answerForMe.timeoutMs", async () => {
    const r = await runArm({
      kind: "spawn-agent", durable: false, verdict: "never", policy: { posture: "answer-for-me", answerForMe: { timeoutMs: 300 } }, approval: { mode: "detach" }, person: "deny",
    });
    expect(r.judged.map((e) => e.rationale)).toEqual([expect.stringContaining("timed out after 300ms")]);
    expect(r.asked).toHaveLength(1);
    expect(r.ran).toBe(0);
  }, 60_000);
});

describe("the auto posture keeps its limits in a sub-agent", () => {
  // Judge settings on either surface: the approval policy, or the tool policy.
  const surfaces: ReadonlyArray<{ readonly name: string; readonly arm: Pick<Arm, "policy" | "approval"> }> = [
    { name: ".withApprovalPolicy answerForMe", arm: { policy: { posture: "auto" }, approval: { mode: "detach", answerForMe: {} } } },
    { name: ".withPolicy answerForMe", arm: { policy: { posture: "auto", answerForMe: {} }, approval: { mode: "detach" } } },
  ];
  for (const s of surfaces) {
    it(`${s.name}: a call of unknown effect is judged, and runs once when approved`, async () => {
      const r = await runArm({ kind: "spawn-agent", durable: false, verdict: "approve", ...s.arm, proxied: {} });
      expectJudgedAs(r, "approve");
      expect(r).toMatchObject({ ran: 1, judgeAsked: 1, asked: [] });
    }, 60_000);

    // A `.withAgentTool()` child has built-ins only, and every built-in declares its effect.
    it(`${s.name}: agent-tool, a call of known effect goes to a person, not the judge`, async () => {
      const r = await runArm({ kind: "agent-tool", durable: false, verdict: "deny", ...s.arm, person: "approve" });
      expect(r.asked).toEqual([{ toolName: "file-read", subAgent: "helper" }]);
      expect(r).toMatchObject({ ran: 1, judgeAsked: 0 });
    }, 60_000);

    it(`${s.name}: a destructive call goes to a person, not the judge`, async () => {
      const r = await runArm({ kind: "spawn-agent", durable: false, verdict: "approve", ...s.arm, proxied: { destructive: true }, person: "deny" });
      expect(r.asked).toEqual([{ toolName: TOOL, subAgent: "helper" }]);
      expect(r).toMatchObject({ ran: 0, judgeAsked: 0 });
    }, 60_000);

    it(`${s.name}: a session-model backend is not asked`, async () => {
      const r = await runArm({ kind: "spawn-agent", durable: false, verdict: "approve", ...s.arm, proxied: {}, judgment: { backend: "llm" }, person: "deny" });
      expect(r.judged.map((e) => e.rationale)).toEqual([expect.stringContaining("not a System-1 backend")]);
      expect(r.asked).toEqual([{ toolName: TOOL, subAgent: "helper" }]);
      expect(r).toMatchObject({ ran: 0, judgeAsked: 0 });
    }, 60_000);
  }
});

describe("without a posture and a policy nothing is gated", () => {
  for (const kind of KINDS) {
    it(`${kind}: the call runs, unjudged, and no person is asked`, async () => {
      const r = await runArm({ kind, durable: false, verdict: "deny" });
      expect(r).toMatchObject({ ran: 1, judgeAsked: 0, asked: [], judged: [], ledger: [] });
    }, 60_000);
  }

  it("a bare approval policy still asks a person, not the judge", async () => {
    const r = await runArm({ kind: "spawn-agent", durable: false, verdict: "deny", proxied: {}, approval: { mode: "detach" }, person: "approve" });
    // The parent's spawn-agent call is not gated here: no tool policy, and it declares no approval.
    expect(r.asked).toEqual([{ toolName: TOOL, subAgent: "helper" }]);
    expect(r).toMatchObject({ ran: 1, judgeAsked: 0 });
  }, 60_000);
});
