// File: src/spikes/v020-local-proof.ts
//
// v0.20 launch-gate measurement: the RA default path vs a plain tool loop on the
// same multi-step tool tasks, small local Ollama models, n per (task, model, arm).
// Report + decision rule: wiki/Research/Harness-Reports/2026-11-30-v0.20-local-model-proof.md
//
// Reuse, not new machinery: every cell is ONE `runSession` call (fixtures, hidden
// deterministic graders, billed tokens, traces are the bench's own), the RA arm is
// H3's default-path variant, the baseline is the `plain-loop` competitor runner.
// Arms are interleaved per (run, model, task), order alternating by run, so host
// contention drift hits both arms alike. Resumable: re-invoke with the same --out.
//
//   bun run src/spikes/v020-local-proof.ts --out <abs.json> --trace-root <abs dir> \
//     --tier qwen3:4b,cogito:8b --task h3-exact-value,... --k 5 [--budget-sec 585] [--allow-contention]
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { execSync } from "node:child_process"
import { parseTrace } from "@reactive-agents/trace"
import { runSession } from "../runner.js"
import { isSolved } from "../report-format.js"
import type { CompetitorVariant, HarnessVariant } from "../types.js"
import { H3_TIERS, H3_VARIANT, traceFactsOf } from "../h3/run-h3.js"
import { H3_SELECTABLE_TASKS } from "../h3/tasks-v2.js"
import { checkContention, formatContention } from "../preflight-provenance.js"
import { PLAIN_LOOP_OPTIONS, PLAIN_LOOP_TOOLS } from "../competitors/ollama-plain-loop.js"

export const PLAIN_LOOP_VARIANT: CompetitorVariant = {
  type: "competitor", id: "plain-loop", label: "Plain tool loop (Ollama /api/chat)", framework: "plain-loop",
}

export interface ProofCell {
  readonly cellId: string
  readonly tier: string
  readonly taskId: string
  readonly arm: string
  readonly run: number
  readonly solved: boolean
  readonly accuracy: number | null
  readonly status: string
  readonly error?: string
  readonly tokens: number
  readonly billedTokens: number | null
  readonly durationMs: number
  readonly iterations: number | null
  /** Union of every tool name the model could see in the run (surface events + schemas sent per call). */
  readonly toolSurface: ReadonlyArray<string>
  readonly causeLabel: string | null
  readonly terminatedBy: string | null
  readonly traceFile: string | null
  readonly outputHead: string
  readonly startedAt: string
  /** Contention check taken right before this cell (absent on cells from runs before 2026-12-01). */
  readonly preflightOk?: boolean
  readonly preflightFindings?: ReadonlyArray<string>
}

export interface ProofResults {
  readonly suite: "v020-local-proof"
  readonly gitSha: string
  readonly k: number
  readonly arms: ReadonlyArray<{ readonly id: string; readonly description: string }>
  readonly preflight: ReadonlyArray<{ readonly at: string; readonly ok: boolean; readonly text: string }>
  readonly cells: ReadonlyArray<ProofCell>
}

const gitSha = (): string => {
  try { return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim() } catch { return "unknown" }
}

const ARMS: ReadonlyArray<{ readonly id: string; readonly description: string }> = [
  { id: H3_VARIANT.id, description: "RA default path: ReactiveAgents builder, .withTools({builtins}) + .withReasoning() (task strategy) + .withRequiredTools(grounding set) + tracing; framework sampling defaults" },
  { id: PLAIN_LOOP_VARIANT.id, description: `plain Ollama /api/chat tool loop, same prompt + RA's own file tool schemas, options ${JSON.stringify(PLAIN_LOOP_OPTIONS)}, no think param, cap = task.maxIterations model calls, tools ${PLAIN_LOOP_TOOLS.join(",")}` },
]

function surfaceOf(traceFile: string | null): string[] {
  if (!traceFile || !existsSync(traceFile)) return []
  const names = new Set<string>()
  for (const e of parseTrace(readFileSync(traceFile, "utf8")).events) {
    const rec: Record<string, unknown> = { ...e }
    if (rec.kind === "tool-surface-resolved" && Array.isArray(rec.visible)) for (const n of rec.visible) names.add(String(n))
    // Tool schemas actually sent on each model call: the only surface record on
    // strategies that emit no tool-surface-resolved (plan-execute).
    if (rec.kind === "llm-exchange" && Array.isArray(rec.toolSchemaNames)) for (const n of rec.toolSchemaNames) names.add(String(n))
    // plan-execute sends no native schemas (planner names tools in structured output): count tools it called.
    if (rec.kind === "tool-call-start" && typeof rec.toolName === "string") names.add(rec.toolName)
  }
  return [...names].sort()
}

function persist(out: string, r: ProofResults): void {
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(`${out}.tmp`, JSON.stringify(r, null, 2), "utf8")
  renameSync(`${out}.tmp`, out)
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

if (import.meta.main) {
  const out = arg("out")
  const traceRoot = arg("trace-root")
  const tiers = arg("tier")?.split(",") ?? []
  const taskIds = arg("task")?.split(",") ?? []
  const k = Number(arg("k") ?? "5")
  const budgetSec = Number(arg("budget-sec") ?? "585")
  const cellTimeoutSec = Number(arg("cell-timeout-sec") ?? "180")
  if (!out || !traceRoot || !isAbsolute(out) || !isAbsolute(traceRoot) || tiers.length === 0 || taskIds.length === 0) {
    console.error("usage: --out <abs.json> --trace-root <abs dir> --tier a,b --task x,y [--k 5] [--budget-sec 585] [--cell-timeout-sec 180] [--allow-contention]")
    process.exit(2)
  }
  const tasks = taskIds.map((id) => H3_SELECTABLE_TASKS.find((t) => t.id === id))
  if (tasks.some((t) => !t) || tiers.some((t) => !H3_TIERS[t])) {
    console.error(`unknown task or tier: ${taskIds.join(",")} / ${tiers.join(",")}`)
    process.exit(2)
  }
  let results: ProofResults = existsSync(out)
    ? (JSON.parse(readFileSync(out, "utf8")) as ProofResults)
    : { suite: "v020-local-proof", gitSha: gitSha(), k, arms: ARMS, preflight: [], cells: [] }
  const done = new Set(results.cells.map((c) => c.cellId))
  const started = Date.now()
  let preflightDone = false
  let ran = 0
  let remaining = 0
  for (let run = 0; run < k; run++)
    for (const tier of tiers)
      for (const task of tasks) {
        const order: HarnessVariant[] = run % 2 === 0 ? [H3_VARIANT, PLAIN_LOOP_VARIANT] : [PLAIN_LOOP_VARIANT, H3_VARIANT]
        for (const variant of order) {
          const cellId = `${tier}|${task!.id}|${variant.id}|${run}`
          if (done.has(cellId)) continue
          if ((Date.now() - started) / 1000 + cellTimeoutSec + 15 > budgetSec) { remaining++; continue }
          if (!preflightDone) {
            preflightDone = true
            const c = await checkContention(tiers.map((t) => H3_TIERS[t]!.model))
            const allowed = process.argv.includes("--allow-contention")
            const text = c.ok ? "ok" : formatContention(c, allowed)
            results = { ...results, preflight: [...results.preflight, { at: new Date().toISOString(), ok: c.ok, text }] }
            if (!c.ok && !allowed) { console.error(text); process.exit(2) }
            if (!c.ok) console.error(text)
          }
          // Per-cell contention flag (recorded, never gating): the chunk preflight above gates.
          const cellCheck = await checkContention(tiers.map((t) => H3_TIERS[t]!.model))
          const traceDir = join(traceRoot, tier.replace(/[^\w.-]/g, "_"), variant.id, task!.id, `run${run}`)
          mkdirSync(traceDir, { recursive: true })
          process.env.REACTIVE_AGENTS_TRACE_DIR = traceDir
          const startedAt = new Date().toISOString()
          const rep = await runSession({
            id: "v020-local-proof", name: "v0.20 local-model proof", version: "1.0.0",
            taskIds: [task!.id], tasks: H3_SELECTABLE_TASKS, models: [H3_TIERS[tier]!], harnessVariants: [variant],
            runs: 1, traceDir, concurrency: 1, timeoutMs: cellTimeoutSec * 1000, logLevel: "silent",
          })
          const tr = rep.taskReports?.[0]
          const r0 = tr?.runs[0]
          const traceFile = r0?.traceId ? join(traceDir, `${r0.traceId}.jsonl`) : null
          const facts = variant.type === "internal" ? traceFactsOf(traceFile) : null
          const cell: ProofCell = {
            cellId, tier, taskId: task!.id, arm: variant.id, run,
            solved: r0 ? isSolved(r0) : false,
            accuracy: r0?.dimensions.find((d) => d.dimension === "accuracy")?.score ?? null,
            status: r0?.status ?? (tr?.inconclusive ? "inconclusive" : "no-run"),
            ...(tr?.inconclusive ? { error: JSON.stringify(tr.inconclusive).slice(0, 300) } : {}),
            tokens: r0?.tokensUsed ?? 0,
            billedTokens: r0?.billedTokens ?? null,
            durationMs: Math.round(r0?.durationMs ?? 0),
            // RA: distinct kernel iterations from the trace; plain loop: not recorded by RunScore.
            iterations: facts ? facts.iterations : null,
            toolSurface: variant.type === "internal" ? surfaceOf(traceFile) : [...PLAIN_LOOP_TOOLS],
            causeLabel: facts?.causeLabel ?? null,
            terminatedBy: facts?.terminatedBy ?? null,
            traceFile,
            outputHead: (r0?.output ?? "").slice(0, 300),
            startedAt,
            preflightOk: cellCheck.ok,
            preflightFindings: cellCheck.findings,
          }
          results = { ...results, cells: [...results.cells, cell] }
          persist(out, results)
          ran++
          console.error(`[proof] ${cellId} solved=${cell.solved} acc=${cell.accuracy ?? "-"} ${cell.status} it=${cell.iterations} ${cell.billedTokens ?? cell.tokens}tok ${(cell.durationMs / 1000).toFixed(0)}s surface=${cell.toolSurface.join("/")} preflight=${cell.preflightOk ? "ok" : "CONTENDED"} elapsed=${((Date.now() - started) / 1000).toFixed(0)}s`)
        }
      }
  console.error(`[proof] ran=${ran} remaining=${remaining}`)
  process.exit(0)
}
