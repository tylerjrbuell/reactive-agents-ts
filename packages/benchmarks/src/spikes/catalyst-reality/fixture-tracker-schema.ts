// File: src/spikes/catalyst-reality/fixture-tracker-schema.ts
//
// The complex-schema MCP tool of scenario 5 (Notion / Umami class): nested required
// fields, enums and formats, plus filler tools so the full catalog is large enough that
// a compact tool index is what the model first sees. Pure and import-safe (no server
// start), so unit tests validate it directly.
import type { Tool } from "@modelcontextprotocol/server"

export const SEVERITIES = ["low", "medium", "high", "critical"] as const
export const PROJECT_KEYS = ["OPS", "WEB", "DATA"] as const

export const CREATE_ISSUE_TOOL: Tool = {
  name: "tracker-create-issue",
  description:
    "Create an issue in the tracker. `project.key` selects the project, `issue` holds the ticket itself. " +
    "Dates are YYYY-MM-DD, the reporter is identified by email, links are absolute URLs.",
  inputSchema: {
    type: "object",
    properties: {
      project: {
        type: "object",
        properties: {
          key: { type: "string", enum: [...PROJECT_KEYS], description: "Project key" },
          component: { type: "string", description: "Optional component name" },
        },
        required: ["key"],
      },
      issue: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 5 },
          severity: { type: "string", enum: [...SEVERITIES] },
          due: { type: "string", format: "date", description: "YYYY-MM-DD" },
          reporter: {
            type: "object",
            properties: { email: { type: "string", format: "email" }, name: { type: "string" } },
            required: ["email"],
          },
          links: {
            type: "array",
            items: {
              type: "object",
              properties: { url: { type: "string", format: "uri" }, label: { type: "string" } },
              required: ["url"],
            },
          },
        },
        required: ["title", "severity", "due", "reporter"],
      },
      labels: { type: "array", items: { type: "string" } },
    },
    required: ["project", "issue"],
  },
}

const FILLER: ReadonlyArray<Tool> = ["list-projects", "get-issue", "update-issue", "add-comment", "list-sprints", "get-board", "search-issues", "list-users"].map(
  (n) => ({
    name: `tracker-${n}`,
    description: `Tracker operation ${n}. ${"Returns structured records for the workspace. ".repeat(6)}`,
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" }, cursor: { type: "string" } } },
  }),
)

export const TRACKER_TOOLS: ReadonlyArray<Tool> = [CREATE_ISSUE_TOOL, ...FILLER]

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const DATE = /^\d{4}-\d{2}-\d{2}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const isUri = (s: string): boolean => { try { return /^https?:$/.test(new URL(s).protocol) } catch { return false } }

/** One message per wrong field, each naming the field path, so a model can repair field by field. */
export function validateIssue(args: Record<string, unknown>): string[] {
  const out: string[] = []
  const project = args["project"]
  if (!isRec(project)) out.push("project: required object")
  else if (!(PROJECT_KEYS as readonly unknown[]).includes(project["key"])) out.push(`project.key: required, one of ${PROJECT_KEYS.join("|")}`)
  const issue = args["issue"]
  if (!isRec(issue)) { out.push("issue: required object"); return out }
  if (typeof issue["title"] !== "string" || issue["title"].length < 5) out.push("issue.title: required string, at least 5 characters")
  if (!(SEVERITIES as readonly unknown[]).includes(issue["severity"])) out.push(`issue.severity: required, one of ${SEVERITIES.join("|")}`)
  if (typeof issue["due"] !== "string" || !DATE.test(issue["due"])) out.push("issue.due: required, format YYYY-MM-DD")
  const reporter = issue["reporter"]
  if (!isRec(reporter)) out.push("issue.reporter: required object with email")
  else if (typeof reporter["email"] !== "string" || !EMAIL.test(reporter["email"])) out.push("issue.reporter.email: required, format email")
  const links = issue["links"]
  if (links !== undefined) {
    if (!Array.isArray(links)) out.push("issue.links: must be an array")
    else links.forEach((l, i) => { if (!isRec(l) || typeof l["url"] !== "string" || !isUri(l["url"])) out.push(`issue.links[${i}].url: required, absolute http(s) URL`) })
  }
  return out
}
