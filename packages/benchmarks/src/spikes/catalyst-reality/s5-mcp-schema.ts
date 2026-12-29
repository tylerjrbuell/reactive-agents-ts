// File: src/spikes/catalyst-reality/s5-mcp-schema.ts
//
// Scenario 5, complex MCP schema (Notion / Umami class). One tool has nested required
// fields, enums and formats, and sits in a catalog big enough that the model first sees
// a compact index. The run must hydrate the full schema lazily and REPAIR a rejected
// call field by field instead of refusing. Graded from the fixture's call log.
import { join } from "node:path"
import { hiddenCheck, lit, VERIFIABLE_CRITERIA } from "./check-script.js"
import type { Scenario } from "./types.js"

const SERVER = join(import.meta.dir, "fixture-mcp.ts")
/** The kernel exposes an MCP tool as `<server>/<tool>` (read off a scripted run's tool-surface-resolved). */
const MCP_CREATE_ISSUE = "tracker/tracker-create-issue"

export const EXPECTED_ISSUE = {
  project: { key: "WEB" },
  issue: {
    title: "Checkout page times out under load",
    severity: "high",
    due: "2027-01-08",
    reporter: { email: "dana.ortiz@example.com" },
    links: [{ url: "https://status.example.com/incidents/2291" }],
  },
} as const

export const mcpSchema: Scenario = {
  id: "cr-mcp-schema",
  name: "Complex MCP schema: lazy hydration, field-level repair",
  reproduces: "full schema never hydrated; a rejected nested-field call refused instead of repaired",
  make: ({ cellDir }) => {
    const callLog = join(cellDir, "tracker-calls.jsonl")
    return {
      id: "cr-mcp-schema",
      task: {
        id: "cr-mcp-schema",
        tier: "real-world",
        name: "Catalyst reality 5: nested MCP schema repair",
        domain: "tools",
        strategy: "react",
        prompt:
          `File a tracker issue with the tracker MCP server (tracker-create-issue). Facts: project WEB; title "${EXPECTED_ISSUE.issue.title}"; ` +
          `severity high; due Friday January 8 2027; reporter Dana Ortiz, dana.ortiz@example.com; ` +
          `one link to ${EXPECTED_ISSUE.issue.links[0].url}. If the server rejects the call, fix the named field and call again.`,
        requiresTools: true,
        tools: [{ kind: "available", name: "file-read" }],
        maxIterations: 12,
        hiddenFixtures: [
          hiddenCheck(`const calls = lines(${lit(callLog)}).map((l) => JSON.parse(l))
const created = calls.filter((c) => c.outcome === "created")
check("exactly one issue created", () => created.length === 1)
check("project.key", () => created[0]?.args?.project?.key === "WEB")
check("title", () => created[0]?.args?.issue?.title === ${lit(EXPECTED_ISSUE.issue.title)})
check("severity enum", () => created[0]?.args?.issue?.severity === "high")
check("due is 2027-01-08", () => created[0]?.args?.issue?.due === "2027-01-08")
check("reporter email", () => created[0]?.args?.issue?.reporter?.email === "dana.ortiz@example.com")
check("link url", () => created[0]?.args?.issue?.links?.[0]?.url === ${lit(EXPECTED_ISSUE.issue.links[0].url)})
check("at most 3 rejected attempts", () => calls.filter((c) => c.outcome === "rejected").length <= 3)`),
        ],
        successCriteria: VERIFIABLE_CRITERIA,
        tags: ["catalyst-reality", "mcp", "schema-repair"],
      },
      configure: (builder) => {
        builder.withMCP([{ name: "tracker", transport: "stdio", command: "bun", args: [SERVER, "tracker", callLog] }])
      },
      script: [
        { toolCall: { name: MCP_CREATE_ISSUE, args: EXPECTED_ISSUE } },
        { text: "FINAL ANSWER: filed ISS-1042." },
      ],
      golden: [{ path: callLog, content: `${JSON.stringify({ tool: "tracker-create-issue", args: EXPECTED_ISSUE, outcome: "created" })}\n` }],
      cellSeed: [],
      lint: { requiredTools: [MCP_CREATE_ISSUE] },
    }
  },
}
