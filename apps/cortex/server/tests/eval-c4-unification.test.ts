/**
 * C4 Eval Unification tests:
 * 1. `eval-expectations` delegates losslessly to `@reactive-agents/eval` (incl. `structured-output` JSON-Schema pass/fail).
 * 2. `eval-runner` computes all 4 deterministic zero-token `RunLedger` dimensions via `projectLedgerDimensions`.
 * 3. `POST /api/evals/sets/:id/gate` and Chat `cortex-lab` `eval_gate` return the canonical `@reactive-agents/eval` `GateVerdict` + BTpS.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { Effect } from "effect";
import { LEDGER_DIMENSION_NAMES } from "@reactive-agents/eval";
import { createCortexRuntime } from "../runtime.js";
import { evalsRouter } from "../api/evals.js";
import { CortexRunnerService } from "../services/runner-service.js";
import {
  checkExpectation,
  evalSuiteOf,
  parseExpectations,
  type RunFacts,
} from "../services/eval-expectations.js";
import { computeRunLedgerDimensions } from "../services/eval-ledger-projection.js";
import { insertCase, insertResult, insertSet } from "../db/eval-queries.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import { defaultCortexConfig } from "../types.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "./helpers/tmp-db.js";

const dbPath = tmpDbPath("eval-c4-unification");
afterAll(() => {
  rmDbFiles(dbPath);
  rmTmpDirs();
});

async function callApi(
  app: { readonly handle: (req: Request) => Response | Promise<Response> },
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      ...(body !== undefined
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("C4 eval-expectations lossless delegation & structured-output", () => {
  it("parses and grades structured-output JSON-Schema deterministically (pass and fail)", () => {
    const schema = {
      type: "object",
      required: ["ticker", "price"],
      properties: {
        ticker: { type: "string" },
        price: { type: "number" },
      },
    };
    const parsed = parseExpectations([{ kind: "structured-output", jsonSchema: schema }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const passFacts: RunFacts = {
      output: JSON.stringify({ ticker: "BTC", price: 102500 }),
      toolsCalled: [],
      iterations: 1,
      costUsd: 0,
      costComplete: true,
    };
    const failFacts: RunFacts = {
      output: JSON.stringify({ ticker: "BTC", price: "not-a-number" }),
      toolsCalled: [],
      iterations: 1,
      costUsd: 0,
      costComplete: true,
    };

    expect(checkExpectation(parsed.expectations[0]!, passFacts).verdict).toBe("pass");
    expect(checkExpectation(parsed.expectations[0]!, failFacts).verdict).toBe("fail");
  });

  it("exports all 10 expectation kinds losslessly via compileExpectationsToEvalCase", () => {
    const { suite, notes } = evalSuiteOf(
      { id: "s1", name: "C4", description: "Unified" },
      [
        {
          id: "c1",
          name: "JSON report",
          task: "Produce JSON report",
          expectations: [
            { kind: "includes", value: "ticker" },
            { kind: "excludes", value: "error" },
            { kind: "regex", pattern: "\"ticker\"" },
            { kind: "tool-called", tool: "web-search" },
            { kind: "tool-not-called", tool: "shell-execute" },
            { kind: "max-iterations", value: 4 },
            { kind: "max-cost-usd", value: 0.05 },
            { kind: "structured-output", jsonSchema: { type: "object", required: ["ticker"] } },
          ],
        },
      ],
    );
    expect(notes).toEqual([]);
    const exported = suite.cases[0]!;
    expect(exported.structured?.jsonSchema).toEqual({ type: "object", required: ["ticker"] });
    expect(exported.expectedBehavior?.shouldUseTool).toBe("web-search");
    expect(exported.expectedBehavior?.shouldNotUseTool).toBe("shell-execute");
    expect(exported.text?.length).toBe(3);
  });
});

describe("C4 eval-runner RunLedger 4 dimensions & completion notification", () => {
  it("computes all 4 deterministic zero-token RunLedger dimensions on every graded run", async () => {
    const runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath });
    const app = new Elysia().use(evalsRouter(runtime.rawDb, runtime.storeLayer, runtime.runnerLayer));

    const dims = computeRunLedgerDimensions([
      { type: "ToolCallStarted", payload: JSON.stringify({ toolName: "web-search", iteration: 1 }) },
      { type: "ToolCallCompleted", payload: JSON.stringify({ toolName: "web-search", success: true, preview: "ok", iteration: 1 }) },
      { type: "VerificationCompleted", payload: JSON.stringify({ gate: "terminal", verified: true, iteration: 1 }) },
    ]);
    expect(dims.map((d) => d.dimension)).toEqual([...LEDGER_DIMENSION_NAMES]);
    for (const d of dims) {
      expect(typeof d.score).toBe("number");
      expect(d.score).toBeGreaterThanOrEqual(0);
      expect(d.score).toBeLessThanOrEqual(1);
    }

    // Run a real test-provider case through EvalRunService (using onRunSettled completion notification)
    const runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runtime.runnerLayer)));
    const { runId } = await Effect.runPromise(
      runner.start({
        provider: "test",
        prompt: "Return structured JSON",
        durableRuns: { enabled: false },
        testScenario: [{ text: 'FINAL ANSWER: {"ticker":"ETH","price":4200}' }],
      }),
    );
    await new Promise<void>((resolve) => {
      void Effect.runPromise(
        runner.onRunSettled ? runner.onRunSettled(runId, resolve) : Effect.sync(resolve),
      );
    });

    const createdSet = await callApi(app, "POST", "/api/evals/sets", { name: "C4 Live Set" });
    expect(createdSet.status).toBe(200);
    const setId = String(createdSet.json.id);

    const createdCase = await callApi(app, "POST", `/api/evals/sets/${setId}/cases`, {
      runId,
      name: "JSON schema check",
      expectations: [
        {
          kind: "structured-output",
          jsonSchema: {
            type: "object",
            required: ["ticker", "price"],
            properties: { ticker: { type: "string" }, price: { type: "number" } },
          },
        },
      ],
    });
    expect(createdCase.status, JSON.stringify(createdCase.json)).toBe(200);
    const caseId = String(createdCase.json.id);

    const started = await callApi(app, "POST", `/api/evals/cases/${caseId}/run`, {});
    expect(started.status).toBe(200);
    const batchId = String(started.json.batchId);

    const deadline = Date.now() + 10_000;
    let results: Array<Record<string, unknown>> = [];
    while (Date.now() < deadline) {
      const b = await callApi(app, "GET", `/api/evals/batches/${batchId}`);
      const batch = b.json.batch as { status?: string } | null;
      if (batch && batch.status !== "running") {
        results = (b.json.results as Array<Record<string, unknown>>) ?? [];
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(results).toHaveLength(1);
    const row = results[0]!;
    expect(row.verdict).toBe("pass");
    const ledgerDimensions = row.ledgerDimensions as Array<{ dimension: string; score: number }>;
    expect(Array.isArray(ledgerDimensions)).toBe(true);
    expect(ledgerDimensions.map((d) => d.dimension)).toEqual([...LEDGER_DIMENSION_NAMES]);
  });
});

describe("C4 POST /api/evals/sets/:id/gate & Chat eval_gate parity", () => {
  it("returns canonical @reactive-agents/eval GateVerdict (reject on regression, default-on on parity/lift) and BTpS", async () => {
    const runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath: tmpDbPath("eval-c4-gate") });
    const app = new Elysia().use(evalsRouter(runtime.rawDb, runtime.storeLayer, runtime.runnerLayer));

    insertSet(runtime.rawDb, { id: "set_gate", name: "Gate Suite", description: "Regression check" });
    insertCase(runtime.rawDb, {
      id: "case_1",
      setId: "set_gate",
      name: "Case 1",
      task: "Task 1",
      launch: { prompt: "Task 1", provider: "test" },
      expectations: [{ kind: "includes", value: "ok" }],
    });
    insertCase(runtime.rawDb, {
      id: "case_2",
      setId: "set_gate",
      name: "Case 2",
      task: "Task 2",
      launch: { prompt: "Task 2", provider: "test" },
      expectations: [{ kind: "includes", value: "ok" }],
    });

    const now = Date.now();
    // Baseline batch: 2/2 pass, 1000 billed tokens each
    for (const caseId of ["case_1", "case_2"]) {
      insertResult(runtime.rawDb, {
        caseId,
        setId: "set_gate",
        batchId: "eb_base",
        batchKind: "set",
        startedAt: now - 5_000,
        finishedAt: now - 4_000,
        verdict: "pass",
        checks: [],
        costUsd: 0.001,
        judgeCostUsd: 0,
        costComplete: true,
        iterations: 1,
        provider: "openai",
        model: "gpt-4o-mini",
        tokensUsed: 1000,
        billedTokens: 1000,
        cacheReadTokens: 0,
      });
    }
    // Candidate batch: 1/2 pass (-50pp regression!), 1200 billed tokens each
    insertResult(runtime.rawDb, {
      caseId: "case_1",
      setId: "set_gate",
      batchId: "eb_cand",
      batchKind: "set",
      startedAt: now - 2_000,
      finishedAt: now - 1_000,
      verdict: "pass",
      checks: [],
      costUsd: 0.001,
      judgeCostUsd: 0,
      costComplete: true,
      iterations: 1,
      provider: "openai",
      model: "gpt-4o-mini",
      tokensUsed: 1200,
      billedTokens: 1200,
      cacheReadTokens: 0,
    });
    insertResult(runtime.rawDb, {
      caseId: "case_2",
      setId: "set_gate",
      batchId: "eb_cand",
      batchKind: "set",
      startedAt: now - 2_000,
      finishedAt: now - 1_000,
      verdict: "fail",
      checks: [],
      costUsd: 0.001,
      judgeCostUsd: 0,
      costComplete: true,
      iterations: 1,
      provider: "openai",
      model: "gpt-4o-mini",
      tokensUsed: 1200,
      billedTokens: 1200,
      cacheReadTokens: 0,
    });

    const gateRes = await callApi(app, "POST", "/api/evals/sets/set_gate/gate", {});
    expect(gateRes.status, JSON.stringify(gateRes.json)).toBe(200);
    expect(gateRes.json.baselineBatchId).toBe("eb_base");
    expect(gateRes.json.candidateBatchId).toBe("eb_cand");
    const verdict = gateRes.json.verdict as {
      decision: string;
      aggregate: { liftPp: number; billedTokenOverheadPct: number; tiersCovered: number };
      rationale: string;
    };
    expect(verdict.decision).toBe("reject");
    expect(verdict.aggregate.liftPp).toBeCloseTo(-50, 1);
    expect(verdict.aggregate.billedTokenOverheadPct).toBeCloseTo(20, 1);
    expect(gateRes.json.exitCode).toBe(1);

    const btps = gateRes.json.btps as { baselineBtps: number; candidateBtps: number; deltaPct: number };
    expect(btps.baselineBtps).toBe(1000);
    expect(btps.candidateBtps).toBe(2400);
    expect(btps.deltaPct).toBeCloseTo(140, 1);

    // Unified `cortex` tool `eval.gate` returns the exact same canonical GateVerdict
    const opFixture = makeTestCortexOpDeps({ db: runtime.rawDb });
    try {
      const cortex = makeCortexChatTool(opFixture.deps, { posture: "auto" });
      const parsedToolOut = (await Effect.runPromise(
        cortex.handler({ op: "eval.gate", input: { setId: "set_gate" } }),
      )) as {
        verdict: { decision: string; aggregate: { liftPp: number } };
        exitCode: number;
      };
      expect(parsedToolOut.verdict.decision).toBe("reject");
      expect(parsedToolOut.verdict.aggregate.liftPp).toBeCloseTo(-50, 1);
      expect(parsedToolOut.exitCode).toBe(1);
    } finally {
      opFixture.close();
    }
  });
});
