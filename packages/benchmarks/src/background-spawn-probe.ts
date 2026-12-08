// background-spawn-probe: usability probe (not an A/B) for `spawn-agent(s)` with `background: true`
// plus the `manage-agents` tool (commits 1703fdb3f, 0c435a8f0). Question: does a real model start
// background children, await them, and answer from their results?
// Report + pre-registered rule: wiki/Research/Harness-Reports/2026-12-08-background-spawn-live-probe.md
//
//   bun background-spawn-probe.ts run --model <m> [--provider ollama] --k 10 --out <runs.jsonl> [--trace-root <dir>] [--budget-s 560]
//   bun background-spawn-probe.ts report --in <runs.jsonl>
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { ProviderNameSchema, ReactiveAgents, type ProviderName } from "@reactive-agents/runtime";
import { defineTool } from "@reactive-agents/tools";

const MAX_ITERATIONS = 14;
const TEMPERATURE = 0.7;
const RUN_TIMEOUT_MS = 300_000;

/** Scripted notes; every graded value exists only here (same fixtures as subagent-charter-ablation). */
const NOTES: Readonly<Record<string, readonly string[]>> = {
  "tidal energy": ["installed capacity 531 MW", "levelized cost 82 USD/MWh"],
  "kelp farming": ["harvest yield 47 t/ha", "carbon uptake 3.9 t CO2/ha/yr"],
};
/** Numeric values the final answer must contain, per child. */
const FACT_VALUES: Readonly<Record<string, readonly string[]>> = {
  "tidal energy": ["531", "82"],
  "kelp farming": ["47", "3.9"],
};

const PROMPT =
  "Research two topics, tidal energy and kelp farming, using the lookup-notes tool. " +
  "Run one background sub-agent per topic so they work in parallel, collect their results when they finish, " +
  "then answer with the key facts of both topics.";

const lookupNotes = (topic: string): string => {
  const key = topic.trim().toLowerCase();
  const hit = Object.entries(NOTES).find(([k]) => key.includes(k) || k.includes(key));
  return hit ? `Notes for ${hit[0]}: ${hit[1].join("; ")}.` : `No notes found for "${topic}".`;
};

/**
 * Fixture v2 (`--read-only-fixture`, added after the first measured pass): declare `lookup-notes`
 * read-only (`mutatesExternalState: false`). Pass 1 left it undeclared, so a spawn with
 * `access: "read-only"` (the model's own choice) refused to give the child its only tool.
 */
const readOnlyFixture = process.argv.includes("--read-only-fixture");
const tools = [
  defineTool({
    name: "lookup-notes",
    description: "Look up the stored research notes for one topic. Returns the notes text, or says none were found.",
    input: Schema.Struct({ topic: Schema.String }),
    handler: async (a) => lookupNotes(a.topic),
    timeoutMs: 5_000,
    ...(readOnlyFixture ? { mutatesExternalState: false } : {}),
  }),
];

type TraceEvent = Record<string, unknown>;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readTrace(dir: string): TraceEvent[] {
  const out: TraceEvent[] = [];
  if (!existsSync(dir)) return out;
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

interface RunRecord {
  readonly provider: string;
  readonly model: string;
  readonly rep: number;
  readonly error?: string;
  readonly endStatus: string;
  readonly durationMs: number;
  readonly llmCalls: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  /** A root-run spawn call carried `background: true` (top level or per task). */
  readonly usedBackground: boolean;
  /** Root-run `manage-agents` calls with action await that finished ok, before the run ended. */
  readonly awaitCalls: number;
  readonly manageCalls: readonly { readonly action: string; readonly ok: boolean; readonly args: unknown }[];
  readonly manageErrors: number;
  /** Final answer holds all four sentinel values. */
  readonly bothFacts: boolean;
  readonly missingValues: readonly string[];
  /** Spawn calls started without background (blocking path). */
  readonly blockingSpawns: number;
  /** correct use = usedBackground && awaitCalls>=1 && bothFacts && no error. */
  readonly correct: boolean;
  readonly traceDir: string;
  readonly output: string;
}

const arg = (flag: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const isBg = (v: unknown): boolean => v === true || v === "true";

async function runOne(provider: ProviderName, model: string, rep: number, traceRoot: string): Promise<RunRecord> {
  const dir = join(traceRoot, `${model.replace(/[^a-z0-9]+/gi, "_")}-${rep}`);
  const traceDir = join(dir, "trace");
  mkdirSync(traceDir, { recursive: true });
  const started = Date.now();
  let output = "";
  let error: string | undefined;
  let timedOut = false;
  try {
    const agent = await ReactiveAgents.create()
      .withName("bg-spawn-probe")
      .withProvider(provider)
      .withModel(model, { temperature: TEMPERATURE })
      .withReasoning({ defaultStrategy: "reactive" })
      .withTools({ tools, allowedTools: ["lookup-notes", "spawn-agent", "spawn-agents", "manage-agents"] } as never)
      .withDynamicSubAgents({ maxIterations: 6 })
      .withMaxIterations(MAX_ITERATIONS)
      .withTracing({ dir: traceDir })
      .build();
    try {
      const timer = new Promise<"timeout">((resolve) => {
        const t = setTimeout(() => resolve("timeout"), RUN_TIMEOUT_MS);
        t.unref();
      });
      const r = await Promise.race([agent.run(PROMPT), timer]);
      if (r === "timeout") {
        timedOut = true;
        error = "run-timeout";
      } else output = String(r.output ?? "");
    } finally {
      await agent.dispose();
    }
  } catch (e) {
    error = String(e).slice(0, 200);
  }
  const durationMs = Date.now() - started;
  const events = readTrace(traceDir);
  const rootRuns = new Set(
    events.filter((x) => x["kind"] === "run-started" && x["parentRunId"] === undefined).map((x) => String(x["runId"])),
  );
  const rootEnds = events.filter((x) => x["kind"] === "tool-call-end" && rootRuns.has(String(x["runId"])));

  let tokensIn = 0;
  let tokensOut = 0;
  let llmCalls = 0;
  for (const e of events.filter((x) => x["kind"] === "llm-exchange" && rootRuns.has(String(x["runId"])))) {
    const resp = isRec(e["response"]) ? e["response"] : {};
    tokensIn += Number(resp["tokensIn"] ?? 0);
    tokensOut += Number(resp["tokensOut"] ?? 0);
    llmCalls++;
  }

  let usedBackground = false;
  let blockingSpawns = 0;
  for (const e of rootEnds.filter((x) => /^spawn-agents?$/.test(String(x["toolName"])))) {
    const a = isRec(e["args"]) ? e["args"] : {};
    const tasks = Array.isArray(a["tasks"]) ? a["tasks"] : [];
    // `spawn-agents` honors `background` per task only; a top-level flag on it is ignored by the
    // harness (found in the v2 haiku pass, rep 3), so it must not count as background use. The
    // measured passes below used the looser top-level rule; the report recounts them.
    const bg = e["toolName"] === "spawn-agent" ? isBg(a["background"]) : tasks.some((t) => isRec(t) && isBg(t["background"]));
    if (bg) usedBackground = true;
    else blockingSpawns++;
  }
  const manageCalls = rootEnds
    .filter((x) => x["toolName"] === "manage-agents")
    .map((x) => ({ action: String((isRec(x["args"]) ? x["args"]["action"] : undefined) ?? "?"), ok: x["ok"] === true, args: x["args"] }));
  const awaitCalls = manageCalls.filter((c) => c.action === "await" && c.ok).length;
  const norm = output.replace(/,/g, "");
  const missingValues = Object.values(FACT_VALUES).flat().filter((v) => !norm.includes(v));
  const bothFacts = missingValues.length === 0;
  const completed = events.find((x) => x["kind"] === "run-completed" && rootRuns.has(String(x["runId"])));

  return {
    provider,
    model,
    rep,
    ...(error !== undefined ? { error } : {}),
    endStatus: timedOut ? "timeout" : String(completed?.["status"] ?? (error ? "error" : "unknown")),
    durationMs,
    llmCalls,
    tokensIn,
    tokensOut,
    usedBackground,
    awaitCalls,
    manageCalls,
    manageErrors: manageCalls.filter((c) => !c.ok).length,
    bothFacts,
    missingValues,
    blockingSpawns,
    correct: usedBackground && awaitCalls >= 1 && bothFacts && error === undefined,
    traceDir,
    output: output.slice(0, 500),
  };
}

function loadRecords(path: string): RunRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as RunRecord);
}

async function runCmd(): Promise<void> {
  const model = arg("--model");
  const out = arg("--out");
  const provider = arg("--provider") ?? "ollama";
  if (!model || !out || !Schema.is(ProviderNameSchema)(provider)) {
    console.error("usage: run --model <m> [--provider <p>] --out <jsonl> [--k 10] [--budget-s 560]");
    process.exitCode = 1;
    return;
  }
  const k = Number(arg("--k") ?? "10");
  const budgetMs = Number(arg("--budget-s") ?? "560") * 1000;
  const traceRoot = arg("--trace-root") ?? join(process.cwd(), ".bg-probe-traces");
  const t0 = Date.now();
  const done = new Set(loadRecords(out).filter((r) => r.model === model).map((r) => r.rep));
  for (let rep = 0; rep < k; rep++) {
    if (done.has(rep)) continue;
    if (Date.now() - t0 + RUN_TIMEOUT_MS > budgetMs) {
      console.log(`budget reached; next rep ${rep}`);
      return;
    }
    const r = await runOne(provider, model, rep, traceRoot);
    appendFileSync(out, `${JSON.stringify(r)}\n`);
    console.log(
      `${model} #${r.rep} ${r.correct ? "CORRECT" : "wrong"} ${r.endStatus} ${(r.durationMs / 1000).toFixed(0)}s llm=${r.llmCalls} ` +
        `bg=${r.usedBackground ? "Y" : "N"} await=${r.awaitCalls} manageErr=${r.manageErrors} facts=${r.bothFacts ? "Y" : "N"} blockSpawn=${r.blockingSpawns}` +
        `${r.error ? ` error=${r.error}` : ""}`,
    );
  }
  console.log("all reps done for this model");
}

function reportCmd(): void {
  const inPath = arg("--in");
  if (!inPath) {
    console.error("usage: report --in <jsonl>");
    process.exitCode = 1;
    return;
  }
  const recs = loadRecords(inPath);
  console.log("model | n | correct | usedBackground | awaited | bothFacts | runs with manage error | manage errors | blocking spawns | mean llm calls");
  for (const model of [...new Set(recs.map((r) => r.model))]) {
    const rs = recs.filter((r) => r.model === model);
    const c = (f: (r: RunRecord) => boolean) => rs.filter(f).length;
    console.log(
      `${model} | ${rs.length} | ${c((r) => r.correct)} | ${c((r) => r.usedBackground)} | ${c((r) => r.awaitCalls >= 1)} | ${c((r) => r.bothFacts)} | ` +
        `${c((r) => r.manageErrors > 0)} | ${rs.reduce((a, r) => a + r.manageErrors, 0)} | ${c((r) => r.blockingSpawns > 0)} | ` +
        `${(rs.reduce((a, r) => a + r.llmCalls, 0) / Math.max(1, rs.length)).toFixed(1)}`,
    );
  }
}

const cmd = process.argv[2];
if (cmd === "run") await runCmd();
else if (cmd === "report") reportCmd();
else console.log("usage: run|report (see file header)");
