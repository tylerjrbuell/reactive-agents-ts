// Run: bun test apps/cortex/server/tests/sub-agent-approval.test.ts --timeout 30000
//
// A sub-agent has no durable store: its approval gate waits LIVE in the process, under the root
// run's id, also when the parent keeps durable runs. The card appeared, but Cortex watched only
// agents without durable runs for live waits, so the decision came back `not-found` and the turn
// hung. These cells drive the real paths (chat, desk run, bot) with a scripted model that spawns
// a sub-agent whose gated call needs approval.
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { listDurableRuns, RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import { applySchema } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { createGatewayAgent } from "../db/queries.js";
import { requestChatInterrupt } from "../services/chat-run-control.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import {
  durableApprovals,
  type ApprovalDecision,
  type LiveApprovableAgent,
  type PendingApprovalRow,
} from "../services/durable-approvals.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { GatewayProcessManager } from "../services/gateway-process-manager.js";
import { CortexIngestServiceLive } from "../services/ingest-service.js";
import { installResourceEventEmitter } from "../services/resource-events.js";
import { CortexRunnerService, CortexRunnerServiceLive } from "../services/runner-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { delegationIn, ROOT_PROMPT, rowWhere, subAgentRow, until, type Delegation } from "./helpers/sub-agent-delegation.js";

let root: string;
let db: Database;
let svc: ChatSessionService;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-sub-approval-"));
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});
afterAll(async () => {
  await svc.disposeAll();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

type ApprovalRequested = Extract<ChatStreamEvent, { _tag: "ApprovalRequested" }>;

const delegation = (tag: string, names: readonly string[], opts?: Parameters<typeof delegationIn>[3]): Delegation =>
  delegationIn(root, tag, names, opts);

/** Drive one chat turn; `onAsk` handles each approval the turn asks for. */
async function chatTurn(id: string, onAsk: (ev: ApprovalRequested) => Promise<void> | void): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  for await (const ev of svc.chatStream(id, ROOT_PROMPT)) {
    events.push(ev);
    if (ev._tag === "ApprovalRequested") await onAsk(ev);
  }
  return events;
}

/** The request is listed with the sub-agent and its chat; then it is answered by its gate. */
const answering =
  (sessionId: string, name: string, tool: string, decision: ApprovalDecision) =>
  async (ev: ApprovalRequested): Promise<void> => {
    expect(await rowWhere((r) => r.gateId === ev.gateId)()).toMatchObject({
      runId: ev.runId,
      toolName: tool,
      subAgent: name,
      chatSessionId: sessionId,
    });
    expect(await durableApprovals.decide(ev.runId, decision, decision === "denied" ? "Not this file." : undefined, ev.gateId)).toEqual({ ok: true });
  };

describe("a chat turn with durable runs whose sub-agent needs approval", () => {
  it("Approve runs the sub-agent's call and the reply lands in the thread", async () => {
    const { config, fileOf } = delegation("approve", ["alpha"]);
    const id = await svc.createSession({ agentConfig: config });
    const events = await chatTurn(id, async (ev) => {
      expect(existsSync(fileOf("alpha"))).toBe(false);
      await answering(id, "alpha", "file-write", "approved")(ev);
    });
    expect(events.filter((e) => e._tag === "ApprovalRequested")).toHaveLength(1);
    expect(existsSync(fileOf("alpha"))).toBe(true);
    const session = svc.getSession(id)!;
    expect(session.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(session.turns[1]!.content).toContain("All done.");
    expect(session.pendingApprovals).toEqual([]);
    await svc.deleteSession(id);
  }, 30_000);

  it("Deny refuses the sub-agent's call and the turn still ends", async () => {
    const { config, fileOf } = delegation("deny", ["alpha"]);
    const id = await svc.createSession({ agentConfig: config });
    const events = await chatTurn(id, answering(id, "alpha", "file-write", "denied"));
    expect(events.filter((e) => e._tag === "ApprovalRequested")).toHaveLength(1);
    expect(existsSync(fileOf("alpha"))).toBe(false);
    expect(events.some((e) => e._tag === "StreamCompleted")).toBe(true);
    expect(svc.getSession(id)!.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    await svc.deleteSession(id);
  }, 30_000);

  it("a denied shell command does not run and the turn still ends", async () => {
    const { config, fileOf } = delegation("shell-deny", ["alpha"], { tool: "shell-execute" });
    const id = await svc.createSession({ agentConfig: config });
    const events = await chatTurn(id, answering(id, "alpha", "shell-execute", "denied"));
    expect(existsSync(fileOf("alpha"))).toBe(false);
    expect(events.some((e) => e._tag === "StreamCompleted")).toBe(true);
    await svc.deleteSession(id);
  }, 30_000);

  it("an approved shell command runs, and the sub-agent's next command asks again", async () => {
    const { config, fileOf } = delegation("shell-approve", ["alpha"], { tool: "shell-execute" });
    const [root, first, ...rest] = config.testScenario as Record<string, unknown>[];
    const second = { match: "WORK_alpha", toolCall: { name: "shell-execute", args: { command: `touch ${fileOf("second")}` } } };
    const id = await svc.createSession({ agentConfig: { ...config, testScenario: [root, first, second, ...rest] } });
    const asked: ApprovalRequested[] = [];
    await chatTurn(id, async (ev) => {
      asked.push(ev);
      expect(existsSync(fileOf("alpha"))).toBe(asked.length > 1);
      await answering(id, "alpha", "shell-execute", asked.length === 1 ? "approved" : "denied")(ev);
    });
    expect(asked.map((ev) => (ev.args as { command: string }).command)).toEqual([`touch ${fileOf("alpha")}`, `touch ${fileOf("second")}`]);
    expect(new Set(asked.map((ev) => ev.gateId)).size).toBe(2);
    expect(existsSync(fileOf("second"))).toBe(false);
    await svc.deleteSession(id);
  }, 30_000);

  it("two sub-agents waiting at once are answered one by one, by gate", async () => {
    const { config, fileOf } = delegation("parallel", ["alpha", "beta"]);
    const id = await svc.createSession({ agentConfig: config });
    const asked: ApprovalRequested[] = [];
    await chatTurn(id, async (ev) => {
      asked.push(ev);
      if (asked.length < 2) return;
      const mine = (await durableApprovals.listPending()).filter((r) => r.chatSessionId === id);
      expect(mine.map((r) => r.subAgent).sort()).toEqual(["alpha", "beta"]);
      expect(new Set(mine.map((r) => r.runId)).size).toBe(1);
      const beta = mine.find((r) => r.subAgent === "beta")!;
      expect(await durableApprovals.decide(beta.runId, "approved", undefined, beta.gateId)).toEqual({ ok: true });
      await until(() => existsSync(fileOf("beta")) || undefined, "beta's file");
      expect((await durableApprovals.listPending()).filter((r) => r.chatSessionId === id).map((r) => r.subAgent)).toEqual(["alpha"]);
      const alpha = mine.find((r) => r.subAgent === "alpha")!;
      expect(await durableApprovals.decide(alpha.runId, "denied", "no", alpha.gateId)).toEqual({ ok: true });
    });
    expect(asked).toHaveLength(2);
    expect(existsSync(fileOf("beta"))).toBe(true);
    expect(existsSync(fileOf("alpha"))).toBe(false);
    await svc.deleteSession(id);
  }, 30_000);

  it("a paused turn that is approved can go on to a sub-agent that asks in its turn", async () => {
    const { config, fileOf } = delegation("resumed", ["alpha"], { gated: ["spawn-agent", "file-write"] });
    const id = await svc.createSession({ agentConfig: config });
    const events = await chatTurn(id, () => undefined);
    const paused = events.find((e): e is Extract<ChatStreamEvent, { _tag: "StreamCompleted" }> => e._tag === "StreamCompleted")?.pendingApproval;
    expect(paused?.toolName).toBe("spawn-agent");

    // Approved from the desk: the decision is taken at once and the resumed run goes on by itself,
    // so the sub-agent it starts is answered meanwhile and the thread catches up when the run ends.
    expect(await durableApprovals.decide(paused!.runId, "approved", undefined, paused!.gateId)).toEqual({ ok: true });
    const asked = await subAgentRow("alpha");
    expect(asked).toMatchObject({ toolName: "file-write", chatSessionId: id });
    expect(await durableApprovals.decide(asked.runId, "approved", undefined, asked.gateId)).toEqual({ ok: true });
    await until(() => existsSync(fileOf("alpha")) || undefined, "alpha's file");
    await until(() => (svc.getSession(id)!.turns.length === 2 ? true : undefined), "the resumed turn's reply");
    expect(svc.getSession(id)!.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(svc.getSession(id)!.pendingApprovals).toEqual([]);
    await svc.deleteSession(id);
  }, 30_000);
});

/** Start a turn and wait until its sub-agent asks; `ended` resolves when the turn's stream ends. */
async function waitingTurn(service: ChatSessionService, tag: string, name: string) {
  const { config, fileOf } = delegation(tag, [name]);
  const id = await service.createSession({ agentConfig: config });
  const ended = (async () => {
    for await (const _ of service.chatStream(id, ROOT_PROMPT)) void _;
  })().then(
    () => "ended" as const,
    () => "ended" as const,
  );
  return { id, file: fileOf(name), row: await subAgentRow(name), ended };
}

/** The turn is over, nothing waits any more, and a late answer finds nobody. */
async function expectGone(turn: { readonly file: string; readonly row: PendingApprovalRow; readonly ended: Promise<"ended"> }): Promise<void> {
  expect(await Promise.race([turn.ended, new Promise((r) => setTimeout(() => r("still hanging"), 8_000))])).toBe("ended");
  expect(await rowWhere((r) => r.gateId === turn.row.gateId)()).toBeUndefined();
  expect(await durableApprovals.decide(turn.row.runId, "approved", undefined, turn.row.gateId)).toMatchObject({ ok: false, code: "not-found" });
  expect(existsSync(turn.file)).toBe(false);
}

describe("a chat that ends while its sub-agent waits", () => {
  it("Stop ends the turn and the wait", async () => {
    const turn = await waitingTurn(svc, "stop", "stopped");
    expect(svc.stopTurn(turn.id)).toBe(true);
    await expectGone(turn);
    expect(svc.isBusy(turn.id)).toBe(false);
    await svc.deleteSession(turn.id);
  }, 30_000);

  it("deleting the chat ends the turn and the wait", async () => {
    const turn = await waitingTurn(svc, "delete", "deleted");
    expect(await svc.deleteSession(turn.id)).toBe(true);
    await expectGone(turn);
    expect(svc.isBusy(turn.id)).toBe(false);
    expect(svc.getSession(turn.id)).toBeNull();
  }, 30_000);

  /** A paused turn the person approved in the chat; the resumed run's sub-agent now waits. It has no stream to abort. */
  async function waitingResumedTurn(tag: string, name: string) {
    const { config, fileOf } = delegation(tag, [name], { gated: ["spawn-agent", "file-write"] });
    const id = await svc.createSession({ agentConfig: config });
    await chatTurn(id, () => undefined);
    const paused = svc.getSession(id)!.pendingApprovals[0]!;
    const started = await svc.approvals.startResolve(id, paused.runId, "approved");
    if (!started.ok) throw new Error(started.message);
    const ended = (async () => {
      for await (const _ of started.events) void _;
      return "ended" as const;
    })();
    return { id, file: fileOf(name), row: await subAgentRow(name), ended };
  }

  it("Stop ends an approved run whose sub-agent waits", async () => {
    const turn = await waitingResumedTurn("stop-resumed", "stopped-late");
    expect(requestChatInterrupt(svc, turn.id, "stop").accepted).toBe(true);
    await expectGone(turn);
    expect(svc.isBusy(turn.id)).toBe(false);
    await svc.deleteSession(turn.id);
  }, 30_000);

  it("deleting the chat ends an approved run whose sub-agent waits", async () => {
    const turn = await waitingResumedTurn("delete-resumed", "deleted-late");
    expect(await svc.deleteSession(turn.id)).toBe(true);
    await expectGone(turn);
    expect(svc.isBusy(turn.id)).toBe(false);
    expect(getChatTurns(db, turn.id)).toEqual([]);
  }, 30_000);

  it("server shutdown ends the turn and the wait", async () => {
    const own = new ChatSessionService(db);
    const turn = await waitingTurn(own, "shutdown", "shut");
    await own.disposeAll();
    await expectGone(turn);
    expect(own.isBusy(turn.id)).toBe(false);
  }, 30_000);
});

describe("a desk run with durable runs whose sub-agent needs approval", () => {
  const inRunner = <A>(use: (runner: typeof CortexRunnerService.Service) => Promise<A>): Promise<A> => {
    const runDb = new Database(":memory:");
    applySchema(runDb);
    const ingest = CortexIngestServiceLive(runDb).pipe(Layer.provide(CortexEventBridgeLive));
    const live = CortexRunnerServiceLive.pipe(Layer.provide(Layer.merge(CortexStoreServiceLive(runDb), ingest)));
    return Effect.runPromise(Effect.flatMap(CortexRunnerService, (r) => Effect.promise(() => use(r))).pipe(Effect.provide(live)));
  };
  type Runner = typeof CortexRunnerService.Service;
  const start = (runner: Runner, d: Delegation) => Effect.runPromise(runner.start({ ...d.config, prompt: ROOT_PROMPT } as never));
  const ended = (runner: Runner, runId: string, ms?: number) =>
    until(async () => !(await Effect.runPromise(runner.getActive())).has(runId) || undefined, "the desk run to end", ms);

  // Known framework gap: the live gate (runtime `engine/human-gate.ts` `ask`) puts `ApprovalRequested`
  // on a run's stream only, never on the bus, so `ingest-service.ts` cannot push the refresh that
  // the toast, Beacon and the run view wait for (only the Runs page strip polls). Drop `.failing` once the gate publishes the event.
  it.failing("the open UI is told to refresh its approvals when the sub-agent starts to wait", () =>
    inRunner(async (runner) => {
      const changes: string[] = [];
      installResourceEventEmitter((resource, action) => void changes.push(`${resource}:${action}`));
      try {
        const d = delegation("desk-refresh", ["desk-seen"]);
        const { runId } = await start(runner, d);
        const row = await subAgentRow("desk-seen");
        await new Promise((r) => setTimeout(r, 500));
        const pushed = [...changes];
        await durableApprovals.decide(row.runId, "denied", "no", row.gateId);
        await ended(runner, runId);
        expect(pushed).toContain("approvals:ApprovalRequested");
      } finally {
        installResourceEventEmitter(null);
      }
    }), 30_000);

  it("Approve by gate runs the sub-agent's call and the run finishes", () =>
    inRunner(async (runner) => {
      const d = delegation("desk", ["desk-kid"]);
      const { runId, agentId } = await start(runner, d);
      const row = await subAgentRow("desk-kid");
      expect(row).toMatchObject({ runId, agentId, toolName: "file-write" });
      await Effect.runPromise(runner.approveApproval(row.runId as never, undefined, row.gateId));
      await ended(runner, runId);
      expect(existsSync(d.fileOf("desk-kid"))).toBe(true);
      expect(await rowWhere((r) => r.agentId === agentId)()).toBeUndefined();
    }), 30_000);

  it("a paused desk run that is approved can go on to a sub-agent that asks in its turn", () =>
    inRunner(async (runner) => {
      const d = delegation("desk-resumed", ["desk-late"], { gated: ["spawn-agent", "file-write"] });
      const { runId, agentId } = await start(runner, d);
      const paused = await until(rowWhere((r) => r.agentId === agentId), "the paused run");
      expect(paused.toolName).toBe("spawn-agent");
      await ended(runner, runId); // the run that watched its agent for live waits is over

      const resumed = durableApprovals.decide(paused.runId, "approved", undefined, paused.gateId);
      const asked = await subAgentRow("desk-late");
      expect(await durableApprovals.decide(asked.runId, "approved", undefined, asked.gateId)).toEqual({ ok: true });
      expect(await resumed).toEqual({ ok: true });
      await until(() => (existsSync(d.fileOf("desk-late")) ? true : undefined), "desk-late file written");
      expect(existsSync(d.fileOf("desk-late"))).toBe(true);
      expect(durableApprovals.get(paused.runId)).toBeUndefined();
    }), 30_000);

  it("a continued desk run can go on to a sub-agent that asks in its turn", () =>
    inRunner(async (runner) => {
      const d = delegation("desk-continued", ["desk-cont"]);
      const parent = { ...d, config: { ...d.config, testScenario: [{ text: "Not finished." }] } };
      const { runId, agentId } = await start(runner, parent);
      await ended(runner, runId);
      // Make the finished run one that can be continued (what a loop stop leaves).
      const dbPath = join(root, "durable-desk-continued", "runs.db");
      const [record] = await Effect.runPromise(listDurableRuns({ dbPath }));
      await Effect.runPromise(
        Effect.flatMap(RunStoreService, (s) =>
          s.setLoopStop(record!.runId, { reason: "loop_detected:repeat", toolsDone: [], unfinished: ["finish"], iteration: 1 }),
        ).pipe(Effect.provide(RunStoreLive(dbPath))),
      );
      const launch = { ...d.config, prompt: ROOT_PROMPT } as never;
      const crashed = { runId, agentId, name: null, startedAt: 0, durableRunId: record!.runId, checkpointIteration: 0, updatedAt: 0, launch };
      const continued = await Effect.runPromise(runner.resumeCrashed(crashed, { note: "ROOT_TRIGGER: go on." }));
      const row = await subAgentRow("desk-cont");
      expect(row).toMatchObject({ runId: continued.runId, agentId, toolName: "file-write" });
      expect(await durableApprovals.decide(row.runId, "approved", undefined, row.gateId)).toEqual({ ok: true });
      await ended(runner, continued.runId);
      expect(existsSync(d.fileOf("desk-cont"))).toBe(true);
      expect(await rowWhere((r) => r.agentId === agentId)()).toBeUndefined();
    }), 30_000);

  for (const verb of ["stop", "terminate"] as const) {
    it(`${verb} while the sub-agent waits ends the run and the wait`, () =>
      inRunner(async (runner) => {
        const name = `desk-${verb}`;
        const d = delegation(name, [name]);
        const { runId } = await start(runner, d);
        const row = await subAgentRow(name);
        await Effect.runPromise(runner[verb](runId as never) as Effect.Effect<unknown>);
        await ended(runner, runId, 12_000);
        expect(await rowWhere((r) => r.gateId === row.gateId)()).toBeUndefined();
        expect(await durableApprovals.decide(row.runId, "approved", undefined, row.gateId)).toMatchObject({ ok: false, code: "not-found" });
        expect(existsSync(d.fileOf(name))).toBe(false);
      }), 30_000);
  }
});

describe("a bot run with durable runs", () => {
  // A bot takes no scripted model (`build-path-parity.test.ts`), so its sub-agent cannot be driven
  // here: this pins that the run's own agent is a live source while the run lasts, and only then.
  it("watches its agent for live waits as a durable one, until the run ends", async () => {
    const botDb = new Database(":memory:");
    applySchema(botDb);
    const { testScenario: _none, ...config } = delegation("bot", ["bot-kid"]).config;
    createGatewayAgent(botDb, "bot-1", "Bot", JSON.stringify({ ...config, prompt: "hello" }), null);
    const watched: string[] = [];
    const watchLive = durableApprovals.watchLive;
    const spy = spyOn(durableApprovals, "watchLive").mockImplementation((source) => {
      watched.push(`watch:${source.agentId}:durable=${source.durable}`);
      const off = watchLive(source);
      return () => {
        watched.push(`unwatch:${source.agentId}`);
        off();
      };
    });
    const gateway = new GatewayProcessManager(botDb, CortexIngestServiceLive(botDb).pipe(Layer.provide(CortexEventBridgeLive)));
    try {
      const started = await gateway.triggerNow("bot-1");
      if ("error" in started) throw new Error(started.error);
      await until(() => (watched.length === 2 ? true : undefined), "the bot run to end");
      expect(watched).toEqual([`watch:${started.agentId}:durable=true`, `unwatch:${started.agentId}`]);
    } finally {
      spy.mockRestore();
      gateway.destroy();
    }
  }, 30_000);
});

describe("a durable agent as a live source: only its sub-agents' rows", () => {
  /** Lists what the framework lists for a durable agent: its live waits first, then every paused run of the store. */
  const durableAgent = (calls: string[]): LiveApprovableAgent =>
    ({
      listPendingApprovals: async () => [
        { runId: "run-1", gateId: "live-gate", toolName: "file-write", args: {}, subAgent: "kid", task: "", updatedAt: 0 },
        { runId: "run-1", gateId: "paused-gate", toolName: "spawn-agent", args: {}, task: "", updatedAt: 0 },
        { runId: "other-chat-run", gateId: "other-gate", toolName: "file-write", args: {}, task: "", updatedAt: 0 },
      ],
      approveRun: async (runId: string, o?: { gateId?: string }) => (calls.push(`approve:${runId}:${o?.gateId}`), {} as never),
      denyRun: async (runId: string, _r: string, o?: { gateId?: string }) => (calls.push(`deny:${runId}:${o?.gateId}`), {} as never),
      listPendingInteractions: async () => [
        { runId: "other-chat-run", interactionId: "q1", kind: "choice", prompt: "?", schema: {}, task: "", updatedAt: 0 },
      ],
      respondToInteraction: async (runId: string) => (calls.push(`respond:${runId}`), {} as never),
    }) as unknown as LiveApprovableAgent;
  const build = { approvalPolicy: { mode: "detach" }, durableRuns: { enabled: true }, rawConfig: { userInteraction: true } };

  it("leaves the paused runs of the shared store to their owners", async () => {
    const calls: string[] = [];
    const unwatch = durableApprovals.watchLiveWaits(build, { agentId: "chat-agent", agent: durableAgent(calls), chatSessionId: "s1" });
    try {
      const mine = (await durableApprovals.listPending()).filter((r) => r.chatSessionId === "s1");
      expect(mine.map((r) => r.gateId)).toEqual(["live-gate"]);
      expect((await durableApprovals.decide("other-chat-run", "approved", undefined, "other-gate")).ok).toBe(false);
      expect((await durableApprovals.decide("other-chat-run", "approved")).ok).toBe(false);
      expect(await durableApprovals.listLiveInteractions()).toEqual([]);
      expect((await durableApprovals.answerLiveInteraction("other-chat-run", "q1", "a")).ok).toBe(false);
      expect(calls).toEqual([]);
      // Without a gate the answer is still aimed at the wait that was found.
      expect(await durableApprovals.decide("run-1", "denied", "no")).toEqual({ ok: true });
      expect(calls).toEqual(["deny:run-1:live-gate"]);
    } finally {
      unwatch();
    }
    expect((await durableApprovals.decide("run-1", "approved", undefined, "live-gate")).ok).toBe(false);
  });

  it("an answer to a live gate leaves the paused entry of the same run id as it is", async () => {
    const calls: string[] = [];
    const decided: string[] = [];
    const unwatch = durableApprovals.watchLiveWaits(build, { agentId: "chat-agent", agent: durableAgent(calls), chatSessionId: "s1" });
    durableApprovals.register({
      agentId: "chat-agent",
      durableRunId: "run-1",
      startedAt: 0,
      owner: {
        kind: "chat",
        sessionId: "s1",
        gate: { gateId: "paused-gate", toolName: "spawn-agent", args: {} },
        decide: async (d) => (decided.push(d), { ok: true }),
      },
    });
    try {
      expect(await durableApprovals.decide("run-1", "approved", undefined, "live-gate")).toEqual({ ok: true });
      expect(calls).toEqual(["approve:run-1:live-gate"]);
      expect(decided).toEqual([]);
      expect(durableApprovals.get("run-1")).toBeDefined();
      // The paused gate is still its owner's to answer.
      expect(await durableApprovals.decide("run-1", "denied", undefined, "paused-gate")).toEqual({ ok: true });
      expect(decided).toEqual(["denied"]);
      expect(calls).toHaveLength(1);
    } finally {
      unwatch();
      await durableApprovals.finalize("run-1");
    }
  });

  it("a build that asks nobody registers nothing", async () => {
    const calls: string[] = [];
    const unwatch = durableApprovals.watchLiveWaits({ approvalPolicy: { mode: "block" }, durableRuns: { enabled: true } }, { agentId: "a", agent: durableAgent(calls) });
    expect((await durableApprovals.decide("run-1", "approved", undefined, "live-gate")).ok).toBe(false);
    unwatch();
  });
});
