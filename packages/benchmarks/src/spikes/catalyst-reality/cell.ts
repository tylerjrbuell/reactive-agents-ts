// File: src/spikes/catalyst-reality/cell.ts
//
// One scenario cell = one `runSession` call (the bench's own fixtures, hidden grader,
// billed tokens and traces). The same function serves the live runner (Ollama or
// Anthropic) and the zero-token scripted run (`provider: "test"` + the scenario's
// script), so a scenario that grades and lints clean scripted is known-good plumbing
// before any model is billed.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ReactiveAgentBuilder } from "@reactive-agents/runtime"
import { runSession } from "../../runner.js"
import { isSolved } from "../../report-format.js"
import { H3_VARIANT } from "../../h3/run-h3.js"
import type { ModelVariant, RunScore } from "../../types.js"
import type { Scenario, ScenarioInstance } from "./types.js"

/** The default-path arm every cell runs under: tools + reasoning, nothing opt-in. */
export const REALITY_VARIANT = H3_VARIANT

export interface CellResult {
  readonly scenarioId: string
  readonly cellDir: string
  readonly traceDir: string
  readonly traceFile: string | null
  readonly instance: ScenarioInstance
  readonly run: RunScore | undefined
  readonly solved: boolean
  readonly accuracy: number | null
  readonly status: string
  /** Error text of a cell that never produced a graded run (`status` "error" or "no-run"); null otherwise. */
  readonly error: string | null
  readonly durationMs: number
  readonly billedTokens: number | null
  readonly tokens: number
}

/** Why a cell did not run: the run score's `output` carries `Error: <message>` for an errored run. */
export function cellError(run: RunScore | undefined): string | null {
  if (!run) return "no run report returned by the session"
  if (run.status !== "error") return null
  return run.output.length > 0 ? run.output : "errored with no message"
}

/** Run `prepare`, then seed `cellSeed` files (absolute paths under `cellDir`, by contract of the scenario factory) before a run. */
export function seedCell(instance: ScenarioInstance): void {
  instance.prepare?.()
  for (const f of instance.cellSeed) {
    mkdirSync(dirname(f.path), { recursive: true })
    writeFileSync(f.path, f.content, "utf8")
  }
}

/** Model variant that replays the scenario script on the deterministic `test` provider. */
export function scriptedModel(instance: ScenarioInstance): ModelVariant {
  return { id: "test", provider: "test", model: "test", scenarios: { [instance.task.id]: instance.script } }
}

export async function runCell(args: {
  readonly scenario: Scenario
  readonly model: ModelVariant
  readonly traceDir: string
  readonly cellRoot?: string
  readonly timeoutMs: number
  /** Local-model decoding window and residency (live Ollama cells). Absent for the scripted provider. */
  readonly modelParams?: { readonly numCtx?: number; readonly ollamaKeepAlive?: string }
}): Promise<CellResult> {
  const cellDir = mkdtempSync(join(args.cellRoot ?? tmpdir(), `cr-${args.scenario.id}-`))
  const instance = args.scenario.make({ cellDir })
  seedCell(instance)
  mkdirSync(args.traceDir, { recursive: true })
  const model = args.model.provider === "test" ? scriptedModel(instance) : args.model
  const configure = (builder: ReactiveAgentBuilder): void => {
    instance.configure?.(builder)
    // Last builder step: the one seam for `num_ctx` / `keep_alive` from a bench cell (`withModel` params).
    // `withModel` accepts `numCtx` only; Ollama `keep_alive` is a provider option (`withProvider(.., { keepAlive })`).
    if (args.modelParams) {
      const { numCtx, ollamaKeepAlive } = args.modelParams
      if (ollamaKeepAlive !== undefined) builder.withProvider(model.provider as "ollama", { keepAlive: ollamaKeepAlive })
      builder.withModel(model.model, numCtx !== undefined ? { numCtx } : {})
    }
  }
  const rep = await runSession({
    id: "catalyst-reality", name: "Catalyst reality suite", version: "1.0.0",
    taskIds: [instance.task.id], tasks: [instance.task], models: [model], harnessVariants: [REALITY_VARIANT],
    runs: 1, traceDir: args.traceDir, concurrency: 1, timeoutMs: args.timeoutMs, logLevel: "silent",
    ...(instance.configure || args.modelParams ? { buildHooks: { configure } } : {}),
  })
  const r0 = rep.taskReports?.[0]?.runs[0]
  const traceFile = r0?.traceId ? join(args.traceDir, `${r0.traceId}.jsonl`) : null
  return {
    scenarioId: args.scenario.id, cellDir, traceDir: args.traceDir,
    traceFile: traceFile && existsSync(traceFile) ? traceFile : null,
    instance, run: r0,
    solved: r0 ? isSolved(r0) : false,
    accuracy: r0?.dimensions.find((d) => d.dimension === "accuracy")?.score ?? null,
    status: r0?.status ?? "no-run",
    error: cellError(r0),
    durationMs: Math.round(r0?.durationMs ?? 0),
    billedTokens: r0?.billedTokens ?? null,
    tokens: r0?.tokensUsed ?? 0,
  }
}
