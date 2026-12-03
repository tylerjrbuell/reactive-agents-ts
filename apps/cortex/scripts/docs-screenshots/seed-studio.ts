/**
 * Seeds the `studio` dataset before the server starts: three finished desk runs (the scripted `test` provider,
 * offline `file-read` only) and synthetic priced spend for the budgets shots. Evals, Rerun and Fork need a desk run
 * with a saved launch config and durable checkpoints, and the scripted turns (`testScenario`) are not on any HTTP
 * route, so the runs start here through the runner service, the same `start()` path `POST /api/runs` uses.
 * Everything that needs the API (variables, toolsets, budgets, eval cases and their runs, the rerun) is seeded
 * after the server starts by `seed-studio-http.ts`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";

if (!process.env.DEMO_DIR) throw new Error("DEMO_DIR is required");
const demoDir = resolve(process.env.DEMO_DIR);
// Fail closed, same rule as seed.ts: the process must have been spawned with HOME=DEMO_DIR.
if (homedir() !== demoDir) throw new Error(`os.homedir() is ${homedir()}, expected ${demoDir}: spawn with HOME=$DEMO_DIR`);
process.env.HOME = demoDir;
process.env.REACTIVE_AGENTS_RUNS_DIR = join(demoDir, "runs");
process.env.REACTIVE_AGENTS_KEYS_DIR = join(demoDir, "keys");

const workspace = join(demoDir, "workspace");
mkdirSync(workspace, { recursive: true });
writeFileSync(
  join(workspace, "CHANGELOG.md"),
  "# Changelog\n\n## 0.5.0\n- Retry with backoff on 429\n- New `/health` route\n\n## 0.4.0\n- Faster startup\n- Fix flaky retry\n",
);
writeFileSync(join(workspace, "STYLE.md"), "# Style notes\n\nPlain words. Short sentences. One change per line.\n");
writeFileSync(join(workspace, "README.md"), "# Acme API\n\nA small HTTP service.\n\n## Licence\n\nMIT\n");
// A folder beside the workspace, for the Lab's Extra directories shot.
mkdirSync(join(demoDir, "shared-docs"), { recursive: true });
writeFileSync(join(demoDir, "shared-docs", "glossary.md"), "# Glossary\n\n- Backoff: waiting longer between retries.\n");

const { createCortexRuntime } = await import("../../server/runtime.js");
const { CortexRunnerService } = await import("../../server/services/runner-service.js");

const rt = createCortexRuntime({ port: 0, dbPath: join(demoDir, "cortex", "cortex.db"), openBrowser: false });

const common = {
  provider: "test",
  model: "demo-model",
  tools: ["file-read"],
  workspace,
  maxIterations: 8,
  // Explicit dir (see seed.ts): durable checkpoints are what Fork from here restarts from.
  durableRuns: { enabled: true, dir: join(demoDir, "durable") },
} as const;

const RUNS = [
  {
    agentName: "release-notes-agent",
    prompt: "Draft release notes for 0.5.0 from CHANGELOG.md. Follow STYLE.md.",
    testScenario: [
      { toolCall: { name: "file-read", args: { path: "CHANGELOG.md" } } },
      { toolCall: { name: "file-read", args: { path: "STYLE.md" } } },
      { text: "## 0.5.0\n\n- Requests that get a 429 are retried with backoff.\n- A new `/health` route reports whether the service is up.\n\nNo migration is needed." },
    ],
  },
  {
    agentName: "changelog-reader",
    prompt: "List what changed between 0.4.0 and 0.5.0 in CHANGELOG.md.",
    testScenario: [
      { toolCall: { name: "file-read", args: { path: "CHANGELOG.md" } } },
      { text: "Two changes landed in 0.5.0: retry with backoff on 429, and a new `/health` route." },
    ],
  },
  {
    agentName: "licence-check",
    prompt: "Which licence does the project use? Read README.md.",
    testScenario: [
      { toolCall: { name: "file-read", args: { path: "README.md" } } },
      { text: "The project uses the MIT licence." },
    ],
  },
] as const;

const ended = (runId: string): boolean => {
  const row = rt.rawDb.prepare("SELECT status FROM cortex_runs WHERE run_id = ?").get(runId) as { status: string } | null;
  return row !== null && row.status !== "live";
};

const out: Record<string, string> = {};
for (const run of RUNS) {
  const started = await Effect.runPromise(
    Effect.gen(function* () {
      const runner = yield* CortexRunnerService;
      return yield* runner.start({ ...common, ...run, tools: [...common.tools], testScenario: [...run.testScenario] });
    }).pipe(Effect.provide(rt.runnerLayer)),
  );
  for (let i = 0; i < 240 && !ended(started.runId); i++) await new Promise((r) => setTimeout(r, 250));
  const row = rt.rawDb.prepare("SELECT status, iteration_count AS iterations FROM cortex_runs WHERE run_id = ?").get(started.runId) as { status: string; iterations: number };
  if (row.status !== "completed") throw new Error(`seed run "${run.prompt}" ended ${row.status}, expected completed`);
  out[run.prompt] = `${started.runId} ${row.status} ${row.iterations}`;
}

// Fixed order: the release-notes run is the newest (Runs lists newest first), one minute apart.
{
  const now = Date.now();
  RUNS.forEach((run, i) => {
    const runId = String(out[run.prompt]).split(" ")[0];
    rt.rawDb.prepare("UPDATE cortex_runs SET started_at = ?, completed_at = ? WHERE run_id = ?").run(now - i * 60_000 - 4_000, now - i * 60_000, runId);
  });
}

// Synthetic priced spend for the budgets shots. The scripted provider is free (local) and never counts toward a
// budget, so a seeded demo would show every budget at $0. These rows go into the spend archive (the table that keeps
// a priced run's cost after retention drops the run), dated today (UTC), so the day and month budgets measure them.
// Made-up amounts; no model was called.
{
  const now = Date.now();
  const insert = rt.rawDb.prepare(
    "INSERT INTO cortex_budget_spend_archive (run_id, agent_id, provider, model, started_at, cost_usd, cost_complete) VALUES (?, ?, ?, ?, ?, ?, 1)",
  );
  const spend: ReadonlyArray<readonly [string, string, number]> = [
    ["anthropic", "claude-sonnet-4-6", 1.84],
    ["anthropic", "claude-sonnet-4-6", 1.37],
    ["openai", "gpt-4o-mini", 0.61],
    ["anthropic", "claude-haiku-4-5", 0.36],
  ];
  spend.forEach(([provider, model, usd], i) => insert.run(`demo-spend-${i + 1}`, "demo-spend", provider, model, now - (i + 1) * 1000, usd));
}

console.log(JSON.stringify(out, null, 2));
process.exit(0);
