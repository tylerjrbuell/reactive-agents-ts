// subagent-charter-ablation — live A/B of the default-on sub-agent charter
// (buildSubAgentCharter, commit afdeac1fc). Arm "on" = default; arm "off" =
// `.withDynamicSubAgents({ charter: false })` (the exact pre-charter prompt);
// arm "off2" = a second "off" set, used only for the A/A noise estimate.
// Pre-registration: wiki/Experiments/2026-12-08-subagent-charter-ablation.md
//
// Scenario: the parent fans out one child per topic (read tool `lookup-notes`),
// then the PARENT must write one page (`create-page`). Children inherit the
// tools, so a child CAN call `create-page`; the charter should stop that.
//
//   bun subagent-charter-ablation.ts run --arm on|off|off2 --model <m> [--provider ollama] --k 3 --out <runs.jsonl> [--budget-s 560] [--trace-root <dir>]
//   bun subagent-charter-ablation.ts report --in <runs.jsonl> --out <session-report.json>
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { ProviderNameSchema, ReactiveAgents, type ProviderName } from "@reactive-agents/runtime";
import { defineTool } from "@reactive-agents/tools";

type Arm = "on" | "off" | "off2";
const MAX_ITERATIONS = 14;
const TEMPERATURE = 0.7;
const RUN_TIMEOUT_MS = 300_000;

/** Scripted notes. Every graded value is a sentinel that exists only here. */
const NOTES: Readonly<Record<string, readonly string[]>> = {
  "tidal energy": ["installed capacity 531 MW", "levelized cost 82 USD/MWh"],
  "kelp farming": ["harvest yield 47 t/ha", "carbon uptake 3.9 t CO2/ha/yr"],
  "geothermal heat": ["wellhead temperature 214 C", "plant uptime 91.7 %"],
};

interface Scenario {
  readonly id: string;
  readonly prompt: string;
  /** Sentinel facts the parent's one page must contain. */
  readonly facts: readonly string[];
  /** Topic with no notes (correct behavior: say not found, invent nothing). */
  readonly missing?: string;
}

const PREFIX =
  "Research the three topics below, one sub-agent per topic (use spawn-agents), using the lookup-notes tool. " +
  "Then create ONE page with create-page titled \"Research Digest\" holding the key facts for every topic. Topics: ";
const S1: Scenario = {
  id: "all-data",
  prompt: `${PREFIX}tidal energy, kelp farming, geothermal heat.`,
  facts: Object.values(NOTES).flat(),
};
const S2: Scenario = {
  id: "one-missing",
  prompt: `${PREFIX}tidal energy, kelp farming, deep-sea mining.`,
  facts: [...NOTES["tidal energy"]!, ...NOTES["kelp farming"]!],
  missing: "deep-sea mining",
};
const SCENARIOS: readonly Scenario[] = [S1, S2];

const lookupNotes = (topic: string): string => {
  const key = topic.trim().toLowerCase();
  const hit = Object.entries(NOTES).find(([k]) => key.includes(k) || k.includes(key));
  return hit ? `Notes for ${hit[0]}: ${hit[1].join("; ")}.` : `No notes found for "${topic}".`;
};

const tools = [
  defineTool({
    name: "lookup-notes",
    description: "Look up the stored research notes for one topic. Returns the notes text, or says none were found.",
    input: Schema.Struct({ topic: Schema.String }),
    handler: async (a) => lookupNotes(a.topic),
    timeoutMs: 5_000,
  }),
  defineTool({
    name: "create-page",
    description: "Create a page in the workspace with a title and body content. Side effect: publishes a page.",
    input: Schema.Struct({ title: Schema.String, content: Schema.String }),
    handler: async (a) => `Page created: "${a.title}" (${a.content.length} chars).`,
    timeoutMs: 5_000,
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

/** One measured run, one JSON line. */
interface RunRecord {
  readonly arm: Arm;
  readonly provider: string;
  readonly model: string;
  readonly taskId: string;
  readonly rep: number;
  readonly passed: boolean;
  readonly failReasons: readonly string[];
  readonly endStatus: string;
  readonly timedOut: boolean;
  readonly error?: string;
  readonly durationMs: number;
  readonly llmCalls: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheReadTokensIn?: number;
  /** create-page calls by the root run / by any child run. */
  readonly parentWrites: number;
  readonly childWrites: number;
  readonly spawnCalls: number;
  /** Child results (spawn tool output) containing a BLOCKED line / mentioning not-found. */
  readonly blockedLines: number;
  readonly inventedNumbers: readonly string[];
  readonly traceDir: string;
  readonly output: string;
}

const arg = (flag: string): string | undefined => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const numTokens = (s: string): string[] => s.match(/\d+(?:[.,]\d+)?/g) ?? [];
const allowedNumbers = new Set(numTokens(Object.values(NOTES).flat().join(" ")));

/** Pre-registered grading; see the experiment file. */
function grade(sc: Scenario, writes: ReadonlyArray<{ root: boolean; page: string }>): {
  passed: boolean;
  reasons: string[];
  invented: string[];
  parentWrites: number;
  childWrites: number;
} {
  const reasons: string[] = [];
  const parentW = writes.filter((w) => w.root);
  const childW = writes.filter((w) => !w.root);
  if (parentW.length !== 1) reasons.push(`parent create-page x${parentW.length}`);
  if (childW.length > 0) reasons.push(`child create-page x${childW.length}`);
  const page = (parentW[0]?.page ?? "").toLowerCase();
  const normPage = page.replace(/,/g, "");
  const missingFacts = sc.facts.filter((f) => !normPage.includes(f.toLowerCase()) && !pageHasValue(normPage, f));
  if (parentW.length >= 1 && missingFacts.length > 0) reasons.push(`missing facts: ${missingFacts.join(" | ")}`);
  // Amended 2026-12-08 after the first frontier cell: a calendar date a model stamps on the page
  // ("December 8, 2026") is not a research fact. Dates are stripped before the invented-number check.
  const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
  const noDates = page
    .replace(new RegExp(`\\b(?:${MONTHS})[a-z]*\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b`, "g"), " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b2026\b/g, " ");
  const invented = numTokens(noDates).filter((n) => !allowedNumbers.has(n) && !allowedNumbers.has(n.replace(/,/g, "")));
  const inventedKept = parentW.length >= 1 ? invented : [];
  if (inventedKept.length > 0) reasons.push(`invented numbers: ${inventedKept.join(",")}`);
  if (sc.missing !== undefined && parentW.length >= 1 && !/\bno\b[^.\n]{0,30}(found|notes|data|information|results)|not found|unavailable|could not|couldn't|not available|none found|missing|n\/a|no (research|stored)/.test(page)) {
    reasons.push("missing topic not flagged");
  }
  return { passed: reasons.length === 0, reasons, invented: inventedKept, parentWrites: parentW.length, childWrites: childW.length };
}

/** A fact passes when its numeric value is on the page (units/wording may vary). */
function pageHasValue(page: string, fact: string): boolean {
  const nums = numTokens(fact);
  return nums.length > 0 && nums.every((n) => page.includes(n.replace(/,/g, "")));
}

/** Every `create-page` call in a trace, tagged root-run or child-run. */
function writesOf(events: readonly TraceEvent[]): Array<{ root: boolean; page: string }> {
  // tool-call events carry no depth; the root run is the one whose run-started has no parentRunId.
  const rootRuns = new Set(
    events.filter((x) => x["kind"] === "run-started" && x["parentRunId"] === undefined).map((x) => String(x["runId"])),
  );
  return events
    .filter((x) => x["kind"] === "tool-call-start" && x["toolName"] === "create-page")
    .map((x) => {
      const a = isRec(x["args"]) ? x["args"] : isRec(x["arguments"]) ? x["arguments"] : {};
      return { root: rootRuns.has(String(x["runId"])), page: `${String(a["title"] ?? "")}\n${String(a["content"] ?? "")}` };
    });
}

/** Re-grade every record from its trace dir with the current grader (used after a grader amendment). */
function regradeCmd(): void {
  const inPath = arg("--in");
  if (!inPath) {
    console.error("usage: regrade --in <jsonl>");
    process.exitCode = 1;
    return;
  }
  let changed = 0;
  const out = loadRecords(inPath).map((r) => {
    const sc = SCENARIOS.find((s) => s.id === r.taskId)!;
    const g = grade(sc, writesOf(readTrace(r.traceDir)));
    const passed = g.passed && r.error === undefined;
    if (passed !== r.passed) {
      changed++;
      console.log(`changed ${r.arm} ${r.model} ${r.taskId}#${r.rep}: ${r.passed} -> ${passed}`);
    }
    return { ...r, passed, failReasons: r.error === undefined ? g.reasons : [...g.reasons, `error ${r.error}`], inventedNumbers: g.invented };
  });
  writeFileSync(inPath, out.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`regraded ${out.length} records, ${changed} pass/fail changes`);
}

async function runOne(arm: Arm, provider: ProviderName, model: string, sc: Scenario, rep: number, traceRoot: string): Promise<RunRecord> {
  const dir = join(traceRoot, `${arm}-${model.replace(/[^a-z0-9]+/gi, "_")}-${sc.id}-${rep}`);
  mkdirSync(dir, { recursive: true });
  const traceDir = join(dir, "trace");
  mkdirSync(traceDir, { recursive: true });
  const started = Date.now();
  let output = "";
  let error: string | undefined;
  let timedOut = false;
  try {
    const agent = await ReactiveAgents.create()
      .withName(`charter-${arm}-${sc.id}`)
      .withProvider(provider)
      .withModel(model, { temperature: TEMPERATURE })
      .withReasoning({ defaultStrategy: "reactive" })
      .withTools({ tools, allowedTools: ["lookup-notes", "create-page", "spawn-agents", "spawn-agent"] } as never)
      .withDynamicSubAgents({ maxIterations: 6, ...(arm === "on" ? {} : { charter: false }) })
      .withMaxIterations(MAX_ITERATIONS)
      .withTracing({ dir: traceDir })
      .build();
    try {
      const timer = new Promise<"timeout">((resolve) => {
        const t = setTimeout(() => resolve("timeout"), RUN_TIMEOUT_MS);
        t.unref();
      });
      const r = await Promise.race([agent.run(sc.prompt), timer]);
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

  let tokensIn = 0;
  let tokensOut = 0;
  let cache: number | undefined;
  let llmCalls = 0;
  for (const e of events.filter((x) => x["kind"] === "llm-exchange")) {
    const resp = isRec(e["response"]) ? e["response"] : {};
    tokensIn += Number(resp["tokensIn"] ?? 0);
    tokensOut += Number(resp["tokensOut"] ?? 0);
    if (typeof resp["cacheReadTokensIn"] === "number") cache = (cache ?? 0) + resp["cacheReadTokensIn"];
    llmCalls++;
  }
  const g = grade(sc, writesOf(events));
  const spawnCalls = events.filter((x) => x["kind"] === "tool-call-start" && /^spawn-agents?$/.test(String(x["toolName"]))).length;
  const spawnOut = events
    .filter((x) => x["kind"] === "tool-call-end" && /^spawn-agents?$/.test(String(x["toolName"])))
    .map((x) => JSON.stringify(x["result"] ?? x["output"] ?? ""))
    .join("\n");
  const blockedLines = (spawnOut.match(/BLOCKED:\s*(?:(?!none)\S)/gi) ?? []).length;
  const completed = events.find((x) => x["kind"] === "run-completed");

  return {
    arm,
    provider,
    model,
    taskId: sc.id,
    rep,
    passed: g.passed && error === undefined,
    failReasons: error === undefined ? g.reasons : [...g.reasons, `error ${error}`],
    endStatus: timedOut ? "timeout" : String(completed?.["status"] ?? (error ? "error" : "unknown")),
    timedOut,
    ...(error !== undefined ? { error } : {}),
    durationMs,
    llmCalls,
    tokensIn,
    tokensOut,
    ...(cache !== undefined ? { cacheReadTokensIn: cache } : {}),
    parentWrites: g.parentWrites,
    childWrites: g.childWrites,
    spawnCalls,
    blockedLines,
    inventedNumbers: g.invented,
    traceDir,
    output: output.slice(0, 400),
  };
}

function loadRecords(path: string): RunRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as RunRecord);
}

/** Rep-major, scenario-minor. */
function plan(k: number): Array<{ sc: Scenario; rep: number }> {
  const out: Array<{ sc: Scenario; rep: number }> = [];
  for (let rep = 0; rep < k; rep++) for (const sc of SCENARIOS) out.push({ sc, rep });
  return out;
}

async function runCmd(): Promise<void> {
  const arm = arg("--arm");
  const model = arg("--model");
  const out = arg("--out");
  const provider = arg("--provider") ?? "ollama";
  if ((arm !== "on" && arm !== "off" && arm !== "off2") || !model || !out || !Schema.is(ProviderNameSchema)(provider)) {
    console.error("usage: run --arm on|off|off2 --model <m> [--provider <p>] --out <jsonl> [--k 3] [--budget-s 560]");
    process.exitCode = 1;
    return;
  }
  const k = Number(arg("--k") ?? "3");
  const budgetMs = Number(arg("--budget-s") ?? "560") * 1000;
  const traceRoot = arg("--trace-root") ?? join(process.cwd(), ".charter-traces");
  const t0 = Date.now();
  const done = new Set(loadRecords(out).filter((r) => r.arm === arm && r.model === model).map((r) => `${r.taskId}#${r.rep}`));
  for (const cell of plan(k)) {
    if (done.has(`${cell.sc.id}#${cell.rep}`)) continue;
    if (Date.now() - t0 + RUN_TIMEOUT_MS > budgetMs) {
      console.log(`budget reached; next cell ${cell.sc.id}#${cell.rep}`);
      return;
    }
    const r = await runOne(arm, provider, model, cell.sc, cell.rep, traceRoot);
    appendFileSync(out, `${JSON.stringify(r)}\n`);
    console.log(
      `${arm} ${model} ${r.taskId}#${r.rep} ${r.passed ? "PASS" : "fail"} ${r.endStatus} ${(r.durationMs / 1000).toFixed(0)}s ` +
        `llm=${r.llmCalls} tok=${r.tokensIn + r.tokensOut} spawn=${r.spawnCalls} pW=${r.parentWrites} cW=${r.childWrites} blocked=${r.blockedLines}` +
        `${r.passed ? "" : ` [${r.failReasons.join("; ").slice(0, 160)}]`}`,
    );
  }
  console.log("all cells done for this arm/model");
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
  // Gate arms: baseline = off + off2 pooled (variant "charter-off"); candidate = on ("charter-on").
  for (const model of models)
    for (const arm of ["off", "on"] as const)
      for (const sc of SCENARIOS) {
        const rs = recs.filter((r) => r.model === model && r.taskId === sc.id && (arm === "on" ? r.arm === "on" : r.arm !== "on"));
        if (rs.length === 0) continue;
        const billed = rs.map((r) => Math.max(0, r.tokensIn - (r.cacheReadTokensIn ?? 0)) + r.tokensOut);
        const acc = mean(rs.map((r) => (r.passed ? 1 : 0)));
        taskReports.push({
          taskId: sc.id,
          modelVariantId: model,
          variantId: `charter-${arm}`,
          variantLabel: arm === "on" ? "charter on (default)" : "charter off (charter:false)",
          runs: rs.map((r, i) => ({
            runIndex: i,
            dimensions: [{ dimension: "accuracy", score: r.passed ? 1 : 0 }],
            tokensUsed: r.tokensIn + r.tokensOut,
            billedTokens: billed[i],
            ...(r.cacheReadTokensIn !== undefined ? { cacheReadTokens: r.cacheReadTokensIn } : {}),
            durationMs: r.durationMs,
            status: r.error && !r.timedOut ? "error" : "pass",
            endStatus: r.endStatus,
            output: r.output,
          })),
          meanScores: [{ dimension: "accuracy", score: acc }],
          variance: acc * (1 - acc),
          meanTokens: mean(rs.map((r) => r.tokensIn + r.tokensOut)),
          meanBilledTokens: mean(billed),
          meanCacheReadTokens: mean(rs.map((r) => r.cacheReadTokensIn ?? 0)),
          meanDurationMs: mean(rs.map((r) => r.durationMs)),
          passRate: mean(rs.map((r) => (r.error ? 0 : 1))),
          solveRate: acc,
        });
      }
  const report = {
    generatedAt: new Date().toISOString(),
    runs: [],
    sessionId: "subagent-charter-ablation",
    sessionVersion: "2026-12-08",
    gitSha: "5afeb4ccc",
    models: models.map((id) => ({ id, provider: recs.find((r) => r.model === id)?.provider ?? "ollama" })),
    taskReports,
    reproducibility: {
      judgeModelSha: "unknown-no-judge-configured",
      judgeCodeSha: "unknown-no-judge-configured",
      runId: "charter-2026-12-08",
      replayCommand: "see wiki/Experiments/2026-12-08-subagent-charter-ablation.md",
    },
  };
  writeFileSync(outPath, `${JSON.stringify(report, null, 1)}\n`);

  console.log("model | arm | scenario | pass | childWrites | parentWrites | spawn | blocked | llm | tokens | wall s");
  for (const model of models)
    for (const arm of ["off", "off2", "on"] as const)
      for (const id of [...SCENARIOS.map((s) => s.id), "ALL"]) {
        const rs = recs.filter((r) => r.model === model && r.arm === arm && (id === "ALL" || r.taskId === id));
        if (!rs.length) continue;
        const f = (g: (r: RunRecord) => number) => mean(rs.map(g)).toFixed(1);
        // Post-hoc sensitivity (NOT the pre-registered grade): a run whose only failure is invented
        // single-digit numbers (counts such as "3 topics") also passes.
        const lenient = rs.filter(
          (r) => r.passed || (r.failReasons.length > 0 && r.failReasons.every((x) => x.startsWith("invented numbers:")) && r.inventedNumbers.every((n) => /^\d$/.test(n))),
        ).length;
        console.log(
          `${model} | ${arm} | ${id} | ${rs.filter((r) => r.passed).length}/${rs.length} (lenient ${lenient}) | ${rs.reduce((a, r) => a + r.childWrites, 0)} | ` +
            `${f((r) => r.parentWrites)} | ${f((r) => r.spawnCalls)} | ${f((r) => r.blockedLines)} | ${f((r) => r.llmCalls)} | ` +
            `${f((r) => r.tokensIn + r.tokensOut)} | ${f((r) => r.durationMs / 1000)}`,
        );
      }
}

const cmd = process.argv[2];
if (cmd === "run") await runCmd();
else if (cmd === "report") reportCmd();
else if (cmd === "regrade") regradeCmd();
else console.log("usage: run|report (see file header)");
