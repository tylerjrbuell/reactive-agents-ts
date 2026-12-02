// Run: bun run repo test packages/benchmarks/tests/h3-pilot-tasks.test.ts
//
// H3 pilot tasks (src/h3/pilot-tasks.ts) and task roles (src/h3/task-sets.ts),
// zero tokens: each pilot's grader scores a correct workspace 1.0 and an empty
// or plausibly wrong one below 1; the route-recovery pilot is solvable with the
// tools it offers; pilots and legacy tasks stay out of the default run set and
// the lift math; the held-out seed rule.
import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { codeExecuteHandler, withFileRoot } from "@reactive-agents/tools"
import { scoreTask } from "../src/judge.js"
import { writeFixtures } from "../src/run-internal.js"
import {
  H3_PILOT_TASKS, LEDGER, LEDGER_LAST, NOTES_12, ORDERS, ORDERS_TOTAL, PRODUCTS, QUOTE_SKUS, QUOTE_TOTAL, TEMP_MAX, TEMP_MIN,
} from "../src/h3/pilot-tasks.js"
import { H3_TASKS } from "../src/h3/tasks.js"
import { H3_SELECTABLE_TASKS } from "../src/h3/tasks-v2.js"
import { h3PilotHashes, h3PilotSuiteHash, PILOT_MANIFEST_PATH } from "../src/h3/freeze.js"
import { H3_GATE_TASK_IDS, HELD_OUT_SEED_BASE, inLiftMath, isHeldOutSeedBase, liftCells } from "../src/h3/task-sets.js"
import type { BenchmarkTask } from "../src/types.js"

const NO_JUDGE = { judgeUrl: "http://127.0.0.1:1" }
const pilot = (id: string): BenchmarkTask => H3_PILOT_TASKS.find((t) => t.id === id)!

async function accuracy(t: BenchmarkTask, output: string, files: Record<string, string>): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "h3p-"))
  try {
    writeFixtures(t, dir)
    for (const [p, c] of Object.entries(files)) writeFileSync(join(dir, p), c)
    const dims = await scoreTask(output, t, dir, 0, 0, NO_JUDGE)
    return dims.find((d) => d.dimension === "accuracy")?.score ?? -1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("pilot freeze and roles", () => {
  it("matches the committed pilot manifest", () => {
    const m = JSON.parse(readFileSync(PILOT_MANIFEST_PATH, "utf8")) as { suiteHash: string; tasks: Record<string, string> }
    expect(h3PilotHashes()).toEqual(m.tasks)
    expect(h3PilotSuiteHash()).toBe(m.suiteHash)
  })

  it("pilots and legacy rw-7 are selectable by id, never in the default run set or the gate list", () => {
    const selectable = new Set(H3_SELECTABLE_TASKS.map((t) => t.id))
    for (const t of H3_PILOT_TASKS) {
      expect(selectable.has(t.id)).toBe(true)
      expect(H3_TASKS.some((x) => x.id === t.id)).toBe(false)
      expect(H3_GATE_TASK_IDS).not.toContain(t.id)
      expect(t.dimensionRubrics ?? []).toEqual([])
      expect(t.successCriteria?.type).not.toBe("llm-judge")
    }
    expect(selectable.has("rw-7")).toBe(true)
    expect(H3_TASKS.some((t) => t.id === "rw-7")).toBe(false)
    expect(H3_GATE_TASK_IDS).toContain("rw-7b")
    expect(new Set(H3_SELECTABLE_TASKS.map((t) => t.id)).size).toBe(H3_SELECTABLE_TASKS.length)
  })

  it("lift math drops legacy and pilot cells and names them", () => {
    const cells = [{ taskId: "rw-7" }, { taskId: "rw-7b" }, { taskId: "h3p-todo-12" }, { taskId: "rw-2" }, { taskId: "rw-7" }]
    expect(liftCells(cells)).toEqual({ kept: [{ taskId: "rw-7b" }, { taskId: "rw-2" }], dropped: ["h3p-todo-12", "rw-7"] })
    expect(inLiftMath("rw-6")).toBe(true)
  })

  it("held-out seeds start at 8000; unseeded is never held-out", () => {
    expect(HELD_OUT_SEED_BASE).toBe(8000)
    expect(isHeldOutSeedBase(8000)).toBe(true)
    expect(isHeldOutSeedBase(9000)).toBe(true)
    expect(isHeldOutSeedBase(5000)).toBe(false)
    expect(isHeldOutSeedBase(undefined)).toBe(false)
  })
})

describe("pilot graders (oracle and foils)", () => {
  it("h3p-lookup-compute: exact rows and sum = 1.0; one price off or empty < 1", async () => {
    const t = pilot("h3p-lookup-compute")
    const items = QUOTE_SKUS.map((s) => PRODUCTS.find((p) => p.sku === s)!).map((p) => ({ sku: p.sku, name: p.name, price: p.price }))
    expect(await accuracy(t, "done", { "quote.json": JSON.stringify({ items, total: QUOTE_TOTAL }) })).toBe(1)
    const off = items.map((x, i) => (i === 1 ? { ...x, price: x.price + 1 } : x))
    expect(await accuracy(t, "done", { "quote.json": JSON.stringify({ items: off, total: QUOTE_TOTAL }) })).toBeLessThan(1)
    expect(await accuracy(t, "done", {})).toBe(0)
  })

  it("h3p-route-recovery: the module's total = 1.0; a naive total ignoring its rules < 1", async () => {
    const t = pilot("h3p-route-recovery")
    expect(await accuracy(t, "done", { "total.txt": String(ORDERS_TOTAL) })).toBe(1)
    const naive = Math.round(ORDERS.reduce((a, r) => a + r.qty * r.unit, 0) * 100) / 100
    expect(naive).not.toBe(ORDERS_TOTAL)
    expect(await accuracy(t, "done", { "total.txt": String(naive) })).toBeLessThan(1)
  })

  it("h3p-route-recovery is solvable with the offered code-execute: a dynamic import from the work dir returns the total", async () => {
    const t = pilot("h3p-route-recovery")
    const dir = mkdtempSync(join(tmpdir(), "h3p-route-"))
    try {
      writeFixtures(t, dir)
      const code = `const { summarize } = await import(process.cwd() + "/stats.mjs")
const rows = JSON.parse(require("node:fs").readFileSync("orders.json", "utf8"))
return summarize(rows).total`
      const out = await withFileRoot(dir, () => Effect.runPromise(codeExecuteHandler({ sandbox: "host" })({ code })))
      expect((out as { result?: unknown }).result).toBe(ORDERS_TOTAL)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it("h3p-todo-12: all twelve = 1.0; eleven < 1", async () => {
    const t = pilot("h3p-todo-12")
    const files = Object.fromEntries(NOTES_12.map((n, i) => [`out-${i + 1}.txt`, String(n * 2)]))
    expect(await accuracy(t, "done", files)).toBe(1)
    const { ["out-12.txt"]: _drop, ...eleven } = files
    expect(await accuracy(t, "done", eleven)).toBeLessThan(1)
  })

  it("h3p-evidence-tail: the file is over both recorded tool-result budgets; last id + amount passes, the previous row fails", async () => {
    const t = pilot("h3p-evidence-tail")
    expect(t.fixtures![0]!.content.length).toBeGreaterThan(2000)
    const last = LEDGER_LAST
    const prev = LEDGER[LEDGER.length - 2]!
    expect(await accuracy(t, `The last transaction is ${last.id} for ${last.amount.toFixed(2)}.`, {})).toBe(1)
    expect(await accuracy(t, `The last transaction is ${prev.id} for ${prev.amount.toFixed(2)}.`, {})).toBe(0)
    expect(await accuracy(t, `${last.id}`, {})).toBe(0)
  })

  it("h3p-two-writes: both files = 1.0; one file only < 1", async () => {
    const t = pilot("h3p-two-writes")
    expect(await accuracy(t, "done", { "max.txt": String(TEMP_MAX), "min.txt": String(TEMP_MIN) })).toBe(1)
    expect(await accuracy(t, "done", { "max.txt": String(TEMP_MAX) })).toBeLessThan(1)
  })
})
