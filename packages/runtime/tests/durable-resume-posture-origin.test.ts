// Run: bun run repo test packages/runtime/tests/durable-resume-posture-origin.test.ts
//
// HIL Round 4B pin: durable runs must persist `toolPosture` and `origin` on
// `RunRecord` (migrating legacy SQLite DBs cleanly) and forward both across
// `decideAndResumeRun` (`approveRun` / `denyRun`), `respondToInteraction`,
// `resumeRun` (same-run and `newRun`), and `fork` so resumed `AgentStarted`
// and `run-started` trace events preserve exact `toolPosture` and `origin`.
//
// RED-ON-CUT:
//  - drop `tool_posture` / `origin` migration in services/run-store-schema.ts -> legacy migration test fails.
//  - drop `toolPosture` / `origin` forwarding in agent/durable-facade.ts and
//    fallback in agent/run-durable.ts -> approveRun/denyRun/respondToInteraction/resumeRun/fork tests fail.
//  - drop `readToolPosture`/`resolveRunOrigin` in engine/execute-stream.ts -> streamed pause/resume test fails.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "@reactive-agents/runtime-shim";
import { loadTrace, type TraceEvent } from "@reactive-agents/trace";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { RunOrigin } from "@reactive-agents/core";
import { ReactiveAgents } from "../src/builder.js";
import type { ToolPosture } from "../src/chat/todo-seed.js";
import { RunStoreLive, RunStoreService } from "../src/services/run-store.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";

const TASK = "run the gated action";
const DONE: TestTurn = { text: "FINAL ANSWER: done" };
const GATED: readonly TestTurn[] = [
  { toolCall: { name: "risky-tool", args: { input: "go" } } },
  DONE,
];
const ASKING: readonly TestTurn[] = [
  {
    toolCall: {
      name: "request_user_input",
      args: { kind: "choice", prompt: "Pick one", schema: { options: ["red", "blue"] } },
    },
  },
  { match: "blue", text: "FINAL ANSWER: picked blue" },
  DONE,
];

interface StartedEventSummary {
  readonly origin: string | undefined;
  readonly toolPosture: unknown;
}

async function readRunStartedTraces(traceDir: string): Promise<StartedEventSummary[]> {
  let names: string[] = [];
  try {
    names = await readdir(traceDir);
  } catch {
    return [];
  }
  const events: TraceEvent[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".jsonl")) continue;
    events.push(...(await loadTrace(join(traceDir, name))).events);
  }
  const out: StartedEventSummary[] = [];
  for (const ev of events) {
    if (ev.kind !== "run-started") continue;
    const cfg = ev.config as { builder?: Record<string, unknown> } | undefined;
    out.push({
      origin: ev.origin,
      toolPosture: cfg?.builder?.["toolPosture"],
    });
  }
  return out;
}

function buildDurableAgent(opts: {
  readonly durableDir: string;
  readonly traceDir: string;
  readonly script: readonly TestTurn[];
  readonly store?: ReturnType<typeof makeInMemoryRunStore>;
}) {
  return ReactiveAgents.create()
    .withName("durable-posture-origin-pin")
    .withProvider("test")
    .withModel("test")
    .withSystemPrompt("You are precise.")
    .withTestScenario([...opts.script])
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
          handler: () => Effect.succeed("ok"),
        },
      ],
    })
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(6)
    .withDurableRuns({
      dir: opts.durableDir,
      ...(opts.store !== undefined ? { store: opts.store } : {}),
    })
    .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" })
    .withUserInteraction()
    .withObservability({ tracing: { dir: opts.traceDir } })
    .build();
}

describe("RunStore SQLite migration for tool_posture and origin", () => {
  it("migrates a legacy runs table lacking tool_posture and origin cleanly, reads nulls as undefined, and round-trips new values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-legacy-runstore-"));
    const dbPath = join(dir, "runs.db");
    try {
      // Seed a legacy SQLite DB with all pre-R4B columns, omitting tool_posture and origin.
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE runs (
          run_id              TEXT PRIMARY KEY,
          agent_id            TEXT NOT NULL,
          task                TEXT NOT NULL,
          status              TEXT NOT NULL,
          config_hash         TEXT NOT NULL,
          created_at          INTEGER NOT NULL,
          updated_at          INTEGER NOT NULL,
          user_id             TEXT,
          org_id              TEXT,
          forked_from         TEXT,
          forked_at_iteration INTEGER,
          continued_from      TEXT,
          workspace           TEXT,
          model_override      TEXT,
          loop_stop_json      TEXT
        )
      `);
      legacy
        .query(
          `INSERT INTO runs (run_id, agent_id, task, status, config_hash, created_at, updated_at)
           VALUES (?, ?, ?, 'paused', ?, 100, 100)`,
        )
        .run("legacy-1", "agent-a", "old task", "hash-a");
      legacy.close();

      // Open through RunStoreLive — must migrate idempotently without failing.
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const legacyRow = yield* store.getRun("legacy-1");
          yield* store.createRun({
            runId: "fresh-1",
            agentId: "agent-a",
            task: "new task",
            configHash: "hash-a",
            toolPosture: "edits-only",
            origin: "gateway",
          });
          const freshRow = yield* store.getRun("fresh-1");
          return { legacyRow, freshRow };
        }).pipe(Effect.provide(RunStoreLive(dbPath))),
      );

      expect(result.legacyRow?.runId).toBe("legacy-1");
      expect(result.legacyRow?.toolPosture).toBeUndefined();
      expect(result.legacyRow?.origin).toBeUndefined();
      expect(result.freshRow?.toolPosture).toBe("edits-only");
      expect(result.freshRow?.origin).toBe("gateway");

      // Re-opening is idempotent and invalid cell values narrow to undefined.
      const db = new Database(dbPath);
      const cols = db
        .query("PRAGMA table_info(runs)")
        .all()
        .map((c) => (c as { name: string }).name);
      expect(cols).toContain("tool_posture");
      expect(cols).toContain("origin");
      db.query("UPDATE runs SET tool_posture = 'not-a-posture', origin = 'not-an-origin' WHERE run_id = ?").run(
        "legacy-1",
      );
      db.close();

      const invalidRow = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          return yield* store.getRun("legacy-1");
        }).pipe(Effect.provide(RunStoreLive(dbPath))),
      );
      expect(invalidRow?.toolPosture).toBeUndefined();
      expect(invalidRow?.origin).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("durable pause -> resume preserves toolPosture and origin", () => {
  it("approval pause -> approveRun (fresh agent) preserves exact toolPosture and origin on AgentStarted and run-started trace", async () => {
    const root = mkdtempSync(join(tmpdir(), "ra-resume-approve-posture-"));
    const durableDir = join(root, "durable");
    const trace1 = join(root, "traces-1");
    const trace2 = join(root, "traces-2");
    try {
      const posture: ToolPosture = "require-approval";
      const origin: RunOrigin = "gateway";

      const initialAgent = await buildDurableAgent({ durableDir, traceDir: trace1, script: GATED });
      let runId = "";
      try {
        const paused = await initialAgent.run(TASK, { toolPosture: posture, origin });
        expect(paused.status).toBe("awaiting-approval");
        runId = paused.pendingApproval?.runId ?? "";
        expect(runId.length).toBeGreaterThan(0);

        const persisted = (await initialAgent.listRuns()).find((r) => r.runId === runId);
        expect(persisted?.toolPosture).toBe(posture);
        expect(persisted?.origin).toBe(origin);
      } finally {
        await initialAgent.dispose();
      }

      const resumedAgent = await buildDurableAgent({ durableDir, traceDir: trace2, script: [DONE] });
      const busStarted: StartedEventSummary[] = [];
      try {
        await resumedAgent.subscribe("AgentStarted", (ev) => {
          const cfg = ev.config as { builder?: Record<string, unknown> } | undefined;
          busStarted.push({
            origin: ev.origin,
            toolPosture: cfg?.builder?.["toolPosture"],
          });
        });
        const resumed = await resumedAgent.approveRun(runId);
        expect(resumed.success).toBe(true);
      } finally {
        await resumedAgent.dispose();
      }

      expect(busStarted).toHaveLength(1);
      expect(busStarted[0]?.toolPosture).toBe(posture);
      expect(busStarted[0]?.origin).toBe(origin);

      const traceStarted = await readRunStartedTraces(trace2);
      expect(traceStarted).toHaveLength(1);
      expect(traceStarted[0]?.toolPosture).toBe(posture);
      expect(traceStarted[0]?.origin).toBe(origin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("approval pause -> denyRun preserves exact toolPosture and origin on resumed run-started trace", async () => {
    const root = mkdtempSync(join(tmpdir(), "ra-resume-deny-posture-"));
    const durableDir = join(root, "durable");
    const trace1 = join(root, "traces-1");
    const trace2 = join(root, "traces-2");
    try {
      const posture: ToolPosture = "edits-only";
      const origin: RunOrigin = "cortex-chat";

      const initialAgent = await buildDurableAgent({ durableDir, traceDir: trace1, script: GATED });
      let runId = "";
      try {
        const paused = await initialAgent.run(TASK, { toolPosture: posture, origin });
        expect(paused.status).toBe("awaiting-approval");
        runId = paused.pendingApproval?.runId ?? "";
      } finally {
        await initialAgent.dispose();
      }

      const resumedAgent = await buildDurableAgent({ durableDir, traceDir: trace2, script: [DONE] });
      try {
        const resumed = await resumedAgent.denyRun(runId, "denied by human");
        expect(resumed.status).toBeUndefined();
      } finally {
        await resumedAgent.dispose();
      }

      const traceStarted = await readRunStartedTraces(trace2);
      expect(traceStarted).toHaveLength(1);
      expect(traceStarted[0]?.toolPosture).toBe(posture);
      expect(traceStarted[0]?.origin).toBe(origin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("streamed durable run -> approval pause -> approveRun preserves toolPosture and origin", async () => {
    const root = mkdtempSync(join(tmpdir(), "ra-stream-approve-posture-"));
    const durableDir = join(root, "durable");
    const trace1 = join(root, "traces-1");
    const trace2 = join(root, "traces-2");
    try {
      const posture: ToolPosture = "edits-only";
      const origin: RunOrigin = "scheduled";

      const initialAgent = await buildDurableAgent({ durableDir, traceDir: trace1, script: GATED });
      let runId = "";
      try {
        for await (const ev of initialAgent.runStream(TASK, { toolPosture: posture, origin })) {
          if (ev._tag === "StreamCompleted" && ev.pendingApproval) {
            runId = ev.pendingApproval.runId;
          }
        }
        expect(runId.length).toBeGreaterThan(0);
        const persisted = (await initialAgent.listRuns()).find((r) => r.runId === runId);
        expect(persisted?.toolPosture).toBe(posture);
        expect(persisted?.origin).toBe(origin);
      } finally {
        await initialAgent.dispose();
      }

      const resumedAgent = await buildDurableAgent({ durableDir, traceDir: trace2, script: [DONE] });
      try {
        const resumed = await resumedAgent.approveRun(runId);
        expect(resumed.success).toBe(true);
      } finally {
        await resumedAgent.dispose();
      }

      const traceStarted = await readRunStartedTraces(trace2);
      expect(traceStarted).toHaveLength(1);
      expect(traceStarted[0]?.toolPosture).toBe(posture);
      expect(traceStarted[0]?.origin).toBe(origin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("interaction pause -> respondToInteraction preserves exact toolPosture and origin", async () => {
    const root = mkdtempSync(join(tmpdir(), "ra-interaction-posture-"));
    const durableDir = join(root, "durable");
    const trace1 = join(root, "traces-1");
    const trace2 = join(root, "traces-2");
    try {
      const posture: ToolPosture = "read-only";
      const origin: RunOrigin = "eval";

      const initialAgent = await buildDurableAgent({ durableDir, traceDir: trace1, script: ASKING });
      let runId = "";
      let interactionId = "";
      try {
        const paused = await initialAgent.run(TASK, { toolPosture: posture, origin });
        expect(paused.status).toBe("awaiting-interaction");
        runId = paused.pendingInteraction?.runId ?? "";
        interactionId = paused.pendingInteraction?.interactionId ?? "";
        expect(runId.length).toBeGreaterThan(0);
        expect(interactionId.length).toBeGreaterThan(0);

        const persisted = (await initialAgent.listRuns()).find((r) => r.runId === runId);
        expect(persisted?.toolPosture).toBe(posture);
        expect(persisted?.origin).toBe(origin);
      } finally {
        await initialAgent.dispose();
      }

      const resumedAgent = await buildDurableAgent({ durableDir, traceDir: trace2, script: ASKING.slice(1) });
      try {
        const resumed = await resumedAgent.respondToInteraction(runId, interactionId, "blue");
        expect(resumed.output).toContain("picked blue");
      } finally {
        await resumedAgent.dispose();
      }

      const traceStarted = await readRunStartedTraces(trace2);
      expect(traceStarted).toHaveLength(1);
      expect(traceStarted[0]?.toolPosture).toBe(posture);
      expect(traceStarted[0]?.origin).toBe(origin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("resumeRun (same-run and newRun continuation) and fork preserve exact toolPosture and origin", async () => {
    const root = mkdtempSync(join(tmpdir(), "ra-resume-fork-posture-"));
    const durableDir = join(root, "durable");
    const trace1 = join(root, "traces-1");
    const traceResume = join(root, "traces-resume");
    const traceCont = join(root, "traces-cont");
    const traceFork = join(root, "traces-fork");
    try {
      const posture: ToolPosture = "answer-for-me";
      const origin: RunOrigin = "gateway";

      // Capture a durable run with a checkpoint (via approval pause).
      const initialAgent = await buildDurableAgent({ durableDir, traceDir: trace1, script: GATED });
      let runId = "";
      try {
        const paused = await initialAgent.run(TASK, { toolPosture: posture, origin });
        expect(paused.status).toBe("awaiting-approval");
        runId = paused.pendingApproval?.runId ?? "";
      } finally {
        await initialAgent.dispose();
      }

      // 1. fork()
      const forkAgent = await buildDurableAgent({ durableDir, traceDir: traceFork, script: [DONE] });
      try {
        const forked = await forkAgent.fork(runId);
        expect(forked.runId).toBeDefined();
        const forkedRow = (await forkAgent.listRuns()).find((r) => r.runId === forked.runId);
        expect(forkedRow?.toolPosture).toBe(posture);
        expect(forkedRow?.origin).toBe(origin);
      } finally {
        await forkAgent.dispose();
      }
      const forkTraces = await readRunStartedTraces(traceFork);
      expect(forkTraces).toHaveLength(1);
      expect(forkTraces[0]?.toolPosture).toBe(posture);
      expect(forkTraces[0]?.origin).toBe(origin);

      // 2. resumeRun(runId, { newRun: true })
      const contAgent = await buildDurableAgent({ durableDir, traceDir: traceCont, script: [DONE] });
      try {
        const cont = await contAgent.resumeRun(runId, { newRun: true });
        expect(cont.runId).toBeDefined();
        const contRow = (await contAgent.listRuns()).find((r) => r.runId === cont.runId);
        expect(contRow?.toolPosture).toBe(posture);
        expect(contRow?.origin).toBe(origin);
      } finally {
        await contAgent.dispose();
      }
      const contTraces = await readRunStartedTraces(traceCont);
      expect(contTraces).toHaveLength(1);
      expect(contTraces[0]?.toolPosture).toBe(posture);
      expect(contTraces[0]?.origin).toBe(origin);

      // 3. resumeRun(runId) same-run
      const resumeAgent = await buildDurableAgent({ durableDir, traceDir: traceResume, script: [DONE] });
      try {
        await resumeAgent.resumeRun(runId);
      } finally {
        await resumeAgent.dispose();
      }
      const resumeTraces = await readRunStartedTraces(traceResume);
      expect(resumeTraces).toHaveLength(1);
      expect(resumeTraces[0]?.toolPosture).toBe(posture);
      expect(resumeTraces[0]?.origin).toBe(origin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("in-memory RunStore also preserves toolPosture and origin across approval pause -> approveRun", async () => {
    const root = mkdtempSync(join(tmpdir(), "ra-inmem-posture-"));
    const durableDir = join(root, "durable");
    const traceDir = join(root, "traces");
    const store = makeInMemoryRunStore();
    try {
      const agent = await buildDurableAgent({ durableDir, traceDir, script: GATED, store });
      try {
        const paused = await agent.run(TASK, { toolPosture: "explicit", origin: "cortex-chat" });
        expect(paused.status).toBe("awaiting-approval");
        const runId = paused.pendingApproval?.runId ?? "";
        const persisted = (await agent.listRuns()).find((r) => r.runId === runId);
        expect(persisted?.toolPosture).toBe("explicit");
        expect(persisted?.origin).toBe("cortex-chat");

        const busStarted: StartedEventSummary[] = [];
        await agent.subscribe("AgentStarted", (ev) => {
          const cfg = ev.config as { builder?: Record<string, unknown> } | undefined;
          busStarted.push({
            origin: ev.origin,
            toolPosture: cfg?.builder?.["toolPosture"],
          });
        });
        const resumed = await agent.approveRun(runId);
        expect(resumed.success).toBe(true);
        expect(busStarted).toHaveLength(1);
        expect(busStarted[0]?.toolPosture).toBe("explicit");
        expect(busStarted[0]?.origin).toBe("cortex-chat");
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
