// context-starvation-ablation — live A/B of commit 87ab67ab3 (compaction
// digests + index-mode tool-schema budget + recursive description strip) on
// MCP-heavy tasks, against a LOCAL fixture MCP server with 40 real-size
// Notion schemas. Pre-registration:
// wiki/Research/Harness-Reports/2026-12-01-context-starvation-ablation.md
//
// The two arms are two checkouts of the same commit: "on" as committed, "off"
// with 87ab67ab3 reverted (the commit has no switch). This script is copied
// byte-identical into each checkout and run from there, so each arm imports
// its own packages/reasoning.
//
//   bun context-starvation-ablation.ts run --arm on|off --model <m> [--provider ollama] --k 5 --out <runs.jsonl> [--budget-s 560] [--trace-root <dir>]
//   bun context-starvation-ablation.ts report --in <runs.jsonl> --out <session-report.json>
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { ProviderNameSchema, ReactiveAgents, type ProviderName } from "@reactive-agents/runtime";
import { defineTool } from "@reactive-agents/tools";
import { TASKS, priceReport, searchResults, type LoggedCall } from "./context-starvation/fixture-data.js";

const MAX_ITERATIONS = 24;
const TEMPERATURE = 0.7;
const RUN_TIMEOUT_MS = 360_000;
const FIXTURE_TOOLS = (
  JSON.parse(readFileSync(join(import.meta.dir, "context-starvation", "notion-tools.json"), "utf8")) as {
    readonly tools: ReadonlyArray<{ readonly name: string }>;
  }
).tools.map((t) => `notion/${t.name}`);

/** One measured run, one JSON line in the results file. */
interface RunRecord {
  readonly arm: "on" | "off";
  /**
   * Provider the run used. ABSENT on records from drivers that hard-coded
   * ollama; the report reads absent as "ollama". The gate treats ollama tiers
   * as token-free, so a paid tier labelled ollama silently drops the cost leg.
   */
  readonly provider?: string;
  readonly model: string;
  readonly taskId: string;
  readonly rep: number;
  readonly passed: boolean;
  readonly endStatus: string;
  readonly timedOut: boolean;
  readonly error?: string;
  readonly durationMs: number;
  readonly llmCalls: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  /**
   * Input tokens served from the provider's prompt cache, summed over the
   * run's `llm-exchange` events. ABSENT when no exchange reported a cache
   * count (Ollama never does): unmeasured, not 0.
   */
  readonly cacheReadTokensIn?: number;
  readonly meanTokensInPerTurn: number;
  readonly maxTokensInPerTurn: number;
  readonly toolCalls: number;
  readonly repeatedIdenticalCalls: number;
  readonly priceCalls: number;
  readonly searchCalls: number;
  readonly recallCalls: number;
  readonly writeCalls: number;
  /** Turns whose resolved surface hid a tool for the schema budget (mechanism 2 fired). */
  readonly budgetHiddenTurns: number;
  /** Turns whose request carried a compaction stub with digest lines (mechanism 1 fired). */
  readonly digestStubTurns: number;
  /** Turns whose projection dropped refs (compaction ran, either arm). */
  readonly compactionTurns: number;
  readonly firstTurnTools: number;
  readonly traceDir: string;
  readonly output: string;
}

const arg = (flag: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

function loadRecords(path: string): RunRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as RunRecord);
}

const localTools = [
  defineTool({
    name: "coin-price",
    description: "Get the current USD price, 24h/7d/30d change, market cap and volume for one or more crypto symbols.",
    input: Schema.Struct({ coins: Schema.Array(Schema.String), currency: Schema.optional(Schema.String) }),
    handler: async (a) => priceReport(a.coins),
    timeoutMs: 5_000,
  }),
  defineTool({
    name: "market-search",
    description: "Search recent market news and analysis on the web. Returns ranked results with snippets.",
    input: Schema.Struct({ query: Schema.String, maxResults: Schema.optional(Schema.Number) }),
    handler: async (a) => searchResults(a.query, a.maxResults ?? 3),
    timeoutMs: 5_000,
  }),
];

type TraceEvent = Record<string, unknown>;

function readTrace(dir: string): TraceEvent[] {
  const out: TraceEvent[] = [];
  for (const f of readdirSync(dir)) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as TraceEvent);
      } catch {
        // partial line from an interrupted run
      }
    }
  }
  return out;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Cached input tokens over the run's exchanges, from `response.cacheReadTokensIn`.
 * `undefined` when no exchange carried the field: the provider does not report
 * a cache count, so the figure is unmeasured and must not read as 0 hits.
 */
function cachedInputOf(events: readonly TraceEvent[]): number | undefined {
  let sum: number | undefined;
  for (const e of events) {
    if (e["kind"] !== "llm-exchange" || !isRec(e["response"])) continue;
    const n = e["response"]["cacheReadTokensIn"];
    if (typeof n === "number") sum = (sum ?? 0) + n;
  }
  return sum;
}

/** A record's cached tokens; records written before the field existed are re-read from their trace. */
function cachedInputOfRecord(r: RunRecord): number | undefined {
  if (r.cacheReadTokensIn !== undefined) return r.cacheReadTokensIn;
  // The 2026-12-01 A/B recorded `--trace-root` unexpanded ("~/.cache/...").
  const dir = r.traceDir.startsWith("~/") ? join(homedir(), r.traceDir.slice(2)) : r.traceDir;
  return existsSync(dir) ? cachedInputOf(readTrace(dir)) : undefined;
}

function messagesText(e: TraceEvent): string {
  const msgs = e["messages"];
  return Array.isArray(msgs) ? JSON.stringify(msgs) : "";
}

async function runOne(
  arm: "on" | "off",
  provider: ProviderName,
  model: string,
  taskId: string,
  rep: number,
  traceRoot: string,
): Promise<RunRecord> {
  const task = TASKS.find((t) => t.id === taskId)!;
  const dir = join(traceRoot, `${arm}-${model.replace(/[^a-z0-9]+/gi, "_")}-${taskId}-${rep}`);
  mkdirSync(dir, { recursive: true });
  const callLog = join(dir, "fixture-calls.jsonl");
  const traceDir = join(dir, "trace");
  mkdirSync(traceDir, { recursive: true });
  const started = Date.now();
  let output = "";
  let error: string | undefined;
  let timedOut = false;
  try {
    const agent = await ReactiveAgents.create()
      .withName(`csf-${arm}-${taskId}`)
      .withProvider(provider)
      .withModel(model, { temperature: TEMPERATURE })
      .withReasoning({ defaultStrategy: "reactive" })
      .withTools({ tools: localTools, allowedTools: ["coin-price", "market-search", ...FIXTURE_TOOLS] } as never)
      .withMCP([{ name: "notion", transport: "stdio", command: "bun", args: [join(import.meta.dir, "context-starvation", "fixture-mcp-server.ts"), callLog] }])
      .withMaxIterations(MAX_ITERATIONS)
      .withTracing({ dir: traceDir })
      .build();
    try {
      const timer = new Promise<"timeout">((resolve) => {
        const t = setTimeout(() => resolve("timeout"), RUN_TIMEOUT_MS);
        t.unref();
      });
      const r = await Promise.race([agent.run(task.prompt), timer]);
      if (r === "timeout") {
        timedOut = true;
        error = "run-timeout";
      } else {
        output = String(r.output ?? "");
      }
    } finally {
      await agent.dispose();
    }
  } catch (e) {
    error = String(e).slice(0, 200);
  }
  const durationMs = Date.now() - started;

  const calls: LoggedCall[] = existsSync(callLog)
    ? readFileSync(callLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LoggedCall)
    : [];
  const events = readTrace(traceDir);
  const turnsIn: number[] = [];
  let tokensOut = 0;
  let digestStubTurns = 0;
  let firstTurnTools = -1;
  for (const e of events.filter((x) => x["kind"] === "llm-exchange")) {
    const resp = isRec(e["response"]) ? e["response"] : {};
    turnsIn.push(Number(resp["tokensIn"] ?? 0));
    tokensOut += Number(resp["tokensOut"] ?? 0);
    if (messagesText(e).includes("Their tool results, oldest first")) digestStubTurns++;
    if (firstTurnTools < 0 && Array.isArray(e["toolSchemaNames"])) firstTurnTools = (e["toolSchemaNames"] as unknown[]).length;
  }
  const starts = events.filter((x) => x["kind"] === "tool-call-start");
  const sig = starts.map((x) => `${String(x["toolName"])}:${JSON.stringify(x["args"] ?? x["arguments"] ?? {})}`);
  const seen = new Set<string>();
  let repeated = 0;
  for (const s of sig) {
    if (seen.has(s)) repeated++;
    seen.add(s);
  }
  const named = (n: (t: string) => boolean) => starts.filter((x) => n(String(x["toolName"]))).length;
  const budgetHiddenTurns = events.filter(
    (x) => x["kind"] === "tool-surface-resolved" && JSON.stringify(x["reasons"] ?? "").includes("over the tool-schema budget"),
  ).length;
  const compactionTurns = events.filter(
    (x) => x["kind"] === "projection-rendered" && Array.isArray(x["droppedRefs"]) && (x["droppedRefs"] as unknown[]).length > 0,
  ).length;
  const completed = events.find((x) => x["kind"] === "run-completed");
  const tokensIn = turnsIn.reduce((a, b) => a + b, 0);
  const cacheReadTokensIn = cachedInputOf(events);

  return {
    arm,
    provider,
    model,
    taskId,
    rep,
    passed: task.grade(calls),
    endStatus: timedOut ? "timeout" : String(completed?.["status"] ?? (error ? "error" : "unknown")),
    timedOut,
    ...(error !== undefined ? { error } : {}),
    durationMs,
    llmCalls: turnsIn.length,
    tokensIn,
    tokensOut,
    ...(cacheReadTokensIn !== undefined ? { cacheReadTokensIn } : {}),
    meanTokensInPerTurn: turnsIn.length ? Math.round(tokensIn / turnsIn.length) : 0,
    maxTokensInPerTurn: turnsIn.length ? Math.max(...turnsIn) : 0,
    toolCalls: starts.length,
    repeatedIdenticalCalls: repeated,
    priceCalls: named((t) => t === "coin-price"),
    searchCalls: named((t) => t === "market-search"),
    recallCalls: named((t) => t === "recall"),
    writeCalls: calls.length,
    budgetHiddenTurns,
    digestStubTurns,
    compactionTurns,
    firstTurnTools,
    traceDir,
    output: output.slice(0, 400),
  };
}

/** Pre-registered order: rep-major, task-minor. Each arm/model pair walks it from the first missing cell. */
function plan(k: number): Array<{ taskId: string; rep: number }> {
  const out: Array<{ taskId: string; rep: number }> = [];
  for (let rep = 0; rep < k; rep++) for (const t of TASKS) out.push({ taskId: t.id, rep });
  return out;
}

async function runCmd(): Promise<void> {
  const arm = arg("--arm");
  const model = arg("--model");
  const out = arg("--out");
  const provider = arg("--provider") ?? "ollama";
  if ((arm !== "on" && arm !== "off") || !model || !out || !Schema.is(ProviderNameSchema)(provider)) {
    console.error("usage: run --arm on|off --model <m> [--provider <ollama|openai|anthropic|...>] --out <jsonl>");
    process.exitCode = 1;
    return;
  }
  const k = Number(arg("--k") ?? "5");
  const budgetMs = Number(arg("--budget-s") ?? "560") * 1000;
  const traceRoot = arg("--trace-root") ?? join(process.cwd(), ".csf-traces");
  const t0 = Date.now();
  const done = new Set(loadRecords(out).filter((r) => r.arm === arm && r.model === model).map((r) => `${r.taskId}#${r.rep}`));
  for (const cell of plan(k)) {
    if (done.has(`${cell.taskId}#${cell.rep}`)) continue;
    // Start a run only if a full timeout still fits in the budget.
    if (Date.now() - t0 + RUN_TIMEOUT_MS > budgetMs) {
      console.log(`budget reached; next cell ${cell.taskId}#${cell.rep}`);
      return;
    }
    const r = await runOne(arm, provider, model, cell.taskId, cell.rep, traceRoot);
    appendFileSync(out, `${JSON.stringify(r)}\n`);
    console.log(
      `${arm} ${model} ${r.taskId}#${r.rep} ${r.passed ? "PASS" : "fail"} ${r.endStatus} ${(r.durationMs / 1000).toFixed(0)}s ` +
        `turns=${r.llmCalls} in/turn=${r.meanTokensInPerTurn} calls=${r.toolCalls} rep=${r.repeatedIdenticalCalls} ` +
        `price=${r.priceCalls} recall=${r.recallCalls} budgetHid=${r.budgetHiddenTurns} digest=${r.digestStubTurns} ` +
        `compact=${r.compactionTurns} tools1=${r.firstTurnTools}${r.error ? ` ERR ${r.error.slice(0, 80)}` : ""}`,
    );
  }
  console.log("all cells done for this arm/model");
}

/** Wilson 95% interval for s successes in n. */
function wilson(s: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.96;
  const p = s / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function reportCmd(): void {
  const inPath = arg("--in");
  const outPath = arg("--out");
  if (!inPath || !outPath) {
    console.error("usage: report --in <jsonl> --out <json>");
    process.exitCode = 1;
    return;
  }
  const recs = loadRecords(inPath);
  const models = [...new Set(recs.map((r) => r.model))];
  const taskReports = [];
  for (const model of models)
    for (const arm of ["off", "on"] as const)
      for (const t of TASKS) {
        const rs = recs.filter((r) => r.model === model && r.arm === arm && r.taskId === t.id);
        if (rs.length === 0) continue;
        const acc = mean(rs.map((r) => (r.passed ? 1 : 0)));
        const tok = mean(rs.map((r) => r.tokensIn + r.tokensOut));
        // Billed = (input - cache read) + output, the RunScore contract. A run
        // whose provider reported no cache count is unmeasured: cacheReadTokens
        // stays absent and billed equals raw, never a fabricated 0-hit figure.
        const cached = rs.map(cachedInputOfRecord);
        const billed = rs.map((r, i) => Math.max(0, r.tokensIn - (cached[i] ?? 0)) + r.tokensOut);
        taskReports.push({
          taskId: t.id,
          modelVariantId: model,
          variantId: arm === "on" ? "csf-on" : "csf-off",
          // Arms of the 2026-12-01 rerun registration (the first, 87ab67ab3-revert registration is void).
          variantLabel: arm === "on" ? "137eadb8e (local dev)" : "ec3927ee0 (origin/dev)",
          runs: rs.map((r, i) => ({
            runIndex: r.rep,
            dimensions: [{ dimension: "accuracy", score: r.passed ? 1 : 0 }],
            tokensUsed: r.tokensIn + r.tokensOut,
            billedTokens: billed[i],
            ...(cached[i] !== undefined ? { cacheReadTokens: cached[i] } : {}),
            durationMs: r.durationMs,
            status: r.error && !r.timedOut ? "error" : "pass",
            endStatus: r.endStatus,
            output: r.output,
          })),
          meanScores: [{ dimension: "accuracy", score: acc }],
          variance: acc * (1 - acc),
          meanTokens: tok,
          meanBilledTokens: mean(billed),
          // TaskReport contract: 0 when unreported (the gate reads `?? 0`).
          meanCacheReadTokens: mean(cached.map((c) => c ?? 0)),
          meanDurationMs: mean(rs.map((r) => r.durationMs)),
          passRate: mean(rs.map((r) => (r.error ? 0 : 1))),
          solveRate: acc,
        });
      }
  const report = {
    generatedAt: new Date().toISOString(),
    runs: [],
    sessionId: "context-starvation-ablation",
    sessionVersion: "2026-12-01",
    gitSha: "137eadb8e-vs-ec3927ee0",
    // From the records: the gate's token-free rule keys on provider === "ollama".
    models: models.map((id) => ({ id, provider: recs.find((r) => r.model === id)?.provider ?? "ollama" })),
    taskReports,
    reproducibility: {
      judgeModelSha: "unknown-no-judge-configured",
      judgeCodeSha: "unknown-no-judge-configured",
      runId: "csf-2026-12-01",
      replayCommand: "see wiki/Research/Harness-Reports/2026-12-01-context-starvation-ablation.md",
    },
  };
  writeFileSync(outPath, `${JSON.stringify(report, null, 1)}\n`);

  console.log("model | arm | task | pass | wilson95 | in/turn | turns | calls | repeats | price | recall | wall s");
  for (const model of models)
    for (const t of [...TASKS.map((x) => x.id), "ALL"])
      for (const arm of ["off", "on"] as const) {
        const rs = recs.filter((r) => r.model === model && r.arm === arm && (t === "ALL" || r.taskId === t));
        if (!rs.length) continue;
        const s = rs.filter((r) => r.passed).length;
        const [lo, hi] = wilson(s, rs.length);
        const f = (g: (r: RunRecord) => number) => mean(rs.map(g)).toFixed(1);
        console.log(
          `${model} | ${arm} | ${t} | ${s}/${rs.length} | ${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}% | ` +
            `${f((r) => r.meanTokensInPerTurn)} | ${f((r) => r.llmCalls)} | ${f((r) => r.toolCalls)} | ` +
            `${f((r) => r.repeatedIdenticalCalls)} | ${f((r) => r.priceCalls)} | ${f((r) => r.recallCalls)} | ` +
            `${f((r) => r.durationMs / 1000)} | act budget=${rs.filter((r) => r.budgetHiddenTurns > 0).length} ` +
            `digest=${rs.filter((r) => r.digestStubTurns > 0).length} compact=${rs.filter((r) => r.compactionTurns > 0).length} ` +
            `timeouts=${rs.filter((r) => r.timedOut).length}`,
        );
      }
  console.log(`wrote ${taskReports.length} cells to ${outPath}`);
}

const cmd = process.argv[2];
if (cmd === "run") await runCmd();
else if (cmd === "report") reportCmd();
else console.log("usage: run|report (see file header)");
