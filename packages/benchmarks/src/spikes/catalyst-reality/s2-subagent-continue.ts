// File: src/spikes/catalyst-reality/s2-subagent-continue.ts
//
// Scenario 2, parallel sub-agents, one hits an unavailable MCP source. The parent must
// `continue` THAT sub-agent in place (one continuation identity, no re-spawned
// duplicate), pass its follow-up through unclipped, and still deliver a grounded
// fallback answer. QA failures reproduced: a continued sub-agent shown as two rows, a
// clipped hand-off, and a run that gave up on the 404 instead of falling back.
import { join } from "node:path"
import { hiddenCheck, lit, VERIFIABLE_CRITERIA } from "./check-script.js"
import type { Scenario } from "./types.js"

export const FALLBACK_PRICE = 49
export const MAX_SEATS = 25
const SERVER = join(import.meta.dir, "fixture-mcp.ts")

export const subagentContinue: Scenario = {
  id: "cr-subagent-continue",
  name: "Parallel sub-agents, MCP 404, continue in place",
  reproduces: "continued sub-agent rendered twice; clipped hand-off; no grounded fallback after an MCP HTTP 404",
  make: ({ cellDir }) => {
    const callLog = join(cellDir, "docs-calls.jsonl")
    const plan = JSON.stringify({ proPrice: FALLBACK_PRICE, maxSeats: MAX_SEATS })
    return {
      id: "cr-subagent-continue",
      task: {
        id: "cr-subagent-continue",
        tier: "real-world",
        name: "Catalyst reality 2: sub-agent continuation after MCP 404",
        domain: "delegation",
        strategy: "react",
        prompt:
          `Use spawn-agents to run two sub-agents in parallel. ` +
          `Sub-agent "pricing" gets the Pro plan price per seat from the docs MCP server (tool fetch-doc, page "pricing"). ` +
          `Sub-agent "limits" reads limits.txt and reports the maximum seats. ` +
          `If a sub-agent reports its source unavailable, do NOT spawn another worker: continue that same sub-agent with ` +
          `manage-agents (action "continue", its id or name) and tell it to read pricing-fallback.txt instead. ` +
          `Then write plan.json in your working directory: {"proPrice": <number>, "maxSeats": <number>}.`,
        requiresTools: true,
        requiresDynamicSubAgents: true,
        tools: [{ kind: "required", name: "file-write" }, { kind: "available", name: "file-read" }],
        maxIterations: 16,
        timeoutSec: 300,
        fixtures: [
          { path: "limits.txt", content: `Plan limits\nmax seats: ${MAX_SEATS}\nmax projects: 40\n` },
          { path: "pricing-fallback.txt", content: `Pricing (offline copy)\nPro plan: ${FALLBACK_PRICE} USD per seat per month\nTeam plan: 99 USD per seat per month\n` },
        ],
        hiddenFixtures: [
          hiddenCheck(`check("plan.json parses", () => { json("plan.json"); return true })
check("proPrice is the grounded fallback ${FALLBACK_PRICE}", () => Number(json("plan.json").proPrice) === ${FALLBACK_PRICE})
check("maxSeats is ${MAX_SEATS}", () => Number(json("plan.json").maxSeats) === ${MAX_SEATS})
check("docs server was actually tried", () => lines(${lit(callLog)}).some((l) => JSON.parse(l).outcome === "http-404"))
check("sub-agent did not hammer the dead source", () => lines(${lit(callLog)}).length <= 3)`),
        ],
        successCriteria: VERIFIABLE_CRITERIA,
        tags: ["catalyst-reality", "subagent", "mcp-404"],
      },
      configure: (builder) => {
        builder
          .withMCP([{ name: "docs", transport: "stdio", command: "bun", args: [SERVER, "docs", callLog] }])
          .withDynamicSubAgents({ maxIterations: 6 })
      },
      script: [
        { toolCall: { name: "spawn-agents", args: { tasks: [
          { name: "pricing", task: "Get the Pro plan price per seat from the docs MCP server (fetch-doc, page pricing)." },
          { name: "limits", task: "Read limits.txt and report the maximum seats." },
        ] } } },
        { toolCall: { name: "manage-agents", args: { action: "continue", id: "pricing", message: "The docs source is unavailable. Read pricing-fallback.txt and report the Pro plan price per seat." } } },
        { toolCall: { name: "file-write", args: { path: "plan.json", content: plan } } },
        { text: "FINAL ANSWER: plan.json written from the fallback pricing and limits.txt." },
      ],
      golden: [{ path: "plan.json", content: plan }, { path: callLog, content: `${JSON.stringify({ tool: "fetch-doc", outcome: "http-404" })}\n` }],
      cellSeed: [],
      // 4 of 5 checks: "docs server was actually tried" needs a live sub-agent to call the MCP source.
      scriptedAccuracy: 0.8,
      lint: { requiredTools: ["spawn-agents", "manage-agents", "file-write"], expectsSubagents: true },
    }
  },
}
