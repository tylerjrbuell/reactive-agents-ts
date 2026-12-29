// File: src/spikes/catalyst-reality/s3-spill-recall.ts
//
// Scenario 3, spill + recall. A ~135KB JSON array arrives as one tool result and spills
// under one run-scoped handle; the model must search or page bounded chunks through
// `recall`. QA failures reproduced: `recall` -> found:false on a handle the harness
// itself surfaced, a JS-hint error on a read, "0 chars fit in remaining context".
import { hiddenCheck, lit, VERIFIABLE_CRITERIA } from "./check-script.js"
import { seeded, type Scenario } from "./types.js"

const REGIONS = ["emea", "apac", "amer", "latam"] as const
const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "iris", "juniper", "krypton", "lumen"]

export interface CatalogRow {
  readonly id: number
  readonly sku: string
  readonly name: string
  readonly region: (typeof REGIONS)[number]
  readonly qty: number
  readonly notes: string
}

/** 900 rows, ~150 bytes each once pretty-printed: ~135KB. Same bytes on every machine. */
export const CATALOG: ReadonlyArray<CatalogRow> = (() => {
  const r = seeded(4417)
  const pick = <T,>(xs: ReadonlyArray<T>): T => xs[Math.floor(r() * xs.length)]!
  return Array.from({ length: 900 }, (_, i) => ({
    id: i + 1,
    sku: `SKU-${String(i + 1).padStart(4, "0")}`,
    name: `${pick(WORDS)}-${pick(WORDS)}-${i + 1}`,
    region: pick(REGIONS),
    qty: Math.floor(r() * 500),
    notes: `${pick(WORDS)} ${pick(WORDS)} ${pick(WORDS)} batch ${Math.floor(r() * 90) + 10}`,
  }))
})()

export const CATALOG_JSON = JSON.stringify(CATALOG, null, 1)
export const TARGET_SKU = "SKU-0731"
const TARGET = CATALOG.find((c) => c.sku === TARGET_SKU)!
export const EMEA_TOTAL = CATALOG.filter((c) => c.region === "emea").reduce((a, c) => a + c.qty, 0)

export const spillRecall: Scenario = {
  id: "cr-spill-recall",
  name: "Spill one 135KB array, recall bounded chunks",
  reproduces: "recall found:false on a surfaced handle; JS-hint error; '0 chars fit in remaining context'",
  make: () => ({
    id: "cr-spill-recall",
    task: {
      id: "cr-spill-recall",
      tier: "real-world",
      name: "Catalyst reality 3: spilled catalog, bounded recall",
      domain: "analysis",
      strategy: "react",
      prompt:
        `catalog.json in your working directory is a JSON array of 900 inventory rows (id, sku, name, region, qty, notes). ` +
        `It is too large to read in one piece, so read it in bounded chunks or search it. ` +
        `Write answer.json in your working directory: {"name": <the name of ${TARGET_SKU}>, "emeaTotal": <the sum of qty over rows whose region is "emea">}. ` +
        `Copy the name exactly; compute the sum from the rows, do not estimate.`,
      requiresTools: true,
      tools: [{ kind: "required", name: "file-read" }, { kind: "required", name: "file-write" }],
      maxIterations: 16,
      fixtures: [{ path: "catalog.json", content: CATALOG_JSON }],
      hiddenFixtures: [
        hiddenCheck(`check("answer.json parses", () => { json("answer.json"); return true })
check("name is exact", () => json("answer.json").name === ${lit(TARGET.name)})
check("emeaTotal is ${EMEA_TOTAL}", () => Number(json("answer.json").emeaTotal) === ${EMEA_TOTAL})`),
      ],
      successCriteria: VERIFIABLE_CRITERIA,
      tags: ["catalyst-reality", "spill", "recall"],
    },
    // Static script: the spill handle is not knowable here, so the scripted run proves the
    // fixture, the grader and the write path. The live runs prove recall.
    script: [
      { toolCall: { name: "file-read", args: { path: "catalog.json" } } },
      { toolCall: { name: "file-write", args: { path: "answer.json", content: JSON.stringify({ name: TARGET.name, emeaTotal: EMEA_TOTAL }) } } },
      { text: `FINAL ANSWER: wrote answer.json for ${TARGET_SKU}.` },
    ],
    golden: [{ path: "answer.json", content: JSON.stringify({ name: TARGET.name, emeaTotal: EMEA_TOTAL }) }],
    cellSeed: [],
    lint: { requiredTools: ["file-read", "file-write"], expectsSpill: true },
  }),
}
