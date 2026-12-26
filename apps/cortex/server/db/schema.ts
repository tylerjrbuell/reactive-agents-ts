import { Database } from "bun:sqlite";
import { ensureEvalResultsC4Columns } from "./eval-queries.js";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { backfillRunEndings, deleteRun } from "./queries.js";
import { applyBotWorkersSchema } from "../services/bot-workers.js";
import { applyTrustGrantsSchema } from "./trust-grants-schema.js";

/**
 * Make the data directory and database file private to the current user. The database holds
 * MCP credentials, chat history and traces, and `secret.key` (which decrypts the provider keys)
 * lives beside it. A directory is tightened only when this call made it or it is named
 * `.cortex`; a database placed in a shared directory (the cwd, `/tmp`) leaves that directory alone.
 */
export function securePrivateStorage(dbPath: string, dirCreated: boolean): void {
  if (dbPath === ":memory:" || dbPath === "") return;
  const dir = path.dirname(dbPath);
  try {
    if (dirCreated || path.basename(dir) === ".cortex") chmodSync(dir, 0o700);
    chmodSync(dbPath, 0o600);
    for (const side of [`${dbPath}-wal`, `${dbPath}-shm`]) if (existsSync(side)) chmodSync(side, 0o600);
  } catch {
    /* a filesystem without POSIX modes (Windows, some mounts): nothing to tighten */
  }
}

/**
 * Write a consistent copy of the database at `sourcePath` to `targetPath` (`VACUUM INTO`: the
 * WAL is folded in and a concurrent writer cannot tear the copy). The source is opened read-only:
 * its data is never changed (SQLite may create the usual `-wal`/`-shm` sidecars beside it).
 * Throws on failure; the caller (`migrateCortexDataDir`) turns that into a tagged result.
 */
export function snapshotDatabase(sourcePath: string, targetPath: string): void {
  const db = new Database(sourcePath, { readonly: true });
  try {
    db.run("VACUUM INTO ?", [targetPath]);
  } finally {
    db.close();
  }
}

export function openDatabase(dbPath: string): Database {
  const dir = path.dirname(dbPath);
  const dirCreated = dbPath !== ":memory:" && !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(dbPath, { create: true });
  // Before WAL mode creates the -wal / -shm files: SQLite gives them the database file's mode.
  securePrivateStorage(dbPath, dirCreated);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  applySchema(db);
  return db;
}

export function applySchema(db: Database): void {
  /** Required for `REFERENCES … ON DELETE CASCADE` (e.g. chat turns → sessions). */
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id    TEXT    NOT NULL,
      run_id      TEXT    NOT NULL,
      session_id  TEXT,
      seq         INTEGER NOT NULL DEFAULT 0,
      ts          INTEGER NOT NULL,
      source      TEXT    NOT NULL DEFAULT 'eventbus',
      type        TEXT    NOT NULL,
      payload     TEXT    NOT NULL,
      created_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_events_agent_run
      ON cortex_events(agent_id, run_id, seq);

    CREATE TABLE IF NOT EXISTS cortex_runs (
      run_id          TEXT PRIMARY KEY,
      agent_id        TEXT    NOT NULL,
      started_at      INTEGER NOT NULL,
      completed_at    INTEGER,
      status          TEXT    NOT NULL DEFAULT 'live',
      iteration_count INTEGER NOT NULL DEFAULT 0,
      tokens_used     INTEGER NOT NULL DEFAULT 0,
      cost_usd        REAL    NOT NULL DEFAULT 0,
      provider        TEXT,
      model           TEXT,
      strategy        TEXT,
      debrief         TEXT,
      error_message   TEXT,
      display_name    TEXT,
      created_at      INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_runs_agent
      ON cortex_runs(agent_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS cortex_agents (
      agent_id    TEXT PRIMARY KEY,
      name        TEXT    NOT NULL,
      config      TEXT    NOT NULL,
      agent_type  TEXT    NOT NULL DEFAULT 'gateway',
      status      TEXT    NOT NULL DEFAULT 'active',
      run_count   INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER,
      schedule    TEXT,
      created_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      updated_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE TABLE IF NOT EXISTS cortex_mcp_servers (
      server_id   TEXT PRIMARY KEY,
      name        TEXT    NOT NULL UNIQUE,
      config_json TEXT    NOT NULL,
      created_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      updated_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      enabled         INTEGER NOT NULL DEFAULT 1,
      last_status     TEXT,
      last_error      TEXT,
      last_checked_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS cortex_mcp_cached_tools (
      server_id   TEXT    NOT NULL,
      tool_name   TEXT    NOT NULL,
      description TEXT,
      input_schema_json TEXT,
      PRIMARY KEY (server_id, tool_name),
      FOREIGN KEY (server_id) REFERENCES cortex_mcp_servers(server_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_cached_tools_server
      ON cortex_mcp_cached_tools(server_id);

    CREATE TABLE IF NOT EXISTS cortex_lab_custom_tools (
      tool_id         TEXT PRIMARY KEY,
      name            TEXT    NOT NULL UNIQUE,
      description     TEXT    NOT NULL,
      parameters_json TEXT    NOT NULL,
      disabled        INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cortex_chat_sessions (
      session_id   TEXT PRIMARY KEY,
      name         TEXT    NOT NULL DEFAULT 'New Chat',
      agent_config TEXT    NOT NULL,
      created_at   INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      last_used_at INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_sessions_last_used
      ON cortex_chat_sessions(last_used_at DESC);

    CREATE TABLE IF NOT EXISTS cortex_chat_turns (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id   TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      role         TEXT    NOT NULL,
      content      TEXT    NOT NULL,
      tokens_used  INTEGER NOT NULL DEFAULT 0,
      tools_json   TEXT,
      incomplete   INTEGER NOT NULL DEFAULT 0,
      ts           INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_turns_session
      ON cortex_chat_turns(session_id, id ASC);

    CREATE TABLE IF NOT EXISTS chat_schedules (
      id           TEXT PRIMARY KEY,
      session_id   TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      kind         TEXT    NOT NULL,
      spec         TEXT    NOT NULL,
      prompt       TEXT    NOT NULL,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      max_cost_usd REAL    NOT NULL,
      runs         INTEGER NOT NULL DEFAULT 0,
      last_fired_at INTEGER,
      last_status  TEXT,
      enabled      INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_chat_schedules_session
      ON chat_schedules(session_id);

    CREATE TABLE IF NOT EXISTS chat_schedule_fires (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      schedule_id  TEXT    NOT NULL REFERENCES chat_schedules(id) ON DELETE CASCADE,
      session_id   TEXT    NOT NULL,
      ts           INTEGER NOT NULL,
      status       TEXT    NOT NULL,
      cost_usd     REAL,
      detail       TEXT
    );

    -- One goal per chat session (design decision 1): a supervisor over ordinary turns.
    CREATE TABLE IF NOT EXISTS chat_goals (
      session_id    TEXT PRIMARY KEY REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      goal_json     TEXT    NOT NULL,
      goal_achieved INTEGER,
      reason        TEXT,
      updated_at    INTEGER NOT NULL
    );

    -- Agent-proposed session changes (session-control tool). The tool only ever INSERTs here;
    -- a human Apply is the sole path to a config / goal / schedule mutation.
    CREATE TABLE IF NOT EXISTS chat_proposals (
      id          TEXT PRIMARY KEY,
      session_id  TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      action      TEXT    NOT NULL,
      args_json   TEXT    NOT NULL,
      summary     TEXT    NOT NULL,
      status      TEXT    NOT NULL DEFAULT 'proposed',
      created_at  INTEGER NOT NULL,
      error       TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_chat_proposals_session
      ON chat_proposals(session_id, created_at ASC);

    -- A chat turn paused on a durable approval gate (chat-approvals.ts). The user message
    -- is held here (not in cortex_chat_turns) until Approve / Deny lands the reply, so
    -- history alternation stays intact. Survives restart: the run resumes from the
    -- durable store under the session's durableRuns dir.
    CREATE TABLE IF NOT EXISTS chat_pending_approvals (
      run_id       TEXT PRIMARY KEY,
      session_id   TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      user_message TEXT    NOT NULL,
      gate_id      TEXT    NOT NULL,
      tool_name    TEXT    NOT NULL,
      args_json    TEXT    NOT NULL,
      created_at   INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_pending_approvals_session
      ON chat_pending_approvals(session_id, created_at ASC);

    -- A chat turn paused on request_user_input (chat-approvals.ts). Same contract as
    -- chat_pending_approvals: the user message waits here until the user's answer
    -- resumes the run (respondToInteraction) and the exchange lands in the thread.
    CREATE TABLE IF NOT EXISTS chat_pending_interactions (
      run_id         TEXT PRIMARY KEY,
      session_id     TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      user_message   TEXT    NOT NULL,
      interaction_id TEXT    NOT NULL,
      kind           TEXT    NOT NULL,
      prompt         TEXT    NOT NULL,
      schema_json    TEXT    NOT NULL,
      created_at     INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_pending_interactions_session
      ON chat_pending_interactions(session_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS skills (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL,
      description TEXT,
      content     TEXT,
      created_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_skills_created
      ON skills(created_at DESC);

    CREATE TABLE IF NOT EXISTS cortex_prompts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL DEFAULT '',
      body        TEXT    NOT NULL,
      type        TEXT    NOT NULL DEFAULT 'snippet',
      tags        TEXT    NOT NULL DEFAULT '[]',
      attachments_json TEXT NOT NULL DEFAULT '{}',
      use_count   INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      created_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      updated_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_prompts_created
      ON cortex_prompts(created_at DESC);

    -- Custom toolsets: a named tool selection (tools + toolset aliases + MCP server ids) that expands
    -- at build time (services/custom-toolsets.ts). Names are kebab-case and never a built-in alias.
    CREATE TABLE IF NOT EXISTS cortex_toolsets (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      name                TEXT    NOT NULL UNIQUE,
      tools_json          TEXT    NOT NULL DEFAULT '[]',
      mcp_server_ids_json TEXT    NOT NULL DEFAULT '[]',
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL
    );

    -- Global template variables (services/global-variables.ts): {{name}} everywhere templates resolve.
    -- A secret row (secret = 1) holds NO value here: it is sealed in the key store as variable:<name>.
    -- scope is reserved for a future workspace scope; only 'global' is accepted today.
    CREATE TABLE IF NOT EXISTS cortex_variables (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      name             TEXT    NOT NULL UNIQUE,
      type             TEXT    NOT NULL DEFAULT 'string',
      value            TEXT,
      description      TEXT    NOT NULL DEFAULT '',
      enum_values_json TEXT    NOT NULL DEFAULT '[]',
      secret           INTEGER NOT NULL DEFAULT 0,
      scope            TEXT    NOT NULL DEFAULT 'global',
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );

    -- Channel hub (services/channel-hub.ts). Credentials are NOT here: they stay sealed in the key
    -- store under channel:<id>:<field>. migrated_from names the gateway agent whose per-agent
    -- config.channels produced the row (null = created in the hub).
    CREATE TABLE IF NOT EXISTS cortex_channels (
      id            TEXT    PRIMARY KEY,
      platform      TEXT    NOT NULL,
      label         TEXT,
      settings_json TEXT    NOT NULL DEFAULT '{}',
      enabled       INTEGER NOT NULL DEFAULT 1,
      migrated_from TEXT,
      created_at    INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      updated_at    INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    -- One RouteSpec per row. target_kind/target_id: 'agent' = a saved agent id; 'session' is reserved
    -- for chat-session targets (next slice). spec_json holds match, session, allow, deny, owners, open,
    -- senderTools, deniedReply, groups and the limits.
    CREATE TABLE IF NOT EXISTS cortex_routes (
      id            TEXT    PRIMARY KEY,
      channel_id    TEXT    NOT NULL,
      enabled       INTEGER NOT NULL DEFAULT 1,
      priority      INTEGER NOT NULL DEFAULT 100,
      target_kind   TEXT    NOT NULL DEFAULT 'agent',
      target_id     TEXT    NOT NULL,
      spec_json     TEXT    NOT NULL DEFAULT '{}',
      migrated_from TEXT,
      created_at    INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
      updated_at    INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_routes_channel
      ON cortex_routes(channel_id);

    -- Durable RouterStore state: seen platform message ids (seq orders eviction), sliding-window
    -- turn counters, settled spend per route, and the per-account lease with a heartbeat.
    CREATE TABLE IF NOT EXISTS cortex_router_seen (
      seq     INTEGER PRIMARY KEY AUTOINCREMENT,
      key     TEXT    NOT NULL UNIQUE,
      seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cortex_router_turns (
      bucket TEXT    NOT NULL,
      at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_router_turns_bucket
      ON cortex_router_turns(bucket, at);

    CREATE TABLE IF NOT EXISTS cortex_router_spend (
      route_id TEXT NOT NULL,
      at       INTEGER NOT NULL,
      usd      REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_router_spend_route
      ON cortex_router_spend(route_id, at);

    CREATE TABLE IF NOT EXISTS cortex_router_leases (
      fingerprint TEXT    PRIMARY KEY,
      channel_id  TEXT    NOT NULL,
      pid         INTEGER NOT NULL,
      host        TEXT    NOT NULL,
      since       INTEGER NOT NULL,
      heartbeat   INTEGER NOT NULL
    );

    -- The hub's recent-activity feed and per-route counters, so a restart shows what happened instead of
    -- zeros (services/channel-hub-activity.ts folds router events into both). Classifications, route ids
    -- and counts only: no message text, no secrets. The feed is bounded (newest rows kept).
    CREATE TABLE IF NOT EXISTS cortex_hub_activity (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      at         INTEGER NOT NULL,
      kind       TEXT    NOT NULL,
      channel_id TEXT,
      route_id   TEXT,
      detail     TEXT    NOT NULL,
      ack_reason TEXT,
      ack_ms     INTEGER,
      simulated  INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS cortex_hub_route_counters (
      route_id TEXT PRIMARY KEY,
      matched  INTEGER NOT NULL DEFAULT 0,
      denied   INTEGER NOT NULL DEFAULT 0,
      answered INTEGER NOT NULL DEFAULT 0,
      failed   INTEGER NOT NULL DEFAULT 0,
      dropped  INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL    NOT NULL DEFAULT 0
    );

    -- Who changed which route and when (owners added, open, AgentDefault). No message text, no secrets.
    CREATE TABLE IF NOT EXISTS cortex_channel_audit (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          INTEGER NOT NULL,
      actor       TEXT    NOT NULL,
      action      TEXT    NOT NULL,
      subject     TEXT    NOT NULL,
      detail_json TEXT    NOT NULL DEFAULT '{}'
    );

    -- Saved eval cases (services/eval-expectations.ts, db/eval-queries.ts). A case is a task, a
    -- secret-free launch snapshot and expectations; a result is one graded run of a case, linked to
    -- the cortex_runs row it produced. batch_id groups the results of one "run set".
    CREATE TABLE IF NOT EXISTS cortex_eval_sets (
      id          TEXT PRIMARY KEY,
      name        TEXT    NOT NULL,
      description TEXT    NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cortex_eval_cases (
      id                TEXT PRIMARY KEY,
      set_id            TEXT    NOT NULL REFERENCES cortex_eval_sets(id) ON DELETE CASCADE,
      name              TEXT    NOT NULL,
      task              TEXT    NOT NULL,
      launch_json       TEXT    NOT NULL,
      expectations_json TEXT    NOT NULL,
      source_run_id     TEXT,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_eval_cases_set ON cortex_eval_cases(set_id, created_at);

    CREATE TABLE IF NOT EXISTS cortex_eval_results (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id        TEXT    NOT NULL REFERENCES cortex_eval_cases(id) ON DELETE CASCADE,
      set_id         TEXT    NOT NULL,
      batch_id       TEXT    NOT NULL,
      batch_kind     TEXT    NOT NULL,
      run_id         TEXT,
      started_at     INTEGER NOT NULL,
      finished_at    INTEGER NOT NULL,
      verdict        TEXT    NOT NULL,
      error          TEXT,
      checks_json    TEXT    NOT NULL DEFAULT '[]',
      cost_usd       REAL    NOT NULL DEFAULT 0,
      judge_cost_usd REAL    NOT NULL DEFAULT 0,
      cost_complete  INTEGER NOT NULL DEFAULT 1,
      iterations     INTEGER NOT NULL DEFAULT 0,
      provider       TEXT,
      model          TEXT,
      override_json  TEXT,
      output_excerpt TEXT,
      ledger_dimensions_json TEXT,
      tokens_used    INTEGER NOT NULL DEFAULT 0,
      billed_tokens  INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_eval_results_case ON cortex_eval_results(case_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_eval_results_set ON cortex_eval_results(set_id, batch_id);

    -- Spend budgets (services/budget-evaluator.ts, db/budget-queries.ts). scope: global | agent |
    -- model; period: run (the framework enforces it) | day | month (UTC). Additive: an older DB gets
    -- both tables empty and behaves exactly as before.
    CREATE TABLE IF NOT EXISTS cortex_budgets (
      id         TEXT PRIMARY KEY,
      scope      TEXT    NOT NULL,
      scope_id   TEXT,
      period     TEXT    NOT NULL,
      limit_usd  REAL    NOT NULL,
      warn_pct   INTEGER NOT NULL DEFAULT 80,
      enabled    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Alert history. kind: warn | exceeded (once per budget, window and kind: the unique index below),
    -- stopped (a run the budget ended), blocked (a start refused), overridden (a start allowed once).
    CREATE TABLE IF NOT EXISTS cortex_budget_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      budget_id  TEXT,
      kind       TEXT    NOT NULL,
      window_key TEXT    NOT NULL DEFAULT '',
      run_id     TEXT,
      at         INTEGER NOT NULL,
      spent_usd  REAL    NOT NULL DEFAULT 0,
      limit_usd  REAL    NOT NULL DEFAULT 0,
      message    TEXT    NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_events_dedupe
      ON cortex_budget_events(budget_id, kind, window_key) WHERE kind IN ('warn', 'exceeded');
    CREATE INDEX IF NOT EXISTS idx_budget_events_run ON cortex_budget_events(run_id);
    CREATE INDEX IF NOT EXISTS idx_budget_events_at ON cortex_budget_events(at DESC);

    -- A priced run's cost, kept when retention (50 runs per agent) drops its row, so a month budget
    -- keeps counting it. Only retention writes here; deleting a run by hand does not.
    CREATE TABLE IF NOT EXISTS cortex_budget_spend_archive (
      run_id        TEXT PRIMARY KEY,
      agent_id      TEXT    NOT NULL,
      provider      TEXT,
      model         TEXT,
      started_at    INTEGER NOT NULL,
      cost_usd      REAL    NOT NULL,
      cost_complete INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_budget_archive_started ON cortex_budget_spend_archive(started_at);

    -- Single canonical non-secret Cortex preferences store (services/preferences.ts).
    -- Secret API keys, tokens, and credentials are NEVER stored here; they live sealed in the key store.
    CREATE TABLE IF NOT EXISTS cortex_preferences (
      key        TEXT    PRIMARY KEY,
      value_json TEXT    NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // Migrations — safe to run on existing DBs (ALTER TABLE IF NOT EXISTS column)
  // The paused turn's first-leg stream events, replayed when the approval resumes it (chat-paused-leg.ts).
  const pendingApprovalCols = (db.prepare("PRAGMA table_info(chat_pending_approvals)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!pendingApprovalCols.includes("leg_events_json")) db.exec("ALTER TABLE chat_pending_approvals ADD COLUMN leg_events_json TEXT");
  const proposalCols = (db.prepare("PRAGMA table_info(chat_proposals)").all() as Array<{ name: string }>).map((c) => c.name);
  // Before -> after diff (JSON), tighten / loosen / neutral, an injection-risk flag, and who applied it.
  if (!proposalCols.includes("diff_json")) db.exec("ALTER TABLE chat_proposals ADD COLUMN diff_json TEXT");
  if (!proposalCols.includes("direction")) db.exec("ALTER TABLE chat_proposals ADD COLUMN direction TEXT");
  if (!proposalCols.includes("flag")) db.exec("ALTER TABLE chat_proposals ADD COLUMN flag TEXT");
  if (!proposalCols.includes("applied_by")) db.exec("ALTER TABLE chat_proposals ADD COLUMN applied_by TEXT");
  // Tools Lab: a server can be switched off (rows from before read as enabled), keeps the result
  // of its last probe, and its cached tools keep their JSON input schema.
  const mcpCols = (db.prepare("PRAGMA table_info(cortex_mcp_servers)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!mcpCols.includes("enabled")) db.exec("ALTER TABLE cortex_mcp_servers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
  if (!mcpCols.includes("last_status")) db.exec("ALTER TABLE cortex_mcp_servers ADD COLUMN last_status TEXT");
  if (!mcpCols.includes("last_error")) db.exec("ALTER TABLE cortex_mcp_servers ADD COLUMN last_error TEXT");
  if (!mcpCols.includes("last_checked_at")) db.exec("ALTER TABLE cortex_mcp_servers ADD COLUMN last_checked_at INTEGER");
  const mcpToolCols = (db.prepare("PRAGMA table_info(cortex_mcp_cached_tools)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!mcpToolCols.includes("input_schema_json")) db.exec("ALTER TABLE cortex_mcp_cached_tools ADD COLUMN input_schema_json TEXT");
  const runCols = (db.prepare("PRAGMA table_info(cortex_runs)").all() as Array<{ name: string }>)
    .map((c) => c.name);
  if (!runCols.includes("provider")) db.exec("ALTER TABLE cortex_runs ADD COLUMN provider TEXT");
  if (!runCols.includes("model"))    db.exec("ALTER TABLE cortex_runs ADD COLUMN model    TEXT");
  if (!runCols.includes("strategy")) db.exec("ALTER TABLE cortex_runs ADD COLUMN strategy TEXT");
  // How far `strategy` can be trusted (ui-core `strategyClaimsOf` rank): a stronger source replaces it.
  if (!runCols.includes("strategy_rank")) db.exec("ALTER TABLE cortex_runs ADD COLUMN strategy_rank INTEGER");
  if (!runCols.includes("error_message")) db.exec("ALTER TABLE cortex_runs ADD COLUMN error_message TEXT");
  if (!runCols.includes("display_name")) db.exec("ALTER TABLE cortex_runs ADD COLUMN display_name TEXT");
  if (!runCols.includes("parent_run_id")) db.exec("ALTER TABLE cortex_runs ADD COLUMN parent_run_id TEXT");
  if (!runCols.includes("root_run_id")) db.exec("ALTER TABLE cortex_runs ADD COLUMN root_run_id TEXT");
  // The run's OWN RunContext.runId (stamped on AgentStarted); legacy rows stay NULL and nest by name-shape.
  if (!runCols.includes("context_run_id")) db.exec("ALTER TABLE cortex_runs ADD COLUMN context_run_id TEXT");
  if (!runCols.includes("depth")) db.exec("ALTER TABLE cortex_runs ADD COLUMN depth INTEGER");
  // The run a Continue's new run continues (`AgentStarted.config.continuedFrom`); NULL on every older or ordinary run.
  if (!runCols.includes("continued_from")) db.exec("ALTER TABLE cortex_runs ADD COLUMN continued_from TEXT");
  if (!runCols.includes("launch_params_json")) db.exec("ALTER TABLE cortex_runs ADD COLUMN launch_params_json TEXT");
  // Rerun / Fork lineage (`services/run-lineage.ts`): the origin run's id, and `{ kind, atIteration?, changes }`
  // with the non-secret changes only. NULL on every ordinary and older run.
  if (!runCols.includes("lineage_of")) db.exec("ALTER TABLE cortex_runs ADD COLUMN lineage_of TEXT");
  if (!runCols.includes("lineage_json")) db.exec("ALTER TABLE cortex_runs ADD COLUMN lineage_json TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_cortex_runs_lineage_of ON cortex_runs(lineage_of)");
  // 0 when any model call had no known price (or the framework said the run total is incomplete):
  // `cost_usd` is then a lower bound. Older rows stay 1 (their calls always carried a number).
  if (!runCols.includes("cost_complete")) db.exec("ALTER TABLE cortex_runs ADD COLUMN cost_complete INTEGER NOT NULL DEFAULT 1");
  // How a finished run ended (abstained / partial / failed / succeeded): an abstention
  // shares the `failed` status. Filled from each stored run's last AgentCompleted once.
  if (!runCols.includes("ending")) {
    db.exec("ALTER TABLE cortex_runs ADD COLUMN ending TEXT");
    backfillRunEndings(db);
  }

  const agentCols = (db.prepare("PRAGMA table_info(cortex_agents)").all() as Array<{ name: string }>)
    .map((c) => c.name);
  if (!agentCols.includes("agent_type")) {
    db.exec("ALTER TABLE cortex_agents ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'gateway'");
  }
  if (!agentCols.includes("home_session_id")) {
    db.exec("ALTER TABLE cortex_agents ADD COLUMN home_session_id TEXT");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_agents_home_session ON cortex_agents(home_session_id) WHERE home_session_id IS NOT NULL",
  );

  const chatTurnCols = (db.prepare("PRAGMA table_info(cortex_chat_turns)").all() as Array<{ name: string }>)
    .map((c) => c.name);
  if (!chatTurnCols.includes("tools_json")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN tools_json TEXT");
  }
  if (!chatTurnCols.includes("trace_json")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN trace_json TEXT");
  }
  // Which provider/model produced an assistant turn (the session's model can change mid-chat).
  if (!chatTurnCols.includes("provider")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN provider TEXT");
  }
  if (!chatTurnCols.includes("model")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN model TEXT");
  }
  // Per-turn spend; `cost_known = 0` flags an unpriced turn or a lower bound (failed sub-agent).
  if (!chatTurnCols.includes("cost_usd")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0");
  }
  // Context-window reading at the end of the turn's run (JSON), so the usage ring survives reload.
  if (!chatTurnCols.includes("context_json")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN context_json TEXT");
  }
  // Provider-reported input/output split for this turn. NULL means "not reported"
  // (never derived server-side); the UI marks its own estimate when a half is absent.
  if (!chatTurnCols.includes("tokens_in")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN tokens_in INTEGER");
  }
  if (!chatTurnCols.includes("tokens_out")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN tokens_out INTEGER");
  }
  // Framework run id of an assistant turn (the tracer's `<run_id>.jsonl`); NULL for older turns or untraced runs.
  if (!chatTurnCols.includes("run_id")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN run_id TEXT");
  }
  if (!chatTurnCols.includes("cost_known")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN cost_known INTEGER NOT NULL DEFAULT 1");
  }
  // A turn the user cancelled (or that errored after spending): its spent tokens
  // and any partial reply are kept so session spend stays truthful.
  if (!chatTurnCols.includes("incomplete")) {
    db.exec("ALTER TABLE cortex_chat_turns ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0");
  }

  const chatSessionCols = (db.prepare("PRAGMA table_info(cortex_chat_sessions)").all() as Array<{ name: string }>)
    .map((c) => c.name);
  ensureEvalResultsC4Columns(db);
  if (!chatSessionCols.includes("stable_agent_id")) {
    db.exec("ALTER TABLE cortex_chat_sessions ADD COLUMN stable_agent_id TEXT");
  }
  if (!chatSessionCols.includes("todo_json")) {
    db.exec("ALTER TABLE cortex_chat_sessions ADD COLUMN todo_json TEXT");
  }
  // Plan fields a to-do list cannot carry (id, goal, source, tool hints): db/chat-plan-queries.ts.
  if (!chatSessionCols.includes("plan_meta_json")) {
    db.exec("ALTER TABLE cortex_chat_sessions ADD COLUMN plan_meta_json TEXT");
  }
  // Carried tools and activated skills (db/chat-carried-tools-queries.ts).
  if (!chatSessionCols.includes("carried_tools_json")) db.exec("ALTER TABLE cortex_chat_sessions ADD COLUMN carried_tools_json TEXT");
  if (!chatSessionCols.includes("activated_skills_json")) db.exec("ALTER TABLE cortex_chat_sessions ADD COLUMN activated_skills_json TEXT");
  // Session mode (plan | execute): legacy rows read as execute.
  if (!chatSessionCols.includes("mode")) {
    db.exec("ALTER TABLE cortex_chat_sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'execute'");
  }

  const promptCols = (db.prepare("PRAGMA table_info(cortex_prompts)").all() as Array<{ name: string }>)
    .map((c) => c.name);
  if (!promptCols.includes("type")) {
    db.exec("ALTER TABLE cortex_prompts ADD COLUMN type TEXT NOT NULL DEFAULT 'snippet'");
  }
  if (!promptCols.includes("attachments_json")) {
    db.exec("ALTER TABLE cortex_prompts ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '{}'");
  }
  // Usage ranking: bumped when a prompt is picked; old rows start at 0 / never used.
  if (!promptCols.includes("use_count")) {
    db.exec("ALTER TABLE cortex_prompts ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0");
  }
  if (!promptCols.includes("last_used_at")) {
    db.exec("ALTER TABLE cortex_prompts ADD COLUMN last_used_at INTEGER");
  }
  // Chat snapshot (config + how to run it, `services/prompt-snapshot.ts`); NULL = a plain prompt.
  if (!promptCols.includes("snapshot_json")) {
    db.exec("ALTER TABLE cortex_prompts ADD COLUMN snapshot_json TEXT");
  }

  // Costs rollup (`GET /api/costs/rollup`): runs in a time window across all agents.
  db.exec("CREATE INDEX IF NOT EXISTS idx_runs_started ON cortex_runs(started_at DESC)");

  // Run -> chat session lookup (`chatSessionId` on run summaries): only chat-root events carry a session_id.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_chat_run ON cortex_events(run_id, session_id) WHERE session_id IS NOT NULL",
  );

  // Secondary indexes so non-agent_id predicates avoid full-table scans on cortex_events.
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_run_id ON cortex_events(run_id, seq)");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_session_id ON cortex_events(session_id, run_id) WHERE session_id IS NOT NULL",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_events_type ON cortex_events(type)");

  // Multi-trigger rules & firing log per autonomic (services/triggers.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_triggers (
      trigger_id        TEXT PRIMARY KEY,
      autonomic_id      TEXT    NOT NULL REFERENCES cortex_agents(agent_id) ON DELETE CASCADE,
      name              TEXT    NOT NULL,
      kind              TEXT    NOT NULL,
      enabled           INTEGER NOT NULL DEFAULT 1,
      config_json       TEXT    NOT NULL DEFAULT '{}',
      matchers_json     TEXT    NOT NULL DEFAULT '{"logic":"and","conditions":[]}',
      flow_control_json    TEXT    NOT NULL DEFAULT '{}',
      prompt_template      TEXT    NOT NULL DEFAULT '',
      dedicated_session_id TEXT,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cortex_triggers_autonomic
      ON cortex_triggers(autonomic_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS cortex_trigger_firings (
      firing_id       TEXT PRIMARY KEY,
      trigger_id      TEXT    NOT NULL REFERENCES cortex_triggers(trigger_id) ON DELETE CASCADE,
      autonomic_id    TEXT    NOT NULL,
      outcome         TEXT    NOT NULL,
      reason          TEXT    NOT NULL,
      event_name      TEXT,
      dedupe_key      TEXT,
      rendered_prompt TEXT,
      run_id          TEXT,
      simulated       INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cortex_trigger_firings_trigger
      ON cortex_trigger_firings(trigger_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_cortex_trigger_firings_autonomic
      ON cortex_trigger_firings(autonomic_id, created_at DESC);

    -- Persisted restart-safe cursors & ETags for HttpDeltaPoller (services/stimulus/http-delta-poller.ts).
    CREATE TABLE IF NOT EXISTS cortex_trigger_cursors (
      trigger_id     TEXT PRIMARY KEY REFERENCES cortex_triggers(trigger_id) ON DELETE CASCADE,
      etag           TEXT,
      cursor         TEXT,
      last_item_id   TEXT,
      seen_ids_json  TEXT    NOT NULL DEFAULT '[]',
      last_polled_at INTEGER,
      last_status    INTEGER,
      updated_at     INTEGER NOT NULL
    );

    -- Governed fleet delegation legs (Issue #470, Slice B-2: services/fleet-team.ts).
    CREATE TABLE IF NOT EXISTS cortex_delegation_legs (
      leg_id           TEXT PRIMARY KEY,
      parent_run_id    TEXT    NOT NULL,
      parent_bot_id    TEXT    NOT NULL,
      child_bot_id     TEXT    NOT NULL,
      child_bot_name   TEXT,
      child_run_id     TEXT,
      batch_id         TEXT    NOT NULL,
      pattern          TEXT    NOT NULL DEFAULT 'fanout-synthesis',
      verb             TEXT    NOT NULL DEFAULT 'delegate_to_bot',
      model            TEXT,
      tier_profile     TEXT,
      status           TEXT    NOT NULL DEFAULT 'running',
      cost_usd         REAL    NOT NULL DEFAULT 0,
      budget_cap_usd   REAL,
      tokens_used      INTEGER NOT NULL DEFAULT 0,
      tool_count       INTEGER NOT NULL DEFAULT 0,
      parent_posture   TEXT    NOT NULL DEFAULT 'auto',
      child_posture    TEXT    NOT NULL DEFAULT 'read-only',
      receipt_verified INTEGER NOT NULL DEFAULT 0,
      receipt_status   TEXT    NOT NULL DEFAULT 'pending',
      brief            TEXT,
      summary          TEXT,
      started_at       INTEGER NOT NULL,
      completed_at     INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_delegation_legs_parent_run
      ON cortex_delegation_legs(parent_run_id, started_at ASC);

    CREATE INDEX IF NOT EXISTS idx_delegation_legs_parent_bot
      ON cortex_delegation_legs(parent_bot_id, started_at DESC);
  `);
  applyBotWorkersSchema(db); applyTrustGrantsSchema(db);
}

/** Enforce retention: keep only the 50 most recent runs per agent. */
/** Spend kept for budgets after retention drops a run: older than this (ms) it can no longer be in any budget window. */
const SPEND_ARCHIVE_MS = 62 * 86_400_000;

/** Copy a run's cost into `cortex_budget_spend_archive` (priced runs only) and drop archive rows no window can reach. */
function archiveRunSpend(db: Database, runId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO cortex_budget_spend_archive (run_id, agent_id, provider, model, started_at, cost_usd, cost_complete)
     SELECT run_id, agent_id, provider, model, started_at, cost_usd, cost_complete FROM cortex_runs WHERE run_id = ? AND cost_usd > 0`,
  ).run(runId);
  db.prepare("DELETE FROM cortex_budget_spend_archive WHERE started_at < ?").run(Date.now() - SPEND_ARCHIVE_MS);
}

export function enforceRetention(db: Database, agentId: string): void {
  const staleRunIds = db
    .prepare(
      `
    SELECT run_id FROM cortex_runs
    WHERE agent_id = ?
    ORDER BY started_at DESC
    LIMIT -1 OFFSET 50
  `,
    )
    .all(agentId) as Array<{ run_id: string }>;

  if (staleRunIds.length === 0) return;

  for (const { run_id } of staleRunIds) {
    // Spend outlives the run row: a month budget must still count a pruned run's cost.
    archiveRunSpend(db, run_id);
    deleteRun(db, run_id);
  }
}
