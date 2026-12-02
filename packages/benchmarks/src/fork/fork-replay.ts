// File: src/fork/fork-replay.ts
/**
 * Fork-replay counterfactual: the effect of ONE mechanism activation on ONE
 * recorded H3 run.
 *
 * Whole-run A/B cannot see a mechanism that fires on 0-5% of runs. A fork asks
 * the per-activation question directly: take a recorded run where mechanism X
 * first acted before model call `i`; rebuild the same bench cell (same task,
 * tier, seed, work dir, harness build); answer calls `0..i-1` from the
 * recording; go live (seeded) from call `i`, once with X as recorded (the
 * control arm `on`, which should reproduce the original outcome) and once with
 * X toggled off (arm `off`). The outcome difference between the arms is X's
 * causal effect on that run.
 *
 *   bun run src/fork/fork-replay.ts --results <h3 results.json> --cell '<tier>|<task>|<run>' \
 *     (--activation <activity-key fragment> | --fork-at <n>) --arm on|off [--toggle <FORK_TOGGLES key>] \
 *     --out <abs forks.json> --trace-root <abs dir> [--cell-timeout-sec 180] [--allow-date-mismatch]
 *
 * One arm per process: several harness flags are read at module load. An env
 * flag toggle (e.g. `RA_BUDGET_ANSWER_TURN=0`) goes on the command line of the
 * `off` arm; `--toggle` names a builder-level toggle (`guard:duplicate_guard`,
 * `controller:earlyStop`, `stall-off`, ...). Both arms pin the recording's
 * Date line and stall threshold. Each fork appends one record to `--out`.
 *
 * Fidelity is reported per fork, never assumed (see prefix-replay-llm.ts):
 * `prefixDivergedAt` (the rebuilt prefix's request differed from the recording),
 * and `firstDivergence` (first call, prefix or suffix, whose request differs
 * from the original run's). A control fork reproduces the original when its
 * outcome matches and `firstDivergence` is null.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { eventActivityKeys, loadTrace, type TraceEvent } from "@reactive-agents/trace"
import type { ReactiveAgentBuilder } from "@reactive-agents/runtime"
import { GUARD_IDS } from "@reactive-agents/reasoning"
import type { ModelVariant } from "../types.js"
import { runSession } from "../runner.js"
import { isSolved } from "../report-format.js"
import { localDateOf } from "../seed.js"
import { H3_TASKS } from "../h3/tasks.js"
import { H3_SELECTABLE_TASKS } from "../h3/tasks-v2.js"
import { h3SuiteHash } from "../h3/freeze.js"
import { H3_TIERS, H3_VARIANT, H3_VERSION, type H3Cell } from "../h3/run-h3.js"
import { readH3Results, resultsRootOf, toStoredPath } from "../h3/results-paths.js"
import {
  callEventIndex,
  emptyForkLog,
  forkPointOf,
  makePrefixReplayLLMLayer,
  recordedCalls,
  recordedStructuredBefore,
  type RecordedCall,
} from "./prefix-replay-llm.js"

/** Stall threshold the `stall-off` toggle sets: no run reaches it, so stall handling never acts. */
export const STALL_OFF_THRESHOLD = 1_000_000

/**
 * Builder-level mechanism toggles a fork's `off` arm can apply. Each switches
 * off ONE mechanism and nothing else (2026-12-02 hooks):
 *
 * - `guard:<id>`: one act-time guard, by its `guard-fired` id
 *   (`withHarness({ disabledGuards: [id] })`, ids from `GUARD_IDS`);
 * - `controller:<decision>`: one reactive-controller decision
 *   (`withReactiveIntelligence({ controller: { <decision>: false } })`; the
 *   controller config merges per key, so the other decisions stay on and the
 *   controller stays present);
 * - `stall-off`: the kernel's stall handling (stall deliverable and the
 *   required-tool nudges it gates), by a stall threshold no run reaches.
 *
 * Both arms pin the recorded stall threshold and date first (see
 * {@link recordedPins}); a toggle applied after them wins.
 */
export const FORK_TOGGLES: Readonly<Record<string, (b: ReactiveAgentBuilder) => void>> = {
  ...Object.fromEntries(
    GUARD_IDS.map((id): [string, (b: ReactiveAgentBuilder) => void] => [`guard:${id}`, (b) => void b.withHarness({ disabledGuards: [id] })]),
  ),
  "controller:earlyStop": (b) => void b.withReactiveIntelligence({ controller: { earlyStop: false } }),
  "controller:strategySwitch": (b) => void b.withReactiveIntelligence({ controller: { strategySwitch: false } }),
  "controller:toolFailureRedirect": (b) => void b.withReactiveIntelligence({ controller: { toolFailureRedirect: false } }),
  "stall-off": (b) => void b.withStallPolicy({ stallThreshold: STALL_OFF_THRESHOLD }),
}

/** What both arms pin to the recording: the prompt's Date line and the stall threshold in force. */
export interface RecordedPins {
  /** Value of the recorded system prompt's `Date:` line; null when no prompt has one. */
  readonly date: string | null
  /** Stall threshold the recorded run used; null when it cannot be derived (long-horizon run without a recorded value). */
  readonly stallThreshold: number | null
}

/**
 * The recording's date and stall threshold. The threshold is the recorded
 * `run-started.config.mechanisms.stallThreshold` when present (code from
 * 2026-12-02 on), else the default the run had: 4 with reactive intelligence,
 * 2 without (no long-horizon profile). Pure.
 */
export function recordedPins(events: readonly TraceEvent[]): RecordedPins {
  let date: string | null = null
  for (const e of events) {
    if (e.kind !== "llm-exchange" || !e.systemPrompt) continue
    const m = /^Date: (.+)$/m.exec(e.systemPrompt)
    if (m) {
      date = m[1]!.trim()
      break
    }
  }
  const started = events.find((e) => e.kind === "run-started")
  const mech = (started?.kind === "run-started" ? (started.config as { mechanisms?: Record<string, unknown> } | undefined)?.mechanisms : undefined) ?? {}
  const explicit = mech["stallThreshold"]
  const stallThreshold =
    typeof explicit === "number" ? explicit : mech["longHorizon"] === true ? null : mech["reactiveIntelligence"] === true ? 4 : 2
  return { date, stallThreshold }
}

/** One fork's record. */
export interface ForkRecord {
  readonly cellId: string
  readonly originalTrace: string
  readonly activation: string | null
  readonly forkAt: number
  readonly arm: "on" | "off"
  readonly toggle: string | null
  readonly env: Readonly<Record<string, string>>
  /** Date and stall threshold pinned in both arms (null: not pinned). */
  readonly pinned: RecordedPins
  readonly seed: number | null
  readonly original: { readonly solved: boolean; readonly accuracy: number | null; readonly calls: number; readonly billedTokens: number | null }
  readonly fork: {
    readonly solved: boolean
    readonly accuracy: number | null
    readonly calls: number
    readonly replayed: number
    readonly live: number
    readonly billedTokens: number | null
    readonly status: string
    readonly traceFile: string | null
    readonly wallSec: number
  }
  /** First prefix call whose rebuilt request differed from the recording; null = faithful prefix. */
  readonly prefixDivergedAt: number | null
  /** First call (any) whose request differs from the original run's; null = same requests throughout. */
  readonly firstDivergence: number | null
  readonly truncatedPrefixResponses: number
  /** Prefix responses replayed without their thinking (the trace keeps a capped preview only). */
  readonly thinkingNotReplayed: number
  /** `completeStructured` calls (planner, classifier) replayed from the prefix / sent live. */
  readonly structured: { readonly replayed: number; readonly live: number; readonly recordedInPrefix: number }
  /** Same solved flag and same accuracy as the original. */
  readonly sameOutcome: boolean
  readonly createdAt: string
}

/**
 * First call of `fork` whose request matches no unused call of `original`
 * (order-insensitive, as concurrent calls are recorded in completion order);
 * when every fork call matched, the shorter length if the counts differ;
 * null when both runs sent the same requests.
 */
export function firstDivergence(original: readonly RecordedCall[], fork: readonly RecordedCall[]): number | null {
  const used = new Set<number>()
  for (let i = 0; i < fork.length; i++) {
    const j = original.findIndex((c, k) => !used.has(k) && c.key === fork[i]!.key)
    if (j < 0) return i
    used.add(j)
  }
  return original.length === fork.length ? null : Math.min(original.length, fork.length)
}

const actsAs = (fragment: string) => (e: TraceEvent): boolean => eventActivityKeys(e).some((k) => k.includes(fragment))

/** Fork point of the first event whose activity keys include `fragment`. */
export function activationForkPoint(events: readonly TraceEvent[], fragment: string): number | null {
  return forkPointOf(events, actsAs(fragment))
}

/** Event index where the prefix ends: the activation event, else the fork-point model call. */
export function prefixEndIndex(events: readonly TraceEvent[], forkAt: number, activation: string | null): number {
  const at = activation === null ? -1 : events.findIndex(actsAs(activation))
  return at >= 0 ? at : callEventIndex(events, forkAt)
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const RA_ENV = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[0].startsWith("RA_") && e[1] !== undefined && e[0] !== "RA_BENCH_SEED"))

function appendRecord(out: string, rec: ForkRecord): void {
  const prior: ForkRecord[] = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as { forks: ForkRecord[] }).forks : []
  mkdirSync(dirname(out), { recursive: true })
  const tmp = `${out}.tmp`
  writeFileSync(tmp, JSON.stringify({ forks: [...prior, rec] }, null, 2))
  renameSync(tmp, out)
}

async function main(): Promise<number> {
  const resultsFile = arg("results")
  const cellId = arg("cell")
  const armArg = arg("arm")
  const out = arg("out")
  const traceRoot = arg("trace-root")
  if (!resultsFile || !cellId || (armArg !== "on" && armArg !== "off") || !out || !traceRoot || !isAbsolute(out) || !isAbsolute(traceRoot)) {
    console.error("usage: --results <h3.json> --cell '<tier>|<task>|<run>' (--activation <key> | --fork-at <n>) --arm on|off [--toggle <name>] --out <abs.json> --trace-root <abs dir> [--cell-timeout-sec 180] [--allow-date-mismatch]")
    return 2
  }
  const toggle = arg("toggle") ?? null
  if (toggle !== null && !FORK_TOGGLES[toggle]) {
    console.error(`fork: unknown --toggle ${toggle}; known: ${Object.keys(FORK_TOGGLES).join(", ")}`)
    return 2
  }
  const results = readH3Results(resultsFile)
  const cell: H3Cell | undefined = results.cells.find((c) => c.cellId === cellId)
  if (!cell?.traceFile) {
    console.error(`fork: no cell ${cellId} with a trace in ${resultsFile}`)
    return 2
  }
  const original = await loadTrace(cell.traceFile)
  const pins = recordedPins(original.events)
  // The system prompt renders the local date. Both arms pin the recorded Date line
  // (`withEnvironment({ Date })`); a recording without one on another day cannot replay.
  if (pins.date === null && cell.promptDate && cell.promptDate !== localDateOf() && !process.argv.includes("--allow-date-mismatch")) {
    console.error(`fork: cell ${cellId} was recorded on ${cell.promptDate}, today is ${localDateOf()}, and its prompt has no Date line to pin`)
    return 2
  }
  const recorded = recordedCalls(original.events)
  const activation = arg("activation") ?? null
  const forkAtArg = arg("fork-at")
  const forkAt = activation !== null ? activationForkPoint(original.events, activation) : forkAtArg !== undefined ? Number(forkAtArg) : null
  if (forkAt === null || !Number.isInteger(forkAt) || forkAt < 0) {
    console.error(`fork: no fork point (activation ${activation ?? "-"} not in ${cell.traceFile}, or bad --fork-at)`)
    return 2
  }
  const structuredPrefix = recordedStructuredBefore(original.events, prefixEndIndex(original.events, forkAt, activation))
  // Tiers a scratch wrapper registered for the recording (gemma4:e4b, qwen3:14b) are
  // local Ollama models named in the results' model digests.
  const model: ModelVariant | undefined =
    H3_TIERS[cell.tier] ??
    (results.provenance?.modelDigests?.[cell.tier] !== undefined
      ? { id: cell.tier, provider: "ollama", model: cell.tier, contextTier: "local" }
      : undefined)
  if (!model || (model.provider !== "ollama" && model.provider !== "gemini")) {
    console.error(`fork: tier ${cell.tier} is not a supported live tier`)
    return 2
  }
  const thinking = H3_VARIANT.type === "internal" ? H3_VARIANT.config.thinking : undefined
  const log = emptyForkLog()
  const traceDir = join(traceRoot, cell.tier.replace(/[^\w.-]/g, "_"), cell.taskId, `run${cell.run}`, `${armArg}-at${forkAt}`)
  mkdirSync(traceDir, { recursive: true })
  const prevTraceEnv = process.env.REACTIVE_AGENTS_TRACE_DIR
  process.env.REACTIVE_AGENTS_TRACE_DIR = traceDir
  const t0 = Date.now()
  const timeoutSec = Number(arg("cell-timeout-sec") ?? 180)
  const toggleFn = armArg === "off" && toggle !== null ? FORK_TOGGLES[toggle] : undefined
  let rep
  try {
    rep = await runSession({
      id: "h3-fork",
      name: "H3 fork-replay",
      version: H3_VERSION,
      taskIds: [cell.taskId],
      // The frozen 12-task definitions when the task is one of them (the full-suite
      // recording path), else the selectable set (a `--task` targeted run's path).
      tasks: H3_TASKS.some((t) => t.id === cell.taskId) ? H3_TASKS : H3_SELECTABLE_TASKS,
      models: [model],
      harnessVariants: [H3_VARIANT],
      runs: 1,
      traceDir,
      concurrency: 1,
      timeoutMs: timeoutSec * 1000,
      logLevel: "silent",
      suiteHash: h3SuiteHash(),
      ...(cell.seed !== undefined ? { seed: cell.seed } : {}),
      buildHooks: {
        configure: (b) => {
          b.withReplayLLM(
            makePrefixReplayLLMLayer({
              recorded,
              forkAt,
              structuredPrefix,
              provider: model.provider === "gemini" ? "gemini" : "ollama",
              model: model.model,
              log,
              ...(thinking !== undefined ? { thinking } : {}),
            }),
          )
          if (pins.date !== null) b.withEnvironment({ Date: pins.date })
          if (pins.stallThreshold !== null) b.withStallPolicy({ stallThreshold: pins.stallThreshold })
          toggleFn?.(b)
        },
      },
    })
  } finally {
    if (prevTraceEnv === undefined) delete process.env.REACTIVE_AGENTS_TRACE_DIR
    else process.env.REACTIVE_AGENTS_TRACE_DIR = prevTraceEnv
  }
  const run0 = rep.taskReports?.[0]?.runs[0]
  const forkTrace = run0?.traceId ? join(traceDir, `${run0.traceId}.jsonl`) : null
  const forkCalls = forkTrace ? recordedCalls((await loadTrace(forkTrace)).events) : []
  const acc = run0?.dimensions.find((d) => d.dimension === "accuracy")?.score ?? null
  const solved = run0 ? isSolved(run0) : false
  const rec: ForkRecord = {
    cellId,
    // Repo-relative, like an H3 results file: fork records are committed to the wiki.
    originalTrace: toStoredPath(cell.traceFile, resultsRootOf(out)),
    activation,
    forkAt,
    arm: armArg,
    toggle: armArg === "off" ? toggle : null,
    env: RA_ENV(),
    pinned: pins,
    seed: cell.seed ?? null,
    original: { solved: cell.solved, accuracy: cell.accuracy, calls: recorded.length, billedTokens: cell.billedTokens },
    fork: {
      solved,
      accuracy: acc,
      calls: forkCalls.length,
      replayed: log.calls.filter((c) => c.mode === "replayed").length,
      live: log.calls.filter((c) => c.mode === "live").length,
      billedTokens: run0?.billedTokens ?? null,
      status: run0?.status ?? "no-run",
      traceFile: forkTrace === null ? null : toStoredPath(forkTrace, resultsRootOf(out)),
      wallSec: Math.round((Date.now() - t0) / 1000),
    },
    prefixDivergedAt: log.prefixDivergedAt,
    firstDivergence: forkTrace ? firstDivergence(recorded, forkCalls) : null,
    truncatedPrefixResponses: log.truncatedPrefixResponses,
    thinkingNotReplayed: log.thinkingNotReplayed,
    structured: { replayed: log.structuredReplayed, live: log.structuredLive, recordedInPrefix: structuredPrefix.length },
    sameOutcome: solved === cell.solved && acc === cell.accuracy,
    createdAt: new Date().toISOString(),
  }
  appendRecord(out, rec)
  console.log(
    `[fork] ${cellId} ${armArg}${rec.toggle ? `(${rec.toggle})` : ""} at call ${forkAt}: solved ${cell.solved}→${solved} acc ${cell.accuracy?.toFixed(2) ?? "-"}→${acc?.toFixed(2) ?? "-"} ` +
      `calls ${recorded.length}→${forkCalls.length} (replayed ${rec.fork.replayed}, live ${rec.fork.live}) prefixDiverged=${rec.prefixDivergedAt ?? "no"} firstDivergence=${rec.firstDivergence ?? "none"} structured ${rec.structured.replayed}r/${rec.structured.live}l ${rec.fork.wallSec}s`,
  )
  return 0
}

if (import.meta.main) process.exit(await main())
