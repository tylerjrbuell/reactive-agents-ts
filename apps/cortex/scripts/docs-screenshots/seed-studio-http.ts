/**
 * Seeds the `studio` dataset through the running demo Cortex's HTTP API, after `seed-studio.ts` made the desk runs:
 * MCP servers, global variables (one a secret), custom toolsets, spend budgets, a saved agent, an eval set whose cases
 * are pinned from the seeded runs and run twice, and one rerun (the lineage shots). Scripted `test` provider only.
 */
import { resolve } from "node:path";
import { demoApi, seedMcpServers } from "./seed-mcp.js";

if (!process.env.DEMO_DIR) throw new Error("DEMO_DIR is required");
const demoDir = resolve(process.env.DEMO_DIR);
const base = `http://127.0.0.1:${process.env.DEMO_PORT ?? "4399"}`;
const out: Record<string, string> = {};
const api = demoApi(base);
const must = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
  const r = await api(method, path, body);
  if (r.status >= 400) throw new Error(`${method} ${path} answered ${r.status}: ${JSON.stringify(r.json)}`);
  return r.json;
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const serverIds = await seedMcpServers(api, demoDir, out);

// Global variables (Lab > Variables). The secret's value is a placeholder string: it is sealed in the demo key store
// and the browser only ever gets "set".
const variables = [
  { name: "product", type: "string", value: "Acme API", description: "The product name used in prompts and release notes." },
  { name: "audience", type: "enum", value: "developers", enumValues: ["developers", "operators", "support"], description: "Who the answer is written for." },
  { name: "max_bullets", type: "number", value: 5, description: "Longest list a summary may have." },
  { name: "house_style", type: "multiline", value: "Plain words. Short sentences.\nOne change per line.", description: "Tone rules for anything published." },
  { name: "TRACKER_TOKEN", type: "string", value: "demo-placeholder-not-a-real-token", secret: true, description: "Issue tracker token, used in the issues server's headers." },
];
for (const v of variables) {
  const r = await api("POST", "/api/variables", v);
  out[`variable:${v.name}`] = String(r.status);
}

// A saved agent that uses two of the globals, so the Variables tab shows a usage count.
const agent = await must("POST", "/api/agents", {
  name: "Release notes agent",
  type: "ad-hoc",
  config: {
    provider: "test",
    model: "demo-model",
    systemPrompt: "You write release notes for {{product}}. The readers are {{audience}}.\n{{house_style}}",
    prompt: "Draft release notes for the newest version of {{product}}, at most {{max_bullets}} bullets.",
  },
});
const agentId = String(agent["agentId"]);

// Custom toolsets (Lab > Tools > Toolsets): plain tools, a built-in toolset, a whole MCP server, and two tools cut
// from a server. The UI saves a server cut down to some tools as the server's id plus the chosen `server/tool` names.
const toolsets = [
  { name: "release-writer", tools: ["file-read", "file-write", "git", "docs/search_docs", "docs/get_page"], mcpServerIds: [serverIds.get("docs") ?? ""] },
  { name: "issue-triage", tools: ["issues/list_issues"], mcpServerIds: [serverIds.get("issues") ?? ""] },
  { name: "docs-research", tools: ["research"], mcpServerIds: [serverIds.get("docs") ?? ""] },
];
for (const t of toolsets) {
  const r = await api("POST", "/api/toolsets", t);
  out[`toolset:${t.name}`] = `${r.status} ${JSON.stringify(r.json)}`;
}

// Spend budgets. The spend they measure is the synthetic archive rows seed-studio.ts wrote ($4.18 today).
const budgets = [
  { scope: "global", period: "day", limitUsd: 5, warnPct: 80 },
  { scope: "model", scopeId: "anthropic/claude-sonnet-4-6", period: "month", limitUsd: 40, warnPct: 75 },
  { scope: "agent", scopeId: agentId, period: "month", limitUsd: 10, warnPct: 80 },
  { scope: "global", period: "run", limitUsd: 0.5, warnPct: 80 },
];
for (const b of budgets) {
  const r = await api("POST", "/api/budgets", b);
  out[`budget:${b.scope}:${b.period}`] = String(r.status);
}

// The seeded desk runs, newest first: release notes, changes, licence.
const runs = (await (await fetch(`${base}/api/runs`)).json()) as Array<{ runId: string; status: string }>;
const runOf = async (needle: string): Promise<string> => {
  for (const r of runs) {
    const draft = await api("GET", `/api/evals/draft?runId=${r.runId}`);
    if (String(draft.json["task"] ?? "").includes(needle)) return r.runId;
  }
  throw new Error(`no seeded run whose task has "${needle}"`);
};
const notesRun = await runOf("Draft release notes");
const changesRun = await runOf("List what changed");
const licenceRun = await runOf("Which licence");

// Evals: one set, three cases pinned from the runs, run twice. Between the two set runs the licence case gets a
// tighter iteration limit than the run needs, so the second result is a real Failed and the case reads Regressed.
const set = await must("POST", "/api/evals/sets", { name: "Release notes", description: "Checks the release-notes agent must keep passing after a model or strategy change." });
const setId = String(set["id"]);
const cases = [
  {
    runId: notesRun,
    name: "Drafts the 0.5.0 notes",
    expectations: [
      { kind: "includes", value: "0.5.0" },
      { kind: "tool-called", tool: "file-read" },
      { kind: "excludes", value: "TODO", caseInsensitive: true },
      { kind: "max-iterations", value: 4 },
    ],
  },
  {
    runId: changesRun,
    name: "Lists the changes since 0.4.0",
    expectations: [
      { kind: "regex", pattern: "retry with backoff", flags: "i" },
      { kind: "includes", value: "/health" },
      { kind: "tool-not-called", tool: "file-write" },
    ],
  },
  {
    runId: licenceRun,
    name: "Names the licence",
    expectations: [
      { kind: "includes", value: "MIT" },
      { kind: "max-iterations", value: 3 },
    ],
  },
];
const caseIds: string[] = [];
for (const c of cases) {
  const made = await must("POST", `/api/evals/sets/${setId}/cases`, c);
  caseIds.push(String(made["id"]));
}
const runSet = async (label: string): Promise<void> => {
  const started = await must("POST", `/api/evals/sets/${setId}/run`, {});
  const batchId = String(started["batchId"] ?? "");
  if (!batchId) throw new Error(`eval set run gave no batch id: ${JSON.stringify(started)}`);
  for (let i = 0; i < 240; i++) {
    const b = await must("GET", `/api/evals/batches/${batchId}`);
    const batch = b["batch"] as { status?: string; done?: number; total?: number } | null;
    if (batch?.status === "done") {
      const verdicts = ((b["results"] as Array<{ verdict?: string }>) ?? []).map((r) => r.verdict).join(",");
      out[`evals:${label}`] = `${batch.done}/${batch.total} ${verdicts}`;
      return;
    }
    if (batch?.status === "cancelled") throw new Error(`eval set run ${label} was cancelled`);
    await sleep(500);
  }
  throw new Error(`eval set run ${label} did not finish`);
};
await runSet("first");
await must("PATCH", `/api/evals/cases/${caseIds[2]}`, {
  expectations: [
    { kind: "includes", value: "MIT" },
    { kind: "max-iterations", value: 1 },
  ],
});
await runSet("second");

// One rerun of the release-notes run with a lower iteration cap: the origin lists it under Reruns, and the new run's
// header names its origin and the change.
const rerun = await must("POST", `/api/runs/${notesRun}/rerun`, { maxIterations: 6 });
const rerunId = String(rerun["runId"]);
for (let i = 0; i < 120; i++) {
  const r = await api("GET", `/api/runs/${rerunId}`);
  const status = String((r.json["run"] as Record<string, unknown> | undefined)?.["status"] ?? r.json["status"] ?? "");
  if (status && status !== "live") {
    out["rerun"] = `${rerunId} ${status}`;
    break;
  }
  await sleep(500);
}
if (!out["rerun"]?.endsWith("completed")) throw new Error(`the rerun did not complete: ${out["rerun"] ?? "no status"}`);
// Autonomics & Reflexes (Autonomics workspace and Reflexes panel shots).
const autonomics = [
  {
    id: "research-bot",
    name: "research-bot",
    description: "Monitors documentation and open issues to summarize new API changes.",
    provider: "test",
    model: "demo-model",
    toolPosture: "read-only",
    enabled: true,
    systemPrompt: "You monitor {{product}} docs and issues for {{audience}}.",
  },
  {
    id: "release-scout",
    name: "release-scout",
    description: "Drafts release notes and verifies changelog entries before tagging.",
    provider: "test",
    model: "demo-model",
    toolPosture: "explicit",
    enabled: true,
    systemPrompt: "You draft release notes for {{product}}.\n{{house_style}}",
  },
];
for (const a of autonomics) {
  const r = await api("POST", "/api/autonomics", a);
  out[`autonomic:${a.id}`] = String(r.status);
}

const reflexes = [
  {
    id: "nightly-docs-digest",
    autonomicId: "research-bot",
    name: "Nightly docs digest",
    kind: "schedule",
    enabled: true,
    config: { cron: "0 2 * * *" },
    promptTemplate: "Summarize documentation changes since {{lastRunAt}}.",
  },
  {
    id: "issues-watch",
    autonomicId: "research-bot",
    name: "Issues tracker watch",
    kind: "webhook",
    enabled: true,
    config: { webhookSecret: "demo-webhook-secret" },
    promptTemplate: "Triage incoming issue {{event.title}}.",
  },
  {
    id: "budget-threshold-alert",
    autonomicId: "release-scout",
    name: "Release readiness check",
    kind: "event",
    enabled: true,
    config: { eventName: "run.completed" },
    promptTemplate: "Verify release checklist after {{event.runId}}.",
  },
];
for (const rx of reflexes) {
  const r = await api("POST", "/api/reflexes", rx);
  out[`reflex:${rx.id}`] = String(r.status);
}

// Ids the shots navigate to (run.ts reads this object).
out["notesRun"] = notesRun;
out["rerunRun"] = rerunId;
out["workspace"] = `${demoDir}/workspace`;
out["sharedDocs"] = `${demoDir}/shared-docs`;

console.log(JSON.stringify(out, null, 2));
