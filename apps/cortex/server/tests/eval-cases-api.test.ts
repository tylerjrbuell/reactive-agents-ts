// Saved eval cases end to end (`api/evals.ts`, `services/eval-runner.ts`, `services/eval-case-source.ts`,
// `db/eval-queries.ts`): save a case from a finished run, run it (also with a changed model), read per-expectation
// results with history and a pass-rate trend; no secret ever lands in the case tables; an old database migrates.
import { afterAll, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { Effect } from "effect";
import { openDatabase } from "../db/schema.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { createCortexRuntime } from "../runtime.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { evalsRouter } from "../api/evals.js";
import { defaultCortexConfig } from "../types.js";
import { factsOfRun, launchSnapshotOf, redactExpectations, suggestedExpectations, taskOfRunEvents } from "../services/eval-case-source.js";
import type { RubricJudge } from "../services/eval-expectations.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "./helpers/tmp-db.js";

const dbPath = tmpDbPath("eval-cases");
afterAll(() => {
  rmDbFiles(dbPath);
  rmTmpDirs();
});

const SECRET = "sk-ant-api03-PLANTEDSECRET0123456789abcdefghij";

type Handler = { readonly handle: (req: Request) => Response | Promise<Response> };

async function call(app: Handler, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app.handle(
    new Request(`http://localhost${path}`, { method, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function until(check: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting");
}

describe("launchSnapshotOf: a case never stores a secret", () => {
  it("drops credential keys and credential-shaped values, and redacts URL credentials", () => {
    const r = launchSnapshotOf(
      {
        prompt: "ignored: the task argument wins",
        provider: "anthropic",
        apiKey: SECRET,
        rawConfig: { llm: { authToken: "abc-123456" } },
        agentTools: [{ url: "https://svc.example.com/hook?token=supersecretvalue12345" }],
        variableValues: { password: "hunter2hunter2" },
        note: SECRET,
        mcpEnv: { MY_KEY: "{{secret.MY_KEY}}" },
      },
      "Summarise https://example.com/a?api_key=plantedurlsecret99999",
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const stored = JSON.stringify(r.launch);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("abc-123456");
    expect(stored).not.toContain("supersecretvalue12345");
    expect(stored).not.toContain("hunter2hunter2");
    expect(stored).not.toContain("plantedurlsecret99999");
    expect(r.task).not.toContain("plantedurlsecret99999");
    expect(stored).toContain("{{secret.MY_KEY}}");
    expect(r.launch.provider).toBe("anthropic");
    expect(r.launch.prompt).toBe(r.task);
    expect(r.dropped.length).toBeGreaterThan(0);
  });

  it("refuses a task that is itself a credential, and an empty or oversized one", () => {
    expect(launchSnapshotOf({}, `use key ${SECRET} please`).ok).toBe(false);
    expect(launchSnapshotOf({}, "   ").ok).toBe(false);
    expect(launchSnapshotOf({}, "x".repeat(20_001)).ok).toBe(false);
  });

  it("redacts URL credentials inside expectation text too", () => {
    const out = redactExpectations([{ kind: "includes", value: "https://a.example.com/x?token=expectedsecret123456" }]);
    expect(JSON.stringify(out)).not.toContain("expectedsecret123456");
  });
});

describe("taskOfRunEvents", () => {
  const ev = (type: string, payload: Record<string, unknown>) => ({ type, payload: JSON.stringify(payload) });
  it("reads the first AgentStarted task, trimmed", () => {
    expect(taskOfRunEvents([ev("AgentStarted", { task: "  do it  " })])).toBe("do it");
  });
  it("is undefined with no event, no task, or a clipped task", () => {
    expect(taskOfRunEvents([])).toBeUndefined();
    expect(taskOfRunEvents([ev("AgentStarted", { task: "  " })])).toBeUndefined();
    expect(taskOfRunEvents([ev("AgentStarted", { task: "abc", taskTruncated: true })])).toBeUndefined();
  });
});

describe("factsOfRun", () => {
  const ev = (type: string, payload: Record<string, unknown>) => ({ type, payload: JSON.stringify(payload) });
  const run = { iterationCount: 2, cost: 0.5 };
  it("reads the answer, tools, iterations and cost", () => {
    const f = factsOfRun(run, [ev("ToolCallCompleted", { toolName: "web-search" }), ev("FinalAnswerProduced", { answer: "draft" }), ev("AgentCompleted", { output: "final" })]);
    expect(f).toEqual({ output: "final", toolsCalled: ["web-search"], iterations: 2, costUsd: 0.5, costComplete: true, askedUser: false });
  });
  it("falls back to the final answer, and withholds an answer a guardrail then blocked", () => {
    expect(factsOfRun(run, [ev("FinalAnswerProduced", { answer: "a" })]).output).toBe("a");
    expect(factsOfRun(run, [ev("FinalAnswerProduced", { answer: "a" }), ev("GuardrailViolationDetected", { blocked: true })]).output).toBe("");
    expect(factsOfRun({ ...run, costComplete: false }, []).costComplete).toBe(false);
  });
  it("suggests the tools a run used and skips the framework's meta-tools", () => {
    const f = factsOfRun(run, [ev("ToolCallCompleted", { toolName: "final-answer" }), ev("ToolCallCompleted", { toolName: "file-write" }), ev("ToolCallCompleted", { toolName: "file-write" })]);
    expect(suggestedExpectations(f)).toEqual([{ kind: "tool-called", tool: "file-write" }]);
  });
});

describe("migration", () => {
  it("adds the eval tables to a database that predates them and keeps its data", () => {
    const path = tmpDbPath("eval-migrate");
    const first = openDatabase(path);
    first.exec("DROP TABLE cortex_eval_results; DROP TABLE cortex_eval_cases; DROP TABLE cortex_eval_sets;");
    first.prepare("INSERT INTO cortex_prompts (name, body) VALUES ('keep me', 'x')").run();
    first.close();
    const second = openDatabase(path);
    const tables = (second.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cortex_eval_%'").all() as Array<{ name: string }>).map((t) => t.name).sort();
    expect(tables).toEqual(["cortex_eval_cases", "cortex_eval_results", "cortex_eval_sets"]);
    expect((second.prepare("SELECT COUNT(*) AS n FROM cortex_prompts WHERE name = 'keep me'").get() as { n: number }).n).toBe(1);
    second.close();
    rmDbFiles(path);
  });
});

describe("saved eval cases through the API", () => {
  const judge: RubricJudge = async ({ criterion }) => ({ verdict: criterion.includes("fail") ? "fail" : "pass", reason: "scripted", costUsd: 0.001 });
  const runtime = createCortexRuntime({ ...defaultCortexConfig, dbPath });
  const app = new Elysia().use(evalsRouter(runtime.rawDb, runtime.storeLayer, runtime.runnerLayer, { judgeFor: () => judge, pollMs: 25 }));
  const status = (id: string) => (runtime.rawDb.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(id) as { status: string } | null)?.status;

  async function finishedRun(prompt: string, answer: string): Promise<string> {
    const runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runtime.runnerLayer)));
    const { runId } = await Effect.runPromise(
      runner.start({ provider: "test", prompt, durableRuns: { enabled: false }, testScenario: [{ text: `FINAL ANSWER: ${answer}` }] }),
    );
    await until(async () => status(runId) === "completed" && !(await Effect.runPromise(runner.getActive())).has(runId));
    return runId;
  }

  it("drafts a case from a run with no launch snapshot (reported from outside Cortex) using its recorded task", async () => {
    const run = await finishedRun("Name the capital of France.", "Paris");
    runtime.rawDb.prepare("UPDATE cortex_runs SET launch_params_json = NULL WHERE run_id = ?").run(run);
    const draft = await call(app, "GET", `/api/evals/draft?runId=${run}`);
    expect(draft.status, JSON.stringify(draft.json)).toBe(200);
    expect(draft.json.task).toBe("Name the capital of France.");
    expect(draft.json.output).toBe("Paris");
    // Only provider, model and strategy are pinned for such a run: the draft says the tool set is not.
    expect(String((draft.json.notes as string[])[0])).toContain("default tool set");
    // No task on record: refused in words.
    runtime.rawDb.prepare("DELETE FROM cortex_events WHERE run_id = ? AND type = 'AgentStarted'").run(run);
    const none = await call(app, "GET", `/api/evals/draft?runId=${run}`);
    expect(none.status).toBe(400);
    expect(String(none.json.error)).toContain("no task input");
  });

  it("saves a case from a run, runs it (pass and fail per expectation), keeps history and a trend, and stores no secret", async () => {
    const sourceRun = await finishedRun("What is six times seven?", "42");
    // A planted credential in the run's stored launch config must not reach the case.
    runtime.rawDb.prepare("UPDATE cortex_runs SET launch_params_json = json_set(launch_params_json, '$.apiKey', ?, '$.rawConfig', json('{\"llm\":{\"apiKey\":\"" + SECRET + "\"}}')) WHERE run_id = ?").run(SECRET, sourceRun);

    const created = await call(app, "POST", "/api/evals/sets", { name: "Arithmetic", description: "regressions" });
    expect(created.status).toBe(200);
    const setId = created.json.id as string;

    const draft = await call(app, "GET", `/api/evals/draft?runId=${sourceRun}`);
    expect(draft.status).toBe(200);
    expect(draft.json.task).toBe("What is six times seven?");
    expect(draft.json.output).toBe("42");
    expect((draft.json.dropped as string[]).length).toBeGreaterThan(0);
    expect(JSON.stringify(draft.json)).not.toContain(SECRET);

    const saved = await call(app, "POST", `/api/evals/sets/${setId}/cases`, {
      name: "six times seven",
      runId: sourceRun,
      expectations: [
        { kind: "includes", value: "42" },
        { kind: "excludes", value: "sorry" },
        { kind: "max-iterations", value: 5 },
        { kind: "rubric", criterion: "Is the answer a number?" },
      ],
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const caseId = saved.json.id as string;

    // Nothing secret anywhere in the three case tables.
    for (const table of ["cortex_eval_sets", "cortex_eval_cases", "cortex_eval_results"]) {
      expect(JSON.stringify(runtime.rawDb.prepare(`SELECT * FROM ${table}`).all())).not.toContain(SECRET);
    }

    // A second case that is expected to fail (and one that should be inconclusive-free).
    const failing = await call(app, "POST", `/api/evals/sets/${setId}/cases`, {
      name: "wrong expectation",
      runId: sourceRun,
      expectations: [{ kind: "includes", value: "41" }, { kind: "tool-called", tool: "web-search" }, { kind: "rubric", criterion: "will fail" }],
    });
    const failingId = failing.json.id as string;

    // Run the whole set.
    const started = await call(app, "POST", `/api/evals/sets/${setId}/run`, { concurrency: 2 });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    const batchId = started.json.batchId as string;
    await until(async () => ((await call(app, "GET", `/api/evals/batches/${batchId}`)).json.batch as { status: string } | null)?.status === "done");
    const done = await call(app, "GET", `/api/evals/batches/${batchId}`);
    const results = done.json.results as Array<{ caseId: string; verdict: string; runId?: string; checks: Array<{ verdict: string }>; iterations: number; judgeCostUsd: number; outputExcerpt?: string }>;
    expect(results).toHaveLength(2);

    const pass = results.find((r) => r.caseId === caseId)!;
    expect(pass.verdict).toBe("pass");
    expect(pass.checks.map((c) => c.verdict)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(pass.runId).toBeDefined();
    expect(pass.runId).not.toBe(sourceRun);
    expect(pass.outputExcerpt).toContain("42");
    expect(pass.judgeCostUsd).toBeGreaterThan(0);

    const fail = results.find((r) => r.caseId === failingId)!;
    expect(fail.verdict).toBe("fail");
    expect(fail.checks.map((c) => c.verdict)).toEqual(["fail", "fail", "skipped"]);

    // The run it produced is a Rerun of the source run (lineage), and is a real run row.
    const lineage = await Effect.runPromise(
      Effect.flatMap(
        (await import("../services/store-service.js")).CortexStoreService,
        (s) => s.getRunChildren(sourceRun),
      ).pipe(Effect.provide(runtime.storeLayer)),
    );
    expect(lineage.some((c) => c.runId === pass.runId && c.lineage.kind === "rerun")).toBe(true);

    // Set detail: latest result, history and a trend point for the batch.
    const detail = await call(app, "GET", `/api/evals/sets/${setId}`);
    const cases = detail.json.cases as Array<{ id: string; latest?: { verdict: string }; history: unknown[] }>;
    expect(cases.find((c) => c.id === caseId)?.latest?.verdict).toBe("pass");
    expect(cases.find((c) => c.id === failingId)?.latest?.verdict).toBe("fail");
    const trend = detail.json.trend as Array<{ batchId: string; total: number; passed: number; passRate: number }>;
    expect(trend).toHaveLength(1);
    expect(trend[0]).toMatchObject({ batchId, total: 2, passed: 1, passRate: 0.5 });

    // A single case run with a changed model: history grows, the override is recorded, the set trend does not move.
    const single = await call(app, "POST", `/api/evals/cases/${caseId}/run`, { model: "other-model" });
    expect(single.status, JSON.stringify(single.json)).toBe(200);
    const singleBatch = single.json.batchId as string;
    await until(async () => ((await call(app, "GET", `/api/evals/batches/${singleBatch}`)).json.batch as { status: string } | null)?.status === "done");
    const history = await call(app, "GET", `/api/evals/cases/${caseId}/results`);
    const rows = history.json.results as Array<{ model?: string; override?: { model?: string }; batchKind: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.override).toEqual({ model: "other-model" });
    expect(rows[0]?.batchKind).toBe("case");
    expect(((await call(app, "GET", `/api/evals/sets/${setId}`)).json.trend as unknown[]).length).toBe(1);

    // Export as a framework EvalSuite.
    const exported = await call(app, "GET", `/api/evals/sets/${setId}/export`);
    const suite = exported.json.suite as { cases: Array<{ input: string; expectedBehavior?: { maxSteps?: number } }> };
    expect(suite.cases[0]?.input).toBe("What is six times seven?");
    expect(suite.cases[0]?.expectedBehavior?.maxSteps).toBe(5);
  }, 60_000);

  it("saves a case from a chat turn: the user message is the task, the session config is the snapshot, no secret stored", async () => {
    const sessionId = createChatSession(runtime.rawDb, { agentConfig: { provider: "test", model: "m1", tools: ["web-search"], apiKey: SECRET, rawConfig: { llm: { apiKey: SECRET } } } });
    appendChatTurn(runtime.rawDb, { sessionId, role: "user", content: "Find the weather", tokensUsed: 0 });
    appendChatTurn(runtime.rawDb, { sessionId, role: "assistant", content: "Sunny.", tokensUsed: 5, provider: "test", model: "m2" });
    const turnId = (runtime.rawDb.prepare("SELECT id FROM cortex_chat_turns WHERE session_id = ? AND role = 'assistant'").get(sessionId) as { id: number }).id;
    const { json } = await call(app, "POST", "/api/evals/sets", { name: "From chat" });
    const setId = json.id as string;

    const draft = await call(app, "GET", `/api/evals/draft?sessionId=${sessionId}&turnId=${turnId}`);
    expect(draft.status).toBe(200);
    expect(draft.json).toMatchObject({ task: "Find the weather", config: { provider: "test", model: "m2", tools: 1 } });

    const saved = await call(app, "POST", `/api/evals/sets/${setId}/cases`, { sessionId, turnId, expectations: [{ kind: "includes", value: "Sunny" }] });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const stored = JSON.stringify(runtime.rawDb.prepare("SELECT * FROM cortex_eval_cases WHERE set_id = ?").all(setId));
    expect(stored).not.toContain(SECRET);
    expect(stored).toContain("Find the weather");
    expect((await call(app, "GET", `/api/evals/draft?sessionId=${sessionId}&turnId=99999`)).status).toBe(404);
  });

  it("refuses bad input by name and enforces caps", async () => {
    const { json } = await call(app, "POST", "/api/evals/sets", { name: "Caps" });
    const setId = json.id as string;
    expect((await call(app, "POST", "/api/evals/sets", { name: "  " })).status).toBe(400);
    expect((await call(app, "POST", `/api/evals/sets/${setId}/cases`, { task: "t", expectations: [] })).status).toBe(400);
    expect((await call(app, "POST", `/api/evals/sets/${setId}/cases`, { task: "t", expectations: [{ kind: "includes", value: "x" }], runId: "missing" })).status).toBe(404);
    expect((await call(app, "POST", `/api/evals/sets/${setId}/run`, {})).status).toBe(400); // empty set
    expect((await call(app, "POST", `/api/evals/sets/missing/run`, {})).status).toBe(404);
    const typed = await call(app, "POST", `/api/evals/sets/${setId}/cases`, { task: "Say hi", provider: "test", expectations: [{ kind: "includes", value: "hi" }] });
    expect(typed.status).toBe(200);
    expect((await call(app, "POST", `/api/evals/cases/${typed.json.id as string}/run`, { strategy: "nope" })).status).toBe(400);
    expect((await call(app, "POST", `/api/evals/cases/${typed.json.id as string}/run`, { apiKey: "x" })).status).toBe(400);
    for (let i = 0; i < 49; i++) await call(app, "POST", `/api/evals/sets/${setId}/cases`, { task: `t${i}`, expectations: [{ kind: "includes", value: "x" }] });
    expect((await call(app, "POST", `/api/evals/sets/${setId}/cases`, { task: "one more", expectations: [{ kind: "includes", value: "x" }] })).status).toBe(409);
    // Deleting a set removes its cases and results.
    expect((await call(app, "DELETE", `/api/evals/sets/${setId}`)).status).toBe(200);
    expect((runtime.rawDb.prepare("SELECT COUNT(*) AS n FROM cortex_eval_cases WHERE set_id = ?").get(setId) as { n: number }).n).toBe(0);
  }, 30_000);

  it("records an error, not a pass, when a run cannot be graded", async () => {
    const { json } = await call(app, "POST", "/api/evals/sets", { name: "Errors" });
    const setId = json.id as string;
    // A workspace that no longer exists fails the same start check a Rerun takes.
    const sourceRun = await finishedRun("anything", "ok");
    const saved = await call(app, "POST", `/api/evals/sets/${setId}/cases`, { runId: sourceRun, expectations: [{ kind: "includes", value: "ok" }] });
    const caseId = saved.json.id as string;
    runtime.rawDb.prepare("UPDATE cortex_eval_cases SET launch_json = json_set(launch_json, '$.workspace', '/definitely/not/a/dir') WHERE id = ?").run(caseId);
    const started = await call(app, "POST", `/api/evals/cases/${caseId}/run`, {});
    const batchId = started.json.batchId as string;
    await until(async () => ((await call(app, "GET", `/api/evals/batches/${batchId}`)).json.batch as { status: string } | null)?.status === "done");
    const r = ((await call(app, "GET", `/api/evals/batches/${batchId}`)).json.results as Array<{ verdict: string; error?: string }>)[0];
    expect(r?.verdict).toBe("error");
    expect(r?.error).toBeTruthy();
  }, 30_000);
});
