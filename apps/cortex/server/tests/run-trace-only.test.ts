import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Elysia } from "elysia";
import { Database } from "bun:sqlite";
import { makeRunCauseReader } from "../services/run-cause.js";
import { runsRouter } from "../api/runs.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { upsertRun } from "../db/queries.js";
import { applySchema } from "../db/schema.js";

/** `GET /api/runs/:runId` for a run that exists only as a trace file. */
type Ev = Record<string, unknown>;
const at = (runId: string) => {
  let seq = 0;
  return (iter: number, e: Ev): Ev => ({ runId, iter, seq: seq++, timestamp: 5000 + seq, ...e });
};
const jsonl = (events: readonly Ev[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

const failedRun = (runId: string): Ev[] => {
  const e = at(runId);
  return [
    e(-1, { kind: "run-started", task: "t", model: "m-trace", provider: "test", config: { builder: { strategy: "reactive" } } }),
    e(0, { kind: "tool-call-end", toolName: "http-get", ok: false, args: { url: "a" }, error: "ECONNREFUSED" }),
    e(1, { kind: "tool-call-end", toolName: "http-get", ok: false, args: { url: "b" }, error: "ECONNREFUSED" }),
    e(2, { kind: "tool-call-end", toolName: "http-get", ok: false, args: { url: "c" }, error: "ECONNREFUSED" }),
    e(-1, { kind: "run-completed", status: "failure", terminatedBy: "max_iterations", totalTokens: 10, totalCostUsd: 0, durationMs: 5 }),
  ];
};

const runner = Layer.succeed(CortexRunnerService, {} as never);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortex-trace-only-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const appOf = (db: Database) =>
  new Elysia().use(runsRouter(CortexStoreServiceLive(db), runner, makeRunCauseReader({ dirs: () => [dir] })));

describe("GET /api/runs/:runId", () => {
  test("a run with only a trace file answers 200 with source 'trace' and a summary read from the trace", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    writeFileSync(join(dir, "TRACEONLY.jsonl"), jsonl(failedRun("TRACEONLY")));
    const res = await appOf(db).handle(new Request("http://localhost/api/runs/TRACEONLY"));
    expect(res.status).toBe(200);
    const r = (await res.json()) as Record<string, unknown>;
    expect(r).toMatchObject({ source: "trace", runId: "TRACEONLY", status: "failed", provider: "test", model: "m-trace", strategy: "reactive" });
    expect(typeof r.startedAt).toBe("number");
    expect(typeof r.errorMessage).toBe("string");
  });

  test("the envelope carries iterationCount and tokensUsed derived from the trace", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const e = at("TOTALS");
    writeFileSync(
      join(dir, "TOTALS.jsonl"),
      jsonl([
        e(-1, { kind: "run-started", task: "t", model: "m", provider: "test", config: {} }),
        e(1, { kind: "iteration-exit" }),
        e(2, { kind: "iteration-exit" }),
        e(3, { kind: "iteration-exit" }),
        e(-1, { kind: "run-completed", status: "success", totalTokens: 1234, totalCostUsd: 0, durationMs: 5 }),
      ]),
    );
    const res = await appOf(db).handle(new Request("http://localhost/api/runs/TOTALS"));
    expect(await res.json()).toMatchObject({ source: "trace", iterationCount: 3, tokensUsed: 1234 });
  });

  test("an unknown id (no row, no trace) is still 404", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const res = await appOf(db).handle(new Request("http://localhost/api/runs/NOPE"));
    expect(res.status).toBe(404);
  });

  test("a trace that is not a run (no run-started) is still 404", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    writeFileSync(join(dir, "DIRECT.jsonl"), jsonl([at("DIRECT")(0, { kind: "llm-exchange" })]));
    const res = await appOf(db).handle(new Request("http://localhost/api/runs/DIRECT"));
    expect(res.status).toBe(404);
  });

  test("a stored run answers with source 'store' and wins over a trace of the same id", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    upsertRun(db, "agent-1", "BOTH", "stored run");
    writeFileSync(join(dir, "BOTH.jsonl"), jsonl(failedRun("BOTH")));
    const res = await appOf(db).handle(new Request("http://localhost/api/runs/BOTH"));
    const r = (await res.json()) as Record<string, unknown>;
    expect(r).toMatchObject({ source: "store", runId: "BOTH", agentId: "agent-1" });
  });
});
