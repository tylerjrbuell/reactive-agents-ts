// Run: bun run repo test apps/cortex/server/tests/run-receipt.test.ts
/**
 * Cortex keeps the receipt of every run it starts (`services/run-receipt.ts`) and serves it at
 * `GET /api/runs/:runId/receipt`.
 *
 * The end-to-end cases sign receipts (`RA_RECEIPT_KEY`), so "the route returns the receipt the
 * run produced" is checked by the signature: a stored copy that differs from what the run signed
 * by one byte reads `invalid`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "@reactive-agents/core";
import { generateReceiptKeyPair, signReceipt } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent, upsertRun } from "../db/queries.js";
import { runsRouter } from "../api/runs.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { attachChatIngest, type ChatIngestSink } from "../services/chat-ingest.js";
import { CortexEventBridge, CortexEventBridgeLive } from "../services/event-bridge.js";
import { GatewayProcessManager } from "../services/gateway-process-manager.js";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";
import { RUN_RECEIPT_EVENT, receiptOfResult, signatureStateOf, storeRunReceipt, storedReceiptOf } from "../services/run-receipt.js";
import { CortexRunnerService, CortexRunnerServiceLive } from "../services/runner-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import type { CortexIngestMessage } from "../types.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

const receipt = {
  verdict: "tool-grounded" as const,
  method: "heuristic" as const,
  confidence: 0.8,
  toolsUsed: ["file-read"],
  toolCallStats: { ok: 1, failed: 0 },
  modelId: "test-model",
  computedAt: 1_800_000_000_000,
};

/** One database with the real ingest, store and (unstarted) runner over it, and the runs router. */
function desk() {
  const db = new Database(":memory:");
  applySchema(db);
  const bridge = Effect.runSync(CortexEventBridge.pipe(Effect.provide(CortexEventBridgeLive)));
  const ingestLayer = CortexIngestServiceLive(db).pipe(Layer.provide(Layer.succeed(CortexEventBridge, bridge))) as Layer.Layer<CortexIngestService>;
  const storeLayer = CortexStoreServiceLive(db);
  const runnerLayer = CortexRunnerServiceLive.pipe(Layer.provide(Layer.merge(storeLayer, ingestLayer)));
  const app = runsRouter(storeLayer, runnerLayer);
  const rows = (runId: string) =>
    db.prepare("SELECT seq, payload FROM cortex_events WHERE run_id = ? AND type = ? ORDER BY seq").all(runId, RUN_RECEIPT_EVENT) as { seq: number; payload: string }[];
  const get = async (runId: string) => {
    const res = await app.handle(new Request(`http://localhost/api/runs/${runId}/receipt`));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** Wait until the run has a stored receipt (or `ms` passed). */
  const untilStored = async (runId: string, ms = 20_000) => {
    const end = Date.now() + ms;
    while (rows(runId).length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    return rows(runId);
  };
  const ingest = Effect.runSync(CortexIngestService.pipe(Effect.provide(ingestLayer)));
  return { db, ingestLayer, storeLayer, runnerLayer, ingest, rows, get, untilStored };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

describe("receiptOfResult", () => {
  it("reads the receipt of a terminal result", () => {
    expect(receiptOfResult({ success: true, receipt })).toEqual(receipt);
  });

  it("a paused run has none, even if a receipt is attached", () => {
    expect(receiptOfResult({ status: "awaiting-approval", receipt })).toBeUndefined();
    expect(receiptOfResult({ status: "awaiting-interaction", receipt })).toBeUndefined();
  });

  it("a result without a receipt, or with a value that is not one, has none", () => {
    expect(receiptOfResult({ success: false })).toBeUndefined();
    expect(receiptOfResult({ receipt: "tool-grounded" })).toBeUndefined();
    expect(receiptOfResult({ receipt: { confidence: 1 } })).toBeUndefined();
    expect(receiptOfResult(undefined)).toBeUndefined();
  });
});

describe("storeRunReceipt + GET /api/runs/:runId/receipt", () => {
  it("stores the receipt as a RunReceiptRecorded run event and the route returns it, unsigned", async () => {
    const d = desk();
    upsertRun(d.db, "agent-1", "run-1", null);
    expect(storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-1" }, { success: true, receipt })).toBe(true);
    await flush();
    expect(d.rows("run-1")).toHaveLength(1);
    expect(JSON.parse(d.rows("run-1")[0]!.payload)).toMatchObject({ _tag: RUN_RECEIPT_EVENT, taskId: "run-1", agentId: "agent-1", receipt });
    expect(await d.get("run-1")).toEqual({ status: 200, body: { receipt, signature: "unsigned" } });
  });

  it("a desk run's receipt arrives twice (bus event and result) and is stored once; a different receipt is kept", async () => {
    const d = desk();
    upsertRun(d.db, "agent-1", "run-dup", null);
    const busEvent = { _tag: "RunReceiptRecorded", taskId: "run-dup", agentId: "agent-1", receipt, timestamp: 1 } as unknown as Parameters<typeof d.ingest.handleEvent>[2]["event"];
    await Effect.runPromise(d.ingest.handleEvent("agent-1", "run-dup", { v: 1, agentId: "agent-1", runId: "run-dup", event: busEvent }));
    expect(storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-dup" }, { success: true, receipt })).toBe(true);
    await flush();
    expect(d.rows("run-dup")).toHaveLength(1);
    // A run that ends again with another receipt (paused, then resumed) keeps both.
    storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-dup" }, { success: true, receipt: { ...receipt, confidence: 0.2 } });
    await flush();
    expect(d.rows("run-dup")).toHaveLength(2);
  });

  it("the pattern-redacted bus copy and the result copy of one receipt are one receipt (texts differ, identity matches)", async () => {
    const d = desk();
    upsertRun(d.db, "agent-1", "run-redacted", null);
    const redactedCopy = { ...receipt, toolsUsed: ["[redacted:TOKEN]"] };
    const busEvent = { _tag: "RunReceiptRecorded", taskId: "run-redacted", agentId: "agent-1", receipt: redactedCopy, timestamp: 1 } as unknown as Parameters<typeof d.ingest.handleEvent>[2]["event"];
    await Effect.runPromise(d.ingest.handleEvent("agent-1", "run-redacted", { v: 1, agentId: "agent-1", runId: "run-redacted", event: busEvent }));
    expect(storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-redacted" }, { success: true, receipt })).toBe(true);
    await flush();
    expect(d.rows("run-redacted")).toHaveLength(1);
  });

  it("a receipt forwarded for a run Cortex did not start (rax serve to ingest) is stored once", async () => {
    const d = desk();
    const ev = { _tag: "RunReceiptRecorded", taskId: "ext-run", agentId: "ext-agent", receipt, timestamp: 1 } as unknown as Parameters<typeof d.ingest.handleEvent>[2]["event"];
    const send = () => Effect.runPromise(d.ingest.handleEvent("ext-agent", "ext-run", { v: 1, agentId: "ext-agent", runId: "ext-run", event: ev }));
    await send();
    expect(d.rows("ext-run")).toHaveLength(1);
    await send(); // a redelivery is not a second row
    expect(d.rows("ext-run")).toHaveLength(1);
    expect(await d.get("ext-run")).toEqual({ status: 200, body: { receipt, signature: "unsigned" } });
  });

  it("a run with no receipt answers 200 with no receipt and the reason (no failed request for a view to log); a run that does not exist is 404", async () => {
    const d = desk();
    upsertRun(d.db, "agent-1", "run-none", null);
    expect(await d.get("run-none")).toEqual({ status: 200, body: { receipt: null, reason: "no-receipt" } });
    expect(await d.get("no-such-run")).toEqual({ status: 404, body: { error: "Run not found", code: "run-not-found" } });
  });

  it("a trace-only run on disk (no cortex_runs row) answers 200 no-receipt instead of 404", async () => {
    const d = desk();
    const traceDir = tmpDir("receipt-trace-only");
    writeFileSync(join(traceDir, "trace-only-run.jsonl"), JSON.stringify({ kind: "run-started", runId: "trace-only-run", timestamp: 1 }) + "\n");
    const app = runsRouter(d.storeLayer, d.runnerLayer, undefined, undefined, undefined, undefined, () => [traceDir]);
    const res = await app.handle(new Request("http://localhost/api/runs/trace-only-run/receipt"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ receipt: null, reason: "no-receipt" });

    const missing = await app.handle(new Request("http://localhost/api/runs/truly-missing-run/receipt"));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Run not found", code: "run-not-found" });
  });

  it("a paused result and a run that broke before it returned store nothing", async () => {
    const d = desk();
    upsertRun(d.db, "agent-1", "run-paused", null);
    expect(storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-paused" }, { status: "awaiting-approval", pendingApproval: { runId: "x" } })).toBe(false);
    // A run that rejects never reaches a result: the failure path calls nothing, and a result-less value stores nothing.
    expect(storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-paused" }, undefined)).toBe(false);
    await flush();
    expect(d.rows("run-paused")).toEqual([]);
    expect(await d.get("run-paused")).toEqual({ status: 200, body: { receipt: null, reason: "no-receipt" } });
  });

  it("a signed receipt reads valid; a copy changed in the database reads invalid", async () => {
    const d = desk();
    const { privateKeyJwk } = await generateReceiptKeyPair();
    const signed = await signReceipt(receipt, privateKeyJwk);
    upsertRun(d.db, "agent-1", "run-signed", null);
    storeRunReceipt(d.ingest, { agentId: "agent-1", runId: "run-signed" }, { success: true, receipt: signed });
    await flush();
    expect(await d.get("run-signed")).toEqual({ status: 200, body: { receipt: JSON.parse(JSON.stringify(signed)), signature: "valid" } });

    // Tamper: upgrade the verdict of the stored copy.
    const row = d.rows("run-signed")[0]!;
    const payload = JSON.parse(row.payload) as { receipt: Record<string, unknown> };
    payload.receipt = { ...payload.receipt, verdict: "tool-grounded", confidence: 0.99 };
    d.db.prepare("UPDATE cortex_events SET payload = ? WHERE run_id = ? AND seq = ?").run(JSON.stringify(payload), "run-signed", row.seq);
    const after = await d.get("run-signed");
    expect(after.status).toBe(200);
    expect(after.body.signature).toBe("invalid");
    expect(await signatureStateOf({ ...signed, toolsUsed: ["web-search"] })).toBe("invalid");
  });

  it("a run that ended twice under one id (paused, then resumed) reads its last receipt", () => {
    const row = (r: unknown) => ({ type: RUN_RECEIPT_EVENT, payload: JSON.stringify({ receipt: r }) });
    const later = { ...receipt, verdict: "failed" as const };
    expect(storedReceiptOf([row(receipt), { type: "AgentCompleted", payload: "{}" }, row(later)])).toEqual({ receipt: later, redacted: false });
    expect(storedReceiptOf([row(receipt), { type: RUN_RECEIPT_EVENT, payload: "not json" }])).toEqual({ receipt, redacted: false });
    expect(storedReceiptOf([{ type: RUN_RECEIPT_EVENT, payload: JSON.stringify({ receipt, redacted: true }) }])?.redacted).toBe(true);
    expect(storedReceiptOf([{ type: "AgentCompleted", payload: "{}" }])).toBeUndefined();
  });
});

describe("chat ingest handle: storeReceipt", () => {
  function harness() {
    const sent: { runId: string; agentId: string; event: Record<string, unknown> }[] = [];
    const sink: ChatIngestSink = {
      handleEvent: (agentId, runId, msg: CortexIngestMessage) => {
        sent.push({ runId, agentId, event: msg.event as unknown as Record<string, unknown> });
        return Effect.void;
      },
    };
    let handler: (e: AgentEvent) => void = () => {};
    const agent = { subscribe: async (h: (e: AgentEvent) => void) => ((handler = h), () => {}) };
    const emit = (e: Record<string, unknown>) => handler(e as unknown as AgentEvent);
    return { sent, sink, agent, emit };
  }

  it("files the receipt under the run the bus reported, with that run's agent id", async () => {
    const h = harness();
    const handle = await attachChatIngest(h.agent, h.sink, { sessionId: "s", stableAgentId: "chat-agent" });
    h.emit({ _tag: "AgentStarted", taskId: "root-1", agentId: "chat-agent" });
    handle.storeReceipt({ _tag: "StreamCompleted", taskId: "root-1", receipt });
    await flush();
    const stored = h.sent.filter((s) => s.event._tag === RUN_RECEIPT_EVENT);
    expect(stored).toEqual([{ runId: "root-1", agentId: "chat-agent", event: { _tag: RUN_RECEIPT_EVENT, taskId: "root-1", agentId: "chat-agent", receipt } }]);
  });

  it("files nothing for a paused turn, a turn with no receipt, or a run the bus never reported", async () => {
    const h = harness();
    const handle = await attachChatIngest(h.agent, h.sink, { sessionId: "s", stableAgentId: "chat-agent" });
    h.emit({ _tag: "AgentStarted", taskId: "root-1", agentId: "chat-agent" });
    handle.storeReceipt({ _tag: "StreamCompleted", taskId: "root-1", status: "awaiting-approval", receipt });
    handle.storeReceipt({ _tag: "StreamCompleted", taskId: "root-1" });
    handle.storeReceipt({ _tag: "StreamCompleted", taskId: "never-started", receipt });
    handle.storeReceipt({ _tag: "StreamCompleted", receipt });
    handle.storeReceipt(undefined);
    await flush();
    expect(h.sent.filter((s) => s.event._tag === RUN_RECEIPT_EVENT)).toEqual([]);
  });
});

describe("every run path keeps the receipt its run produced (signed runs, scripted test provider)", () => {
  const previousKey = process.env.RA_RECEIPT_KEY;
  beforeAll(async () => {
    process.env.RA_RECEIPT_KEY = JSON.stringify((await generateReceiptKeyPair()).privateKeyJwk);
  });
  afterAll(() => {
    if (previousKey === undefined) delete process.env.RA_RECEIPT_KEY;
    else process.env.RA_RECEIPT_KEY = previousKey;
    rmTmpDirs();
  });

  /** The route's answer for a run whose receipt was signed by the run and stored untouched. */
  const expectValid = async (d: ReturnType<typeof desk>, runId: string) => {
    expect(await d.untilStored(runId)).toHaveLength(1);
    const { status, body } = await d.get(runId);
    expect(status).toBe(200);
    expect(body.signature).toBe("valid");
    const stored = body.receipt as Record<string, unknown>;
    expect(typeof stored.verdict).toBe("string");
    expect(stored.modelId).toBeDefined();
    return stored;
  };

  it("desk run (runner-service)", async () => {
    const d = desk();
    const runId = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* CortexRunnerService;
        const started = yield* svc.start({ provider: "test", prompt: "What is six times seven?", strategy: "reactive", maxIterations: 3 });
        return String(started.runId);
      }).pipe(Effect.provide(d.runnerLayer)),
    );
    await expectValid(d, runId);
  }, 30_000);

  it("gateway fire (gateway-process-manager)", async () => {
    const d = desk();
    const gpm = new GatewayProcessManager(d.db, d.ingestLayer);
    try {
      createGatewayAgent(d.db, "gw-receipt", "Receipt Gateway Agent", JSON.stringify({ prompt: "What is six times seven?", provider: "test", strategy: "reactive", maxIterations: 3 }), null);
      const fired = await gpm.triggerNow("gw-receipt");
      expect("error" in fired).toBe(false);
      if ("error" in fired) return;
      await expectValid(d, fired.runId);
    } finally {
      gpm.destroy();
    }
  }, 30_000);

  it("chat turn (chat-session-service): the stored receipt is the one on the turn's StreamCompleted", async () => {
    const d = desk();
    const svc = new ChatSessionService(d.db, { ingestLayer: d.ingestLayer });
    try {
      const id = await svc.createSession({
        agentConfig: { provider: "test", strategy: "reactive", maxIterations: 3, tools: ["file-write"], workspace: tmpDir("receipt-chat"), testScenario: [{ text: "forty-two" }] },
      });
      let done: { taskId?: string; receipt?: unknown } | undefined;
      for await (const ev of svc.chatStream(id, "What is six times seven?")) if (ev._tag === "StreamCompleted") done = ev;
      expect(typeof done?.taskId).toBe("string");
      expect(done?.receipt).toBeDefined();
      const stored = await expectValid(d, done!.taskId!);
      expect(stored).toEqual(JSON.parse(JSON.stringify(done!.receipt)));
    } finally {
      await svc.disposeAll();
    }
  }, 30_000);

  it("chat turn paused on an approval gate stores none; the resumed run stores its receipt", async () => {
    const d = desk();
    const svc = new ChatSessionService(d.db, { ingestLayer: d.ingestLayer });
    const root = tmpDir("receipt-chat-gated");
    try {
      const id = await svc.createSession({
        agentConfig: {
          provider: "test",
          strategy: "reactive",
          maxIterations: 4,
          tools: ["file-write"],
          workspace: root,
          durableRuns: { enabled: true, dir: join(root, "durable"), approvalTools: ["file-write"] },
          testScenario: [{ toolCall: { name: "file-write", args: { path: join(root, "gated.txt"), content: "hi" } } }, { text: "wrote it" }],
        },
      });
      let paused: { taskId?: string; pendingApproval?: { runId: string } } | undefined;
      for await (const ev of svc.chatStream(id, "write the file")) if (ev._tag === "StreamCompleted") paused = ev;
      const durableRunId = paused?.pendingApproval?.runId;
      expect(durableRunId).toBeDefined();
      await flush();
      const before = d.db.prepare("SELECT COUNT(*) AS c FROM cortex_events WHERE type = ?").get(RUN_RECEIPT_EVENT) as { c: number };
      expect(before.c).toBe(0);

      const out = await svc.approvals.resolve(id, durableRunId!, "approved");
      expect(out).toMatchObject({ ok: true, status: "completed" });
      const end = Date.now() + 10_000;
      const all = () => d.db.prepare("SELECT run_id FROM cortex_events WHERE type = ?").all(RUN_RECEIPT_EVENT) as { run_id: string }[];
      while (all().length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(all()).toHaveLength(1);
      await expectValid(d, all()[0]!.run_id);
    } finally {
      await svc.disposeAll();
    }
  }, 45_000);
});
