// Run: bun run repo test apps/cortex/server/tests/run-receipt-resumed.test.ts
/**
 * A run that ends on a second call keeps its receipt too (`services/run-receipt.ts`): a desk run
 * resumed after an approval gate or an answered question, a desk Continue, a desk Fork, and a chat
 * Continue. Each case drives the real runner or chat service on the scripted `test` provider and
 * reads the receipt back through `GET /api/runs/:runId/receipt`.
 *
 * Also here: what the route answers when ingest's secret scrubbing changed a stored receipt.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { generateReceiptKeyPair, listDurableRuns, RunStoreLive, RunStoreService, signReceipt } from "@reactive-agents/runtime";
import { runsRouter } from "../api/runs.js";
import { createCortexRuntime } from "../runtime.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { CortexIngestService } from "../services/ingest-service.js";
import { findLoopStoppedRuns } from "../services/loop-stopped-runs.js";
import { parseResumeInput } from "../services/loop-stop-resume.js";
import { RUN_RECEIPT_EVENT, storeRunReceipt } from "../services/run-receipt.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { clearRevealedSecrets, registerRevealedSecrets, SCRUBBED } from "../services/secret-scrub.js";
import { defaultCortexConfig } from "../types.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath, tmpDir } from "./helpers/tmp-db.js";

const dbPaths: string[] = [];
afterAll(() => {
  for (const p of dbPaths) rmDbFiles(p);
  rmTmpDirs();
});

const STOP = { reason: "loop_detected:repeat", toolsDone: [], unfinished: ["finish"], iteration: 2 };

const waitFor = async (check: () => boolean | Promise<boolean>, tries = 400) => {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A Cortex runtime over its own database, with the runs router and receipt readers. */
async function desk(tag: string) {
  const dbPath = tmpDbPath(tag);
  dbPaths.push(dbPath);
  const runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath });
  const runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runtime.runnerLayer)));
  const app = new Elysia().use(runsRouter(runtime.storeLayer, runtime.runnerLayer));
  const receiptRows = (runId: string) =>
    runtime.rawDb.prepare("SELECT payload FROM cortex_events WHERE run_id = ? AND type = ?").all(runId, RUN_RECEIPT_EVENT) as { payload: string }[];
  const allReceiptRuns = () =>
    (runtime.rawDb.prepare("SELECT run_id FROM cortex_events WHERE type = ?").all(RUN_RECEIPT_EVENT) as { run_id: string }[]).map((r) => r.run_id);
  const status = (runId: string) => (runtime.rawDb.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(runId) as { status: string } | null)?.status;
  const settled = (runId: string) => waitFor(async () => status(runId) !== "live" && status(runId) !== undefined && !(await Effect.runPromise(runner.getActive())).has(runId));
  const get = async (runId: string) => {
    const res = await app.handle(new Request(`http://localhost/api/runs/${runId}/receipt`));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const post = (path: string, body: unknown) =>
    app.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { runtime, runner, receiptRows, allReceiptRuns, settled, get, post, close: () => runtime.rawDb.close() };
}

describe("desk run resumed after a gate keeps its receipt under the Cortex run id", () => {
  it("approval gate: none while paused, one after Approve", async () => {
    const d = await desk("receipt-approve");
    const ws = tmpDir("receipt-approve-ws");
    const { runId } = await Effect.runPromise(
      d.runner.start({
        provider: "test",
        prompt: "write the file",
        strategy: "reactive",
        maxIterations: 4,
        tools: ["file-write"],
        workspace: ws,
        durableRuns: { enabled: true, dir: join(ws, "durable") },
        approvalPolicy: { tools: ["file-write"], mode: "detach" },
        testScenario: [{ toolCall: { name: "file-write", args: { path: join(ws, "gated.txt"), content: "hi" } } }, { text: "wrote it" }],
      }),
    );
    let pending: readonly { runId: string }[] = [];
    await waitFor(async () => (pending = await Effect.runPromise(d.runner.listPendingApprovals())).length > 0);
    expect(pending).toHaveLength(1);
    expect(d.receiptRows(runId)).toEqual([]);
    expect(await d.get(runId)).toMatchObject({ status: 200, body: { receipt: null, reason: "no-receipt" } });

    await Effect.runPromise(d.runner.approveApproval(pending[0]!.runId as never));
    await waitFor(() => d.receiptRows(runId).length > 0);
    expect(d.receiptRows(runId)).toHaveLength(1);
    // Filed under the Cortex run id (where the run's events are), not the durable run id.
    expect(d.allReceiptRuns()).toEqual([runId]);
    const { status, body } = await d.get(runId);
    expect(status).toBe(200);
    expect(body.signature).toBe("unsigned");
    d.close();
  }, 45_000);

  it("approval gate: Deny ends the run and its receipt is kept", async () => {
    const d = await desk("receipt-deny");
    const ws = tmpDir("receipt-deny-ws");
    const { runId } = await Effect.runPromise(
      d.runner.start({
        provider: "test",
        prompt: "write the file",
        strategy: "reactive",
        maxIterations: 4,
        tools: ["file-write"],
        workspace: ws,
        durableRuns: { enabled: true, dir: join(ws, "durable") },
        approvalPolicy: { tools: ["file-write"], mode: "detach" },
        testScenario: [{ toolCall: { name: "file-write", args: { path: join(ws, "gated.txt"), content: "hi" } } }, { text: "did not write it" }],
      }),
    );
    let pending: readonly { runId: string }[] = [];
    await waitFor(async () => (pending = await Effect.runPromise(d.runner.listPendingApprovals())).length > 0);
    await Effect.runPromise(d.runner.denyApproval(pending[0]!.runId as never, "no"));
    await waitFor(() => d.receiptRows(runId).length > 0);
    expect(d.allReceiptRuns()).toEqual([runId]);
    d.close();
  }, 45_000);

  it("answered question (request_user_input): none while waiting, one after the answer", async () => {
    const d = await desk("receipt-question");
    const { runId } = await Effect.runPromise(
      d.runner.start({
        provider: "test",
        prompt: "help me choose",
        durableRuns: { enabled: true, dir: tmpDir("receipt-question-durable") },
        testScenario: [
          { toolCall: { name: "request_user_input", args: { kind: "choice", prompt: "Which option?", schema: { options: ["red", "blue"] } } } },
          { match: "blue", text: "You picked blue. FINAL." },
          { text: "fallback" },
        ],
      }),
    );
    let pending: readonly { runId: string; interactionId: string }[] = [];
    await waitFor(async () => (pending = await Effect.runPromise(d.runner.listPendingInteractions())).length > 0);
    expect(pending).toHaveLength(1);
    expect(d.receiptRows(runId)).toEqual([]);

    const out = await Effect.runPromise(d.runner.respondToInteraction(pending[0]!.runId as never, pending[0]!.interactionId, "blue"));
    expect(out.success).toBe(true);
    await waitFor(() => d.receiptRows(runId).length > 0);
    expect(d.allReceiptRuns()).toEqual([runId]);
    expect((await d.get(runId)).status).toBe(200);
    d.close();
  }, 45_000);
});

describe("desk Continue and Fork keep the new run's receipt", () => {
  const origin = async (d: Awaited<ReturnType<typeof desk>>, durableDir: string) => {
    const { runId } = await Effect.runPromise(
      d.runner.start({
        provider: "test",
        prompt: "What is six times seven?",
        durableRuns: { enabled: true, dir: durableDir, checkpointEvery: 1 },
        testScenario: [{ text: "FINAL ANSWER: 42" }],
      }),
    );
    await d.settled(runId);
    await waitFor(() => d.receiptRows(runId).length > 0);
    return runId;
  };

  it("Continue: the continuation has its own receipt; the parent keeps its one", async () => {
    const d = await desk("receipt-continue");
    const durableDir = tmpDir("receipt-continue-durable");
    const parent = await origin(d, durableDir);
    const dbFile = join(durableDir, "runs.db");
    const [record] = await Effect.runPromise(listDurableRuns({ dbPath: dbFile }));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* RunStoreService).setLoopStop(record!.runId, STOP);
      }).pipe(Effect.provide(RunStoreLive(dbFile))),
    );
    const [stopped] = await Effect.runPromise(findLoopStoppedRuns(d.runtime.rawDb, { activeRunIds: new Set() }));
    expect(stopped?.runId).toBe(parent);

    const { runId: child } = await Effect.runPromise(d.runner.resumeCrashed(stopped!, { note: "finish it" }));
    expect(child).not.toBe(parent);
    await waitFor(() => d.receiptRows(child).length > 0);
    expect(d.receiptRows(child)).toHaveLength(1);
    expect(d.receiptRows(parent)).toHaveLength(1);
    expect((await d.get(child)).status).toBe(200);
    d.close();
  }, 45_000);

  it("Fork: the forked run has its own receipt", async () => {
    const d = await desk("receipt-fork");
    const parent = await origin(d, tmpDir("receipt-fork-durable"));
    const res = await d.post(`/api/runs/${parent}/fork`, { at: 0, task: "What is seven times six?" });
    const started = (await res.json()) as { runId?: string; error?: string };
    expect(res.status, started.error).toBe(200);
    const child = started.runId!;
    await waitFor(() => d.receiptRows(child).length > 0);
    expect(d.receiptRows(child)).toHaveLength(1);
    expect(d.receiptRows(parent)).toHaveLength(1);
    expect((await d.get(child)).status).toBe(200);
    d.close();
  }, 45_000);
});

describe("chat Continue keeps the continued run's receipt", () => {
  it("a loop-stopped chat run continued from the thread files a receipt under the new run", async () => {
    const d = await desk("receipt-chat-continue");
    const svc = new ChatSessionService(d.runtime.rawDb, { ingestLayer: d.runtime.ingestLayer });
    const root = tmpDir("receipt-chat-continue");
    const durableDir = join(root, "durable");
    try {
      const id = await svc.createSession({
        agentConfig: {
          provider: "test",
          strategy: "reactive",
          maxIterations: 3,
          tools: ["file-write"],
          workspace: root,
          durableRuns: { enabled: true, dir: durableDir, checkpointEvery: 1 },
          testScenario: [{ text: "FINAL ANSWER: 42" }],
        },
      });
      let first: string | undefined;
      for await (const ev of svc.chatStream(id, "What is six times seven?")) if (ev._tag === "StreamCompleted") first = ev.taskId;
      expect(typeof first).toBe("string");
      await waitFor(() => d.receiptRows(first!).length > 0);

      const dbFile = join(durableDir, "runs.db");
      const [record] = await Effect.runPromise(listDurableRuns({ dbPath: dbFile }));
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* (yield* RunStoreService).setLoopStop(record!.runId, STOP);
        }).pipe(Effect.provide(RunStoreLive(dbFile))),
      );
      const input = parseResumeInput({ note: "finish it" });
      if (!input.ok) throw new Error(input.error);
      const before = d.allReceiptRuns();
      const out = await svc.resume.resume(id, record!.runId, input);
      expect(out.ok, JSON.stringify(out)).toBe(true);
      await waitFor(() => d.allReceiptRuns().length > before.length);
      const added = d.allReceiptRuns().filter((r) => !before.includes(r));
      expect(added).toHaveLength(1);
      expect(added[0]).not.toBe(first);
      // The stored turn names the same run, so the chat trace view fetches this receipt.
      const turnRunId = (svc.getSession(id)!.turns.at(-1) as { runId?: string }).runId;
      expect(turnRunId).toBe(added[0]);
      expect((await d.get(added[0]!)).status).toBe(200);
    } finally {
      await svc.disposeAll();
      d.close();
    }
  }, 45_000);
});

describe("a receipt that carries a revealed secret", () => {
  afterEach(() => clearRevealedSecrets());
  const SECRET = "sk-live-0123456789abcdef";
  const receipt = {
    verdict: "tool-grounded" as const,
    method: "heuristic" as const,
    confidence: 0.8,
    toolsUsed: ["http-get"],
    toolCallStats: { ok: 1, failed: 0 },
    deliverables: [{ spec: `fetch https://api.example.test/?key=${SECRET}`, produced: true }],
    modelId: "test-model",
    computedAt: 1_800_000_000_000,
  };

  it("is stored scrubbed and marked redacted; a signed one reads invalid with reason 'redacted'", async () => {
    const d = await desk("receipt-redacted");
    const ingest = await Effect.runPromise(CortexIngestService.pipe(Effect.provide(d.runtime.ingestLayer)));
    const signed = await signReceipt(receipt, (await generateReceiptKeyPair()).privateKeyJwk);
    registerRevealedSecrets([SECRET]);

    storeRunReceipt(ingest, { agentId: "agent-1", runId: "run-secret" }, { success: true, receipt: signed });
    await waitFor(() => d.receiptRows("run-secret").length > 0);
    // The secret never reaches the event log, signed receipt or not.
    expect(d.receiptRows("run-secret")[0]!.payload).not.toContain(SECRET);
    expect(d.receiptRows("run-secret")[0]!.payload).toContain(SCRUBBED);

    const { status, body } = await d.get("run-secret");
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body.signature).toBe("invalid");
    expect(body.reason).toBe("redacted");
    d.close();
  });

  it("an unsigned one is marked redacted too; a receipt with no secret has no reason", async () => {
    const d = await desk("receipt-redacted-unsigned");
    const ingest = await Effect.runPromise(CortexIngestService.pipe(Effect.provide(d.runtime.ingestLayer)));
    registerRevealedSecrets([SECRET]);
    storeRunReceipt(ingest, { agentId: "agent-1", runId: "run-a" }, { success: true, receipt });
    storeRunReceipt(ingest, { agentId: "agent-1", runId: "run-b" }, { success: true, receipt: { ...receipt, deliverables: [{ spec: "./report.md", produced: true }] } });
    await waitFor(() => d.receiptRows("run-a").length > 0 && d.receiptRows("run-b").length > 0);
    expect((await d.get("run-a")).body).toMatchObject({ signature: "unsigned", reason: "redacted" });
    const clean = (await d.get("run-b")).body;
    expect(clean.signature).toBe("unsigned");
    expect("reason" in clean).toBe(false);
    d.close();
  });
});
