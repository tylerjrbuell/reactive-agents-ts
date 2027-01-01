/**
 * Convergence Wave 0, slice 0.1 (SDK arms): zero-token measurement of what two
 * SDK harness configurations put on the model wire across three kernel iterations.
 *
 *   bun packages/benchmarks/src/convergence-wave0-probe.ts --out <json> [--merge <cortex-json>] [--md <file>]
 *
 * Decision rule (fixed before measuring): the probe RECORDS, it never judges.
 * `prefixStable` and `toolsStable` are reported, not asserted; churn is a legitimate
 * finding. The test pins only structure (three iterations per arm, the schema) and
 * the instrument's own determinism.
 *
 * Capture seam (no production edit): the builder's model service is replaced with
 * `withReplayLLM` by a recording wrapper over the deterministic test provider. The
 * wrapper sees the exact `CompletionRequest` the kernel sends: `systemPrompt`,
 * `messages`, `tools`. The Cortex arms (apps/cortex wave-0 test) use the same seam and
 * the same definitions, so a merged file compares like with like.
 *
 * Per-iteration definitions (an iteration is one kernel think call, purpose `think`):
 *  - systemPrefix: `request.systemPrompt` as sent (the cacheable prefix).
 *  - volatileTail: the messages after the last assistant message, as JSON (the
 *    trailing user and tool-result turns the kernel appends fresh each iteration).
 *  - toolSchema:   `JSON.stringify(request.tools)` (wire tool list, order preserved).
 *  - hashes:       sha256 hex, first 12 chars. `toolsHash` is over canonical JSON
 *    (object keys sorted, array order kept: a reorder is genuine cache churn).
 *  - token fields: `ceil(chars / 4)`, an ESTIMATE, not a tokenizer count.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Data, Layer } from "effect";
import {
  LLMService,
  TestLLMService,
  type CompletionRequest,
  type TestTurn,
} from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "@reactive-agents/runtime";

/** A wave-0 instrument input error (bad merge file, duplicate arm, bad CLI flags). Shared with the trace-mining script. */
export class Wave0InstrumentError extends Data.TaggedError("Wave0InstrumentError")<{ readonly message: string }> {}

/** One kernel think call, as measured on the wire. */
export interface IterationRecord {
  readonly iter: number;
  readonly visibleToolNames: readonly string[];
  readonly toolSchemaChars: number;
  readonly toolSchemaTokensEst: number;
  readonly systemPrefixChars: number;
  readonly systemPrefixTokensEst: number;
  readonly volatileTailChars: number;
  readonly volatileTailTokensEst: number;
  readonly systemHash: string;
  readonly toolsHash: string;
}

/** One measured arm (a harness configuration run for three iterations). */
export interface ArmRecord {
  readonly arm: string;
  readonly configNote: string;
  readonly iterations: readonly IterationRecord[];
  readonly prefixStable: boolean;
  readonly toolsStable: boolean;
}

/** The combined output file. */
export interface ProbeOutput {
  readonly schemaVersion: 1;
  readonly note: string;
  readonly arms: readonly ArmRecord[];
}

export const ITERATIONS = 3;

const TOKEN_NOTE = "Token fields are ceil(chars / 4) ESTIMATES, not tokenizer counts.";

/** Two scripted harmless tool calls, then the final answer: three kernel iterations. */
export const SCENARIO: readonly TestTurn[] = [
  { toolCall: { name: "file-read", args: { path: "./wave0-probe-missing-a.txt" } } },
  { toolCall: { name: "file-read", args: { path: "./wave0-probe-missing-b.txt" } } },
  { text: "FINAL ANSWER: probe done." },
];

const PROBE_TASK = "Probe: read ./wave0-probe-missing-a.txt then ./wave0-probe-missing-b.txt, then answer.";

const sha12 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);
const est = (chars: number): number => Math.ceil(chars / 4);

/** Canonical JSON: object keys sorted recursively, array order preserved. */
export const canonicalJson = (v: unknown): string => {
  const norm = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(norm)
      : x !== null && typeof x === "object"
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, val]) => [k, norm(val)]),
          )
        : x;
  return JSON.stringify(norm(v));
};

/** Measure one model request into an {@link IterationRecord}. */
export const iterationOf = (iter: number, req: CompletionRequest): IterationRecord => {
  const tools = req.tools ?? [];
  const toolSchemaJson = JSON.stringify(tools);
  const system = req.systemPrompt ?? "";
  let lastAssistant = -1;
  for (let i = req.messages.length - 1; i >= 0; i--) {
    if (req.messages[i]!.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const tail = JSON.stringify(req.messages.slice(lastAssistant + 1));
  return {
    iter,
    visibleToolNames: tools.map((t) => t.name),
    toolSchemaChars: toolSchemaJson.length,
    toolSchemaTokensEst: est(toolSchemaJson.length),
    systemPrefixChars: system.length,
    systemPrefixTokensEst: est(system.length),
    volatileTailChars: tail.length,
    volatileTailTokensEst: est(tail.length),
    systemHash: sha12(system),
    toolsHash: sha12(canonicalJson(tools)),
  };
};

/** Build an {@link ArmRecord} from the think requests an arm sent. */
export const armFrom = (arm: string, configNote: string, requests: readonly CompletionRequest[]): ArmRecord => {
  const iterations = requests.slice(0, ITERATIONS).map((r, i) => iterationOf(i, r));
  const same = (f: (r: IterationRecord) => string): boolean => new Set(iterations.map(f)).size === 1;
  return {
    arm,
    configNote,
    iterations,
    prefixStable: same((r) => r.systemHash),
    toolsStable: same((r) => r.toolsHash),
  };
};

const recordingLayer = (sink: CompletionRequest[], scenario: readonly TestTurn[]): Layer.Layer<LLMService> => {
  const inner = TestLLMService([...scenario]);
  const keep = (request: CompletionRequest): void => {
    if (request.purpose === undefined || request.purpose === "think") sink.push(request);
  };
  return Layer.succeed(LLMService, {
    ...inner,
    complete: (request: CompletionRequest) => {
      keep(request);
      return inner.complete(request);
    },
    stream: (request: CompletionRequest) => {
      keep(request);
      return inner.stream(request);
    },
  } as typeof LLMService.Service);
};

/** Size of the seeded file the supplementary arm reads (chars): large enough to be a big tool result. */
const BIG_FILE_CHARS = 4_000;

/**
 * The SDK arms. `tools` is the exact argument passed to `.withTools(...)`.
 * `sdk-builtins-file-bigresult` is SUPPLEMENTARY (not in the brief's two arms): the
 * scripted reads of missing files return tiny errors, so it adds a workspace with one
 * large file to see whether a big tool result changes the surface (the first probe of
 * this seam saw a `recall` tool appear after a large result).
 */
export const SDK_ARMS = [
  { arm: "sdk-default", configNote: ".withTools()", tools: undefined, bigResult: false },
  { arm: "sdk-builtins-file", configNote: '.withTools({ builtins: "file" })', tools: { builtins: "file" }, bigResult: false },
  {
    arm: "sdk-builtins-file-bigresult",
    configNote: `.withTools({ builtins: "file", workspace: <tmp> }), iter-0 file-read returns a ${BIG_FILE_CHARS}-char file (supplementary)`,
    tools: { builtins: "file" },
    bigResult: true,
  },
] as const;

/** Run one SDK arm on the test provider and measure the requests it sent. */
export const measureSdkArm = async (spec: (typeof SDK_ARMS)[number]): Promise<ArmRecord> => {
  const sink: CompletionRequest[] = [];
  const ws = spec.bigResult ? mkdtempSync(join(tmpdir(), "wave0-sdk-ws-")) : undefined;
  try {
    if (ws !== undefined) {
      writeFileSync(join(ws, "big.txt"), Array.from({ length: BIG_FILE_CHARS / 40 }, (_, i) => `line ${String(i).padStart(4, "0")} ${"x".repeat(28)}`).join("\n"));
    }
    const scenario: readonly TestTurn[] =
      ws !== undefined
        ? [
            { toolCall: { name: "file-read", args: { path: "big.txt" } } },
            { toolCall: { name: "file-read", args: { path: "./wave0-probe-missing-b.txt" } } },
            { text: "FINAL ANSWER: probe done." },
          ]
        : spec.tools === undefined
          ? [
              { toolCall: { name: "recall", args: { key: "wave0-probe-a", content: "a" } } },
              { toolCall: { name: "recall", args: { key: "wave0-probe-b", content: "b" } } },
              { text: "FINAL ANSWER: probe done." },
            ]
          : SCENARIO;
    const base = ReactiveAgents.create()
      .withName(`wave0-${spec.arm}`)
      .withProvider("test")
      .withTestScenario([...scenario])
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(6);
    const tools = ws === undefined ? spec.tools : { ...spec.tools, workspace: ws };
    const configured = tools === undefined ? base.withTools() : base.withTools(tools);
    const agent = await configured.withReplayLLM(recordingLayer(sink, scenario)).build();
    try {
      await agent.run(PROBE_TASK);
    } finally {
      await agent.dispose();
    }
    return armFrom(spec.arm, spec.configNote, sink);
  } finally {
    if (ws !== undefined) rmSync(ws, { recursive: true, force: true });
  }
};

/** Measure every SDK arm, in order. */
export const measureSdkArms = async (): Promise<readonly ArmRecord[]> => {
  const out: ArmRecord[] = [];
  for (const spec of SDK_ARMS) out.push(await measureSdkArm(spec));
  return out;
};

/** Parse an arms file: `{ arms: [...] }` or a bare array. Throws a clear error on any other shape. */
export const parseArmsFile = (text: string, label: string): readonly ArmRecord[] => {
  const raw: unknown = JSON.parse(text);
  const list: unknown = Array.isArray(raw) ? raw : (raw as { arms?: unknown } | null)?.arms;
  if (!Array.isArray(list)) throw new Wave0InstrumentError({ message: `${label}: expected an array or { arms: [...] }` });
  for (const a of list as readonly Partial<ArmRecord>[]) {
    if (typeof a?.arm !== "string" || !Array.isArray(a.iterations)) {
      throw new Wave0InstrumentError({ message: `${label}: each arm needs { arm: string, iterations: [...] }` });
    }
  }
  return list as readonly ArmRecord[];
};

/** Combine arm lists into one output, SDK arms first; an arm name seen twice is an error (no silent overwrite). */
export const combine = (...lists: readonly (readonly ArmRecord[])[]): ProbeOutput => {
  const arms = lists.flat();
  const seen = new Set<string>();
  for (const a of arms) {
    if (seen.has(a.arm)) throw new Wave0InstrumentError({ message: `duplicate arm "${a.arm}" in merge` });
    seen.add(a.arm);
  }
  return { schemaVersion: 1, note: TOKEN_NOTE, arms };
};

const verdict = (stable: boolean): string => (stable ? "stable" : "CHURN");

/** Markdown: one summary table, then one per-iteration table per arm. */
export const renderMarkdown = (out: ProbeOutput): string => {
  const lines: string[] = [`> ${out.note}`, ""];
  lines.push("| arm | iter-0 visible tools | prefix | tools |", "|---|---|---|---|");
  for (const a of out.arms) {
    const names = a.iterations[0]?.visibleToolNames ?? [];
    lines.push(`| ${a.arm} | ${names.length === 0 ? "(none)" : names.join(", ")} | ${verdict(a.prefixStable)} | ${verdict(a.toolsStable)} |`);
  }
  for (const a of out.arms) {
    lines.push("", `### ${a.arm}`, "", `Config: \`${a.configNote}\``, "");
    lines.push(
      "| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |",
      "|---|---|---|---|---|---|---|",
    );
    for (const it of a.iterations) {
      lines.push(
        `| ${it.iter} | ${it.visibleToolNames.length} | ${it.toolSchemaChars} / ${it.toolSchemaTokensEst} | ${it.systemPrefixChars} / ${it.systemPrefixTokensEst} | ${it.volatileTailChars} / ${it.volatileTailTokensEst} | ${it.systemHash} | ${it.toolsHash} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
};

const flag = (argv: readonly string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

/** CLI entry. Exported so tests can drive it without a subprocess. */
export const main = async (argv: readonly string[]): Promise<void> => {
  const outPath = flag(argv, "--out");
  if (outPath === undefined) {
    throw new Wave0InstrumentError({ message: "usage: convergence-wave0-probe.ts --out <json> [--merge <cortex-json>] [--md <file>]" });
  }
  const mergePath = flag(argv, "--merge");
  const sdk = await measureSdkArms();
  const merged = mergePath === undefined ? [] : parseArmsFile(readFileSync(mergePath, "utf8"), mergePath);
  const out = combine(sdk, merged);
  writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
  const md = renderMarkdown(out);
  const mdPath = flag(argv, "--md");
  if (mdPath !== undefined) writeFileSync(mdPath, md);
  process.stdout.write(md);
};

if (import.meta.main) {
  await main(process.argv.slice(2));
  process.exit(0);
}
