import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { makeRunCauseReader } from "../services/run-cause.js";
import { makeRunFactsReader, type FactsRead, type ReadOptions } from "../services/run-facts-reader.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

type Ev = Record<string, unknown>;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 1, 12);
const jsonl = (events: readonly Ev[]): string => events.map((e) => JSON.stringify(e)).join("\n") + "\n";

interface RunOpts {
  readonly model?: string;
  readonly startedAt?: number;
  readonly depth?: number;
  readonly origin?: string;
  readonly strategy?: string;
}

/** A run whose every tool call fails three loops in a row: `tool-failure`. */
function failedRun(runId: string, o: RunOpts = {}): Ev[] {
  const t = o.startedAt ?? NOW - 1000;
  const base = { runId, depth: o.depth ?? 0, timestamp: t };
  const call = (i: number): Ev => ({ ...base, iter: i, seq: i + 1, kind: "tool-call-end", toolName: "http-get", ok: false, args: { url: String(i) }, error: "ECONNREFUSED" });
  return [
    { ...base, iter: -1, seq: 0, kind: "run-started", task: "fetch", model: o.model ?? "m-b", provider: "ollama", config: { builder: { strategy: o.strategy ?? "reactive" } }, ...(o.origin ? { origin: o.origin } : {}) },
    call(0),
    call(1),
    call(2),
    { ...base, iter: -1, seq: 9, kind: "run-completed", status: "failure", terminatedBy: "max_iterations", totalTokens: 10, totalCostUsd: 0, durationMs: 5 },
  ];
}

/** A clean success. */
function okRun(runId: string, o: RunOpts = {}): Ev[] {
  const base = { runId, depth: o.depth ?? 0, timestamp: o.startedAt ?? NOW - 2000 };
  return [
    { ...base, iter: -1, seq: 0, kind: "run-started", task: "t", model: o.model ?? "m-a", provider: "ollama", config: { builder: { strategy: o.strategy ?? "reactive" } }, ...(o.origin ? { origin: o.origin } : {}) },
    { ...base, iter: 0, seq: 1, kind: "guard-fired", guard: "terminal_decision", outcome: "terminate", reason: "end_turn", metadata: { terminatedBy: "end_turn", status: "done", authority: "model-final" } },
    { ...base, iter: -1, seq: 2, kind: "run-completed", status: "success", terminatedBy: "end_turn", output: "42", totalTokens: 1, totalCostUsd: 0, durationMs: 1 },
  ];
}

let dir = "";
beforeEach(() => {
  dir = tmpDir("facts-reader");
});
afterAll(() => rmTmpDirs());

const put = (runId: string, events: readonly Ev[], ageMs = 0): string => {
  const file = join(dir, `${runId}.jsonl`);
  writeFileSync(file, jsonl(events));
  const t = (NOW - ageMs) / 1000;
  utimesSync(file, t, t);
  return file;
};

const reader = (extra: { clock?: () => number } = {}) =>
  makeRunFactsReader({ analyzer: makeRunCauseReader({ dirs: () => [dir] }), dirs: () => [dir], now: () => NOW, ...extra });
const read = (r: ReturnType<typeof reader>, o: Partial<ReadOptions> = {}): Promise<FactsRead> =>
  Effect.runPromise(r.read({ limit: 100, budgetMs: 60_000, ...o }));

describe("run facts reader", () => {
  test("reads the diagnosis, model, provider, strategy and tool outcomes of every top-level run", async () => {
    put("FAIL1", failedRun("FAIL1"));
    put("OK1", okRun("OK1"));
    const r = await read(reader());
    const byId = new Map(r.facts.map((f) => [f.runId, f]));
    expect(byId.get("FAIL1")).toMatchObject({ model: "m-b", provider: "ollama", strategy: "reactive", cause: "tool-failure", verdict: "environment" });
    expect(byId.get("FAIL1")?.toolStats).toEqual([{ tool: "http-get", calls: 3, failures: 3, sampleError: "ECONNREFUSED" }]);
    expect(byId.get("OK1")).toMatchObject({ model: "m-a", cause: "none", verdict: "not-failed" });
    expect(r.sample).toMatchObject({ considered: 2, analysed: 2, skipped: 0, partial: false, capped: false });
  });

  test("a trimmed real trace (a success that kept failing a Notion tool) and a failed run both appear", async () => {
    copyFileSync(join(import.meta.dir, "fixtures", "notion-validation-success-trace.jsonl"), join(dir, "01M8QTCZ80WW9NVSETNA2QCXP3.jsonl"));
    put("FAIL1", failedRun("FAIL1", { startedAt: 1796095769892 + 1000 }));
    const r = await read(reader({}), { windowMs: undefined });
    const notion = r.facts.find((f) => f.runId === "01M8QTCZ80WW9NVSETNA2QCXP3");
    expect(notion).toMatchObject({ model: "qwen3:4b", provider: "ollama", strategy: "reactive", startedAt: 1796095769892 });
    expect(notion?.toolStats.find((t) => t.tool === "notion/notion-create-pages")).toMatchObject({ calls: 2, failures: 2 });
    expect(notion?.toolStats.find((t) => t.tool === "notion/notion-create-pages")?.sampleError).toStartWith("MCP tool notion-create-pages failed: Input validation error");
    expect(r.facts.some((f) => f.runId === "FAIL1" && f.cause === "tool-failure")).toBe(true);
  });

  test("sub-agent runs, cortex-utility runs and direct model calls are skipped, and counted as skipped", async () => {
    put("TOP", okRun("TOP"));
    put("CHILD", okRun("CHILD", { depth: 1 }));
    put("UTIL", okRun("UTIL", { origin: "cortex-utility" }));
    put("DIRECT", [{ runId: "DIRECT", iter: 0, seq: 0, timestamp: NOW, kind: "llm-exchange", provider: "p", model: "m", requestKind: "complete", purpose: "think", systemPrompt: "s", messages: [], response: { content: "hi" } }]);
    const r = await read(reader());
    expect(r.facts.map((f) => f.runId)).toEqual(["TOP"]);
    expect(r.sample).toMatchObject({ considered: 4, analysed: 1, skipped: 3 });
  });

  test("the window keeps runs started inside it, by file age and by the run's own start time", async () => {
    put("NEW", okRun("NEW", { startedAt: NOW - DAY }), DAY);
    put("OLD", okRun("OLD", { startedAt: NOW - 20 * DAY }), 20 * DAY);
    // Recently touched file, old run (a resumed segment): the run's start decides.
    put("RESUMED", okRun("RESUMED", { startedAt: NOW - 20 * DAY }), 0);
    const r = await read(reader(), { windowMs: 7 * DAY });
    expect(r.facts.map((f) => f.runId)).toEqual(["NEW"]);
    expect(r.sample.considered).toBe(2);
    const all = await read(reader(), {});
    expect(all.facts.map((f) => f.runId).sort()).toEqual(["NEW", "OLD", "RESUMED"]);
  });

  test("a cap analyses the newest files and says it capped", async () => {
    put("A", okRun("A"), 3 * DAY);
    put("B", okRun("B"), 2 * DAY);
    put("C", okRun("C"), DAY);
    const r = await read(reader(), { limit: 2 });
    expect(r.facts.map((f) => f.runId).sort()).toEqual(["B", "C"]);
    expect(r.sample).toMatchObject({ considered: 3, analysed: 2, capped: true, partial: false, limit: 2 });
  });

  test("the time budget stops the read early, newest first, and sets partial", async () => {
    for (const [i, id] of ["A", "B", "C", "D"].entries()) put(id, okRun(id), (4 - i) * DAY);
    let t = 0;
    const r = await read(reader({ clock: () => (t += 10) }), { budgetMs: 25 });
    expect(r.sample.partial).toBe(true);
    expect(r.facts.length).toBeGreaterThan(0);
    expect(r.facts.length).toBeLessThan(4);
    expect(r.facts.map((f) => f.runId)).toEqual(["D", "C", "B", "A"].slice(0, r.facts.length));
  });

  test("a second read does no re-analysis; a changed trace file (size or mtime) is re-analysed", async () => {
    const file = put("FAIL1", failedRun("FAIL1", { model: "m-b" }));
    const r = reader();
    expect((await read(r)).facts[0]?.model).toBe("m-b");
    // Same size, same mtime, different content: only a cache hit can still say m-b.
    const before = statSync(file);
    writeFileSync(file, jsonl(failedRun("FAIL1", { model: "m-c" })));
    utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);
    expect((await read(r)).facts[0]?.model).toBe("m-b");
    // A new mtime is a changed file.
    const later = (before.mtimeMs + 5000) / 1000;
    utimesSync(file, later, later);
    expect((await read(r)).facts[0]?.model).toBe("m-c");
  });

  test("a corrupt trace is skipped, not a failed read", async () => {
    put("OK1", okRun("OK1"));
    writeFileSync(join(dir, "BAD.jsonl"), "{not json\n");
    const r = await read(reader());
    expect(r.facts.map((f) => f.runId)).toEqual(["OK1"]);
    expect(r.sample.skipped).toBe(1);
  });

  test("an empty or missing trace directory is zero runs", async () => {
    const r = await read(reader());
    expect(r.facts).toEqual([]);
    expect(r.sample).toEqual({ considered: 0, analysed: 0, skipped: 0, partial: false, capped: false, limit: 100 });
    const missing = makeRunFactsReader({ analyzer: makeRunCauseReader({ dirs: () => [] }), dirs: () => [join(dir, "nope")], now: () => NOW });
    expect((await Effect.runPromise(missing.read({ limit: 10, budgetMs: 1000 }))).facts).toEqual([]);
  });
});
