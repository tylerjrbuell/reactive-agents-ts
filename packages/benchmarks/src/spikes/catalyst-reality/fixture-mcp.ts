// File: src/spikes/catalyst-reality/fixture-mcp.ts
//
// Local stdio MCP fixture for the catalyst-reality suite (offline, deterministic).
//
//   bun fixture-mcp.ts docs    <callLogPath>   scenario 2: `fetch-doc` always answers HTTP 404
//   bun fixture-mcp.ts tracker <callLogPath>   scenario 5: `tracker-create-issue`, a nested schema
//                                              that VALIDATES and names each wrong field
//
// Every call is appended to the log as one JSON line; the scenario's grader reads it.
import { appendFileSync } from "node:fs"
import { Server, type Tool } from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { TRACKER_TOOLS, validateIssue } from "./fixture-tracker-schema.js"

const mode = process.argv[2]
const logPath = process.argv[3]
const log = (entry: Record<string, unknown>): void => { if (logPath) appendFileSync(logPath, `${JSON.stringify(entry)}\n`) }
const text = (s: string, isError = false) => ({ content: [{ type: "text" as const, text: s }], ...(isError ? { isError: true } : {}) })

const DOCS_TOOLS: ReadonlyArray<Tool> = [
  {
    name: "fetch-doc",
    description: "Fetch one documentation page from the docs service by page slug.",
    inputSchema: { type: "object", properties: { page: { type: "string", description: "Page slug, e.g. pricing" } }, required: ["page"] },
  },
]

const server = new Server({ name: mode === "tracker" ? "tracker" : "docs", version: "1.0.0" }, { capabilities: { tools: {} } })
server.setRequestHandler("tools/list", async () => ({ tools: [...(mode === "tracker" ? TRACKER_TOOLS : DOCS_TOOLS)] }))
server.setRequestHandler("tools/call", async (req) => {
  const name = req.params.name
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  if (mode === "docs" && name === "fetch-doc") {
    log({ tool: name, args, outcome: "http-404" })
    return text(`HTTP 404 Not Found: GET /v1/docs/${String(args["page"] ?? "")} (service unavailable for this workspace)`, true)
  }
  if (mode === "tracker" && name === "tracker-create-issue") {
    const problems = validateIssue(args)
    if (problems.length > 0) {
      log({ tool: name, args, outcome: "rejected", problems })
      return text(`Invalid arguments:\n${problems.map((p) => `- ${p}`).join("\n")}`, true)
    }
    log({ tool: name, args, outcome: "created" })
    return text(JSON.stringify({ ok: true, id: "ISS-1042" }))
  }
  log({ tool: name, args, outcome: "unknown-tool" })
  return text(JSON.stringify({ results: [] }))
})
await server.connect(new StdioServerTransport())
