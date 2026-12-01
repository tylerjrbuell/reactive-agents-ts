import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Elysia } from "elysia";
import { runFailuresRouter, failureFilterOf, failureLimitOf, type FailureView } from "../api/run-failures.js";
import { runsRouter } from "../api/runs.js";
import { applySchema } from "../db/schema.js";
import { makeRunCauseReader } from "../services/run-cause.js";
import { makeRunFactsReader } from "../services/run-facts-reader.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

type Ev = Record<string, unknown>;
const jsonl = (events: readonly Ev[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
const NOW = Date.now();

function failedRun(runId: string, model: string, startedAt: number): Ev[] {
  const base = { runId, depth: 0, timestamp: startedAt };
  const call = (i: number): Ev => ({ ...base, iter: i, seq: i + 1, kind: "tool-call-end", toolName: "http-get", ok: false, args: {}, error: "ECONNREFUSED" });
  return [
    { ...base, iter: -1, seq: 0, kind: "run-started", task: "t", model, provider: "ollama", config: { builder: { strategy: "reactive" } } },
    call(0),
    call(1),
    call(2),
    { ...base, iter: -1, seq: 9, kind: "run-completed", status: "failure", terminatedBy: "max_iterations", totalTokens: 1, totalCostUsd: 0, durationMs: 1 },
  ];
}

function okRun(runId: string, model: string, startedAt: number): Ev[] {
  const base = { runId, depth: 0, timestamp: startedAt };
  return [
    { ...base, iter: -1, seq: 0, kind: "run-started", task: "t", model, provider: "ollama", config: { builder: { strategy: "plan-execute-reflect" } } },
    { ...base, iter: 0, seq: 1, kind: "guard-fired", guard: "terminal_decision", outcome: "terminate", reason: "end_turn", metadata: { terminatedBy: "end_turn", status: "done", authority: "model-final" } },
    { ...base, iter: -1, seq: 2, kind: "run-completed", status: "success", terminatedBy: "end_turn", output: "42", totalTokens: 1, totalCostUsd: 0, durationMs: 1 },
  ];
}

let dir = "";
beforeEach(() => {
  dir = tmpDir("failures-route");
});
afterAll(() => rmTmpDirs());

const put = (runId: string, events: readonly Ev[]): void => {
  const file = join(dir, `${runId}.jsonl`);
  writeFileSync(file, jsonl(events));
  utimesSync(file, NOW / 1000, NOW / 1000);
};

/** The real wiring: `runsRouter` (with its `/:runId` route) beside the failures router. */
function app() {
  const cause = makeRunCauseReader({ dirs: () => [dir] });
  const facts = makeRunFactsReader({ analyzer: cause, dirs: () => [dir] });
  const db = new Database(":memory:");
  applySchema(db);
  const runner = Layer.succeed(CortexRunnerService, {
    resumeCrashed: () => Effect.succeed({ agentId: "a", runId: "r" }),
    start: () => Effect.succeed({ agentId: "a", runId: "r" }),
    pause: () => Effect.succeed("not-live" as const),
    resume: () => Effect.void,
    stop: () => Effect.succeed("not-live" as const),
    terminate: () => Effect.void,
    getActive: () => Effect.succeed(new Map()),
    listPendingApprovals: () => Effect.succeed([]),
    approveApproval: () => Effect.void,
    denyApproval: () => Effect.void,
    listPendingInteractions: () => Effect.succeed([]),
    respondToInteraction: () => Effect.succeed({ success: true, output: "" }),
  });
  return new Elysia().use(runsRouter(CortexStoreServiceLive(db), runner, cause)).use(runFailuresRouter(facts));
}

const get = async (a: ReturnType<typeof app>, qs = ""): Promise<{ status: number; body: FailureView }> => {
  const res = await a.handle(new Request(`http://localhost/api/runs/failures${qs}`));
  return { status: res.status, body: (await res.json()) as FailureView };
};

describe("GET /api/runs/failures", () => {
  test("the static path is served beside /:runId, and folds the recent traces", async () => {
    put("F1", failedRun("F1", "m-b", NOW - 1000));
    put("F2", failedRun("F2", "m-b", NOW - 2000));
    put("O1", okRun("O1", "m-a", NOW - 3000));
    copyFileSync(join(import.meta.dir, "fixtures", "notion-validation-success-trace.jsonl"), join(dir, "NOTION.jsonl"));
    const { status, body } = await get(app(), "?window=all");
    expect(status).toBe(200);
    expect(body.window).toBe("all");
    expect(body.report.totals).toMatchObject({ runs: 4, failed: 2, ok: 2, problems: 2 });
    expect(body.report.dimensions.find((d) => d.id === "model")?.buckets[0]).toMatchObject({ key: "m-b", problems: 2, rate: 1 });
    expect(body.report.tools.map((t) => t.tool)).toEqual(["http-get", "notion/notion-create-pages"]);
    expect(body.sample).toMatchObject({ analysed: 4, partial: false });
    // The failed runs and the success that kept failing a tool are all behind the numbers.
    expect(body.runs.map((r) => r.runId).sort()).toEqual(["01M8QTCZ80WW9NVSETNA2QCXP3", "F1", "F2"]);
  });

  test("filters narrow both the report and the run list", async () => {
    put("F1", failedRun("F1", "m-b", NOW - 1000));
    put("O1", okRun("O1", "m-a", NOW - 3000));
    const byModel = await get(app(), "?model=m-a");
    expect(byModel.body.report.totals.runs).toBe(1);
    expect(byModel.body.runs).toEqual([]);
    expect(byModel.body.filter).toEqual({ model: "m-a" });
    const byTool = await get(app(), "?tool=http-get");
    expect(byTool.body.runs.map((r) => r.runId)).toEqual(["F1"]);
    expect(byTool.body.matched).toBe(1);
  });

  test("an empty trace window is an empty report, not an error", async () => {
    const { status, body } = await get(app());
    expect(status).toBe(200);
    expect(body.report.totals.runs).toBe(0);
    expect(body.runs).toEqual([]);
  });

  test("an unknown window is a 400", async () => {
    const res = await app().handle(new Request("http://localhost/api/runs/failures?window=1y"));
    expect(res.status).toBe(400);
  });

  test("query helpers: limit is clamped, filters keep only registered non-empty keys", () => {
    expect(failureLimitOf(undefined)).toBe(300);
    expect(failureLimitOf("abc")).toBe(300);
    expect(failureLimitOf("0")).toBe(1);
    expect(failureLimitOf("99999")).toBe(500);
    expect(failureFilterOf({ model: "m", tool: "", cause: "x", window: "7d", bogus: "y" })).toEqual({ model: "m", cause: "x" });
  });
});
