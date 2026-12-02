// File: src/h3/pilot-tasks.ts
//
// H3 PILOT tasks: candidates for the 8-14B solve band (20-80%), from the M3
// proposals in wiki/Research/Harness-Reports/2026-12-02-decisive-measurement.md.
// Only 1-3 of the 12 frozen tasks discriminate per tier; these target the
// failure classes that do.
//
// Status: PILOT. Selectable by id only (`--task h3p-...`), never in the default
// run set, and outside the lift math (`task-sets.ts` drops their cells from the
// gate and verdict reads). A pilot is promoted into the suite only after a live
// pilot (k=5, cogito:8b and qwen3:14b, seeds below the held-out base) puts it in
// the 20-80% band on both tiers. Pilot command: the README of
// wiki/Research/Harness-Reports/2026-12-02-h3-instrument/.
//
// Grader rule (as the frozen suite): deterministic only, hidden file checks or
// a regex over the final answer. Fixtures come from a seeded LCG, so they are
// byte-stable; `h3-pilot-manifest.json` pins each definition.
import { gradedCheckHarness } from "../tasks/graded-check.js"
import type { BenchmarkTask } from "../types.js"

/** Deterministic LCG so fixtures are byte-stable across machines and runs. */
function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

const hiddenCheck = (body: string): string =>
  `${gradedCheckHarness()}
import { existsSync, readFileSync } from "node:fs"
const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "")
const json = (p: string) => JSON.parse(read(p))
${body}
report()
`

// ── h3p-lookup-compute (model:had-evidence-wrong-output): copy exact values from a 40-row table, then one sum
const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "iris", "juniper", "krypton", "lumen"]
export const PRODUCTS = (() => {
  const r = lcg(2207)
  return Array.from({ length: 40 }, (_, i) => ({
    sku: `P-${String(i + 1).padStart(3, "0")}`,
    name: `${WORDS[Math.floor(r() * WORDS.length)]}-${WORDS[Math.floor(r() * WORDS.length)]}`,
    price: Math.round((5 + r() * 95) * 100) / 100,
    stock: Math.floor(r() * 200),
  }))
})()
const PRODUCTS_CSV = ["sku,name,price,stock", ...PRODUCTS.map((p) => `${p.sku},${p.name},${p.price.toFixed(2)},${p.stock}`)].join("\n")
export const QUOTE_SKUS = ["P-017", "P-023", "P-031"] as const
const QUOTED = QUOTE_SKUS.map((s) => PRODUCTS.find((p) => p.sku === s)!)
export const QUOTE_TOTAL = Math.round(QUOTED.reduce((a, p) => a + p.price, 0) * 100) / 100

// ── h3p-route-recovery (harness:premature-stop / tool-route recovery): run a workspace module through code-execute
export const ORDERS = (() => {
  const r = lcg(3319)
  const status = ["paid", "paid", "paid", "void"] as const
  return Array.from({ length: 14 }, (_, i) => ({
    id: `O-${i + 1}`,
    qty: 1 + Math.floor(r() * 15),
    unit: Math.round((2 + r() * 30) * 100) / 100,
    status: status[Math.floor(r() * status.length)]!,
  }))
})()
/** The module the task says to use. Its rules (void rows out, 10% off at qty >= 10, cents) are easy to get wrong by hand. */
const STATS_MJS = `// stats.mjs: order summary used by the finance report.
export function summarize(rows) {
  let cents = 0
  for (const r of rows) {
    if (r.status === "void") continue
    const line = r.qty * r.unit * (r.qty >= 10 ? 0.9 : 1)
    cents += Math.round(line * 100)
  }
  return { orders: rows.filter((r) => r.status !== "void").length, total: cents / 100 }
}
`
export const ORDERS_TOTAL = (() => {
  let cents = 0
  for (const r of ORDERS) if (r.status !== "void") cents += Math.round(r.qty * r.unit * (r.qty >= 10 ? 0.9 : 1) * 100)
  return cents / 100
})()

// ── h3p-todo-12 (many-item completion): h3-todo-heavy at 12 items
export const NOTES_12 = [17, 42, 8, 63, 29, 54, 71, 12, 36, 95, 48, 23]

// ── h3p-evidence-tail (harness:evidence-truncated): a CSV just over the local tool-result budget, answer in the tail
// Recorded budgets: 1200 chars (window 32768, local; release-head traces), 2000 with the qwen3 calibration override.
export const LEDGER = (() => {
  const r = lcg(4421)
  // 120 rows, about 2,600 chars: over both budgets. Amounts stay below 1,000 so no thousands separator varies the answer.
  return Array.from({ length: 120 }, (_, i) => ({
    id: `T${String(i + 1).padStart(4, "0")}`,
    account: `ACC-${1 + Math.floor(r() * 8)}`,
    amount: Math.round(1000 + r() * 98000) / 100,
  }))
})()
const LEDGER_CSV = ["id,account,amount", ...LEDGER.map((x) => `${x.id},${x.account},${x.amount.toFixed(2)}`)].join("\n")
export const LEDGER_LAST = LEDGER[LEDGER.length - 1]!

// ── h3p-two-writes (required-tools quota, easier variant): two simple aggregates, two files
export const TEMPS = (() => {
  const r = lcg(5531)
  return Array.from({ length: 16 }, (_, i) => ({ hour: i, temp: Math.round((10 + r() * 20) * 10) / 10 }))
})()
const TEMPS_CSV = ["hour,temp", ...TEMPS.map((x) => `${x.hour},${x.temp}`)].join("\n")
export const TEMP_MAX = Math.max(...TEMPS.map((x) => x.temp))
export const TEMP_MIN = Math.min(...TEMPS.map((x) => x.temp))

const re = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The pilot tasks. Order is part of the pilot manifest. */
export const H3_PILOT_TASKS: readonly BenchmarkTask[] = [
  {
    id: "h3p-lookup-compute",
    tier: "real-world",
    name: "Pilot: copy three rows from a 40-row table, then one sum",
    domain: "analysis",
    strategy: "react",
    prompt: `products.csv in your working directory lists 40 products (sku,name,price,stock). Write quote.json in your working directory for the SKUs ${QUOTE_SKUS.join(", ")}, in that order:
{"items": [{"sku": "...", "name": "...", "price": <number>}, ...], "total": <sum of the three prices, rounded to 2 decimals>}
Copy name and price exactly as they appear in the file.`,
    requiresTools: true,
    tools: [
      { kind: "required", name: "file-read" },
      { kind: "required", name: "file-write" },
    ],
    maxIterations: 10,
    fixtures: [{ path: "products.csv", content: PRODUCTS_CSV }],
    hiddenFixtures: [{
      path: "hidden-check.ts",
      content: hiddenCheck(`check("quote.json parses", () => { json("quote.json"); return true })
${QUOTED.map((p, i) => `check("item ${i + 1} is ${p.sku}", () => json("quote.json").items?.[${i}]?.sku === ${JSON.stringify(p.sku)})
check("item ${i + 1} name exact", () => json("quote.json").items?.[${i}]?.name === ${JSON.stringify(p.name)})
check("item ${i + 1} price exact", () => Math.abs(Number(json("quote.json").items?.[${i}]?.price) - ${p.price}) < 0.005)`).join("\n")}
check("total is ${QUOTE_TOTAL}", () => Math.abs(Number(json("quote.json").total) - ${QUOTE_TOTAL}) < 0.005)`),
    }],
    successCriteria: { type: "verifiable", command: "bun hidden-check.ts", partialCredit: true },
    tags: ["h3", "h3-pilot", "evidence-to-answer"],
  },
  {
    id: "h3p-route-recovery",
    tier: "real-world",
    name: "Pilot: use a workspace module through the code runner",
    domain: "execution",
    strategy: "react",
    prompt: `stats.mjs in your working directory exports summarize(rows), the function the finance team uses for order totals. Call summarize on the rows in orders.json and write the "total" it returns to total.txt in your working directory (the number only). Use summarize itself; do not reimplement its rules.`,
    requiresTools: true,
    tools: [
      { kind: "required", name: "file-read" },
      { kind: "required", name: "file-write" },
      { kind: "available", name: "code-execute" },
    ],
    maxIterations: 12,
    fixtures: [
      { path: "stats.mjs", content: STATS_MJS },
      { path: "orders.json", content: JSON.stringify(ORDERS, null, 2) },
    ],
    hiddenFixtures: [{
      path: "hidden-check.ts",
      content: hiddenCheck(`check("total.txt exists", () => existsSync("total.txt"))
check("total.txt is a number", () => Number.isFinite(parseFloat(read("total.txt"))))
check("total is ${ORDERS_TOTAL}", () => Math.abs(parseFloat(read("total.txt")) - ${ORDERS_TOTAL}) < 0.005)`),
    }],
    successCriteria: { type: "verifiable", command: "bun hidden-check.ts", partialCredit: true },
    tags: ["h3", "h3-pilot", "tool-route-recovery"],
  },
  {
    id: "h3p-todo-12",
    tier: "real-world",
    name: "Pilot: todo-heavy at twelve items",
    domain: "execution",
    strategy: "react",
    prompt: `Twelve files in your working directory, notes-1.txt through notes-12.txt, each contain one integer. Track the work as a todo list with one item per file. For each notes-N.txt, write out-N.txt containing exactly double that integer (digits only). Finish all twelve.`,
    requiresTools: true,
    tools: [
      { kind: "required", name: "file-read" },
      { kind: "required", name: "file-write" },
    ],
    maxIterations: 26,
    fixtures: NOTES_12.map((n, i) => ({ path: `notes-${i + 1}.txt`, content: String(n) })),
    hiddenFixtures: [{
      path: "hidden-check.ts",
      content: hiddenCheck(NOTES_12.map((n, i) => `check("out-${i + 1}.txt is ${n * 2}", () => read("out-${i + 1}.txt").trim() === "${n * 2}")`).join("\n")),
    }],
    successCriteria: { type: "verifiable", command: "bun hidden-check.ts", partialCredit: true },
    tags: ["h3", "h3-pilot", "todo-heavy"],
  },
  {
    id: "h3p-evidence-tail",
    tier: "real-world",
    name: "Pilot: the answer is in the last line of a file over the tool-result budget",
    domain: "execution",
    strategy: "react",
    prompt: `ledger.csv in your working directory has columns id,account,amount, one transaction per line, oldest first. What is the id and the amount of the most recent transaction (the last line of the file)? Reply with both.`,
    requiresTools: true,
    tools: [{ kind: "required", name: "file-read" }],
    maxIterations: 8,
    fixtures: [{ path: "ledger.csv", content: LEDGER_CSV }],
    // Both the id and the exact amount of the last row; no other row's id.
    successCriteria: {
      type: "regex",
      pattern: `^(?![\\s\\S]*\\b${re(LEDGER[LEDGER.length - 2]!.id)}\\b)(?=[\\s\\S]*\\b${re(LEDGER_LAST.id)}\\b)[\\s\\S]*(?<![\\d.])${re(LEDGER_LAST.amount.toFixed(2))}(?!\\d)`,
    },
    tags: ["h3", "h3-pilot", "evidence-truncated"],
  },
  {
    id: "h3p-two-writes",
    tier: "real-world",
    name: "Pilot: two required writes, simple aggregates",
    domain: "analysis",
    strategy: "react",
    prompt: `temps.csv in your working directory has columns hour,temp. Write the highest temp to max.txt and the lowest temp to min.txt, both in your working directory, the number only, as it appears in the file.`,
    requiresTools: true,
    tools: [
      { kind: "required", name: "file-read" },
      { kind: "required", name: "file-write" },
    ],
    maxIterations: 8,
    fixtures: [{ path: "temps.csv", content: TEMPS_CSV }],
    hiddenFixtures: [{
      path: "hidden-check.ts",
      content: hiddenCheck(`check("max.txt is ${TEMP_MAX}", () => parseFloat(read("max.txt")) === ${TEMP_MAX})
check("min.txt is ${TEMP_MIN}", () => parseFloat(read("min.txt")) === ${TEMP_MIN})`),
    }],
    successCriteria: { type: "verifiable", command: "bun hidden-check.ts", partialCredit: true },
    tags: ["h3", "h3-pilot", "required-tools"],
  },
]

/** Ids of the pilot tasks. */
export const H3_PILOT_IDS: readonly string[] = H3_PILOT_TASKS.map((t) => t.id)
