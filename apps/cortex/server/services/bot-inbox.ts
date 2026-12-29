/**
 * Bot Inbox read-only projection (Train 4 Slice 5, RFC #335).
 *
 * Projects durable `WorkItem`, `DecisionGate`, `WorkItemTransition`, and
 * `StimulusEvaluated` facts directly from C1 RunStore SQLite files (`runs.db`)
 * through `@reactive-agents/runtime`'s `RunStoreLive` / `RunStoreService`.
 *
 * Strictly read-only:
 * - Never opens `runs.db` with raw SQL.
 * - Always checks `existsSync(dbPath)` before touching a store so reading never
 *   creates a missing `runs.db`.
 * - Never mutates C1 RunLedger rows or creates a second inbox database.
 * - Tolerates missing, unreadable, or partially malformed ledgers/rows by
 *   capturing per-ledger / per-query defects into non-fatal `warnings`.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { resolveReactiveAgentsHome } from "@reactive-agents/core";
import {
  DECISION_GATE_KINDS,
  DECISION_GATE_STATUSES,
  DURABLE_WAIT_STATUSES,
  RunStoreLive,
  RunStoreService,
  STIMULUS_OUTCOMES,
  WORK_ITEM_STATUSES,
  type DecisionGate,
  type DecisionGateKind,
  type DecisionGateStatus,
  type DurableWait,
  type DurableWaitStatus,
  type StimulusEvaluated,
  type StimulusOutcome,
  type WorkItem,
  type WorkItemStatus,
  type WorkItemTransition,
} from "@reactive-agents/runtime";
import type { DeskRunDb } from "./crashed-runs.js";

// ─── Public Types ───

/** Non-fatal warning recorded when a discovered ledger or fact row cannot be read cleanly. */
export interface BotInboxWarning {
  readonly dbPath: string;
  readonly message: string;
}

/** Projected `WorkItem` enriched with its pending decision gate summary. */
export interface BotInboxWorkItem extends WorkItem {
  readonly activeGateId?: string;
  readonly pendingGateCount: number;
}

/** Aggregate counts for the Bot Inbox header strip. */
export interface BotInboxSummary {
  readonly workItemsTotal: number;
  readonly needsYouCount: number;
  readonly pendingGatesCount: number;
  readonly pendingWaitsCount: number;
  readonly activeWorkItemsCount: number;
  readonly recentStimuliCount: number;
  readonly firedCount: number;
  readonly suppressedCount: number;
  readonly agents: readonly string[];
  readonly ledgerCount: number;
}

/** Full read-only Bot Inbox projection returned by `GET /api/bot-inbox`. */
export interface BotInboxProjection {
  readonly summary: BotInboxSummary;
  readonly workItems: readonly BotInboxWorkItem[];
  readonly decisionGates: readonly DecisionGate[];
  readonly stimuli: readonly StimulusEvaluated[];
  readonly waits: readonly DurableWait[];
  readonly warnings: readonly BotInboxWarning[];
  readonly readOnly: true;
}

/** Detailed read-only view of a single `WorkItem` returned by `GET /api/bot-inbox/work-items/:workItemId`. */
export interface BotInboxWorkItemDetail {
  readonly workItem: BotInboxWorkItem;
  readonly transitions: readonly WorkItemTransition[];
  readonly decisionGates: readonly DecisionGate[];
  readonly stimuli: readonly StimulusEvaluated[];
  readonly waits: readonly DurableWait[];
  readonly warnings: readonly BotInboxWarning[];
  readonly readOnly: true;
}

/** Optional filters for `projectBotInbox`. */
export interface BotInboxQuery {
  readonly agentId?: string;
  readonly status?: WorkItemStatus;
  readonly gateStatus?: DecisionGateStatus;
  readonly outcome?: StimulusOutcome;
  readonly limit?: number;
}

/** Discovery options for `projectBotInbox` and `getBotInboxWorkItemDetail`. */
export interface BotInboxOptions {
  /** Cortex SQLite handle used to discover custom `durableRuns.dir` paths (optional). */
  readonly db?: DeskRunDb;
  /** Explicit base directory containing `<agentId>/runs.db` subdirectories (tests / overrides). */
  readonly runsBaseDir?: string;
  /** Explicit home directory (`<home>/.reactive-agents`) for tests. */
  readonly home?: string;
  /** Injected environment map (reads `REACTIVE_AGENTS_RUNS_DIR` and `REACTIVE_AGENTS_HOME` without touching `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Explicit list of `runs.db` file paths (skips directory scanning; still checks `existsSync`). */
  readonly dbPaths?: readonly string[];
}

// ─── Validation Helpers ───

const WORK_ITEM_STATUS_SET: ReadonlySet<string> = new Set(WORK_ITEM_STATUSES);
const DECISION_GATE_KIND_SET: ReadonlySet<string> = new Set(DECISION_GATE_KINDS);
const DECISION_GATE_STATUS_SET: ReadonlySet<string> = new Set(DECISION_GATE_STATUSES);
const STIMULUS_OUTCOME_SET: ReadonlySet<string> = new Set(STIMULUS_OUTCOMES);
const DURABLE_WAIT_STATUS_SET: ReadonlySet<string> = new Set(DURABLE_WAIT_STATUSES);
const ACTIVE_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set([
  "planned",
  "in_progress",
  "waiting",
  "needs_you",
]);

/** Type guard for {@link WorkItemStatus}. */
export function isWorkItemStatus(value: string): value is WorkItemStatus {
  return WORK_ITEM_STATUS_SET.has(value);
}

/** Type guard for {@link DecisionGateKind}. */
export function isDecisionGateKind(value: string): value is DecisionGateKind {
  return DECISION_GATE_KIND_SET.has(value);
}

/** Type guard for {@link DecisionGateStatus}. */
export function isDecisionGateStatus(value: string): value is DecisionGateStatus {
  return DECISION_GATE_STATUS_SET.has(value);
}

/** Type guard for {@link StimulusOutcome}. */
export function isStimulusOutcome(value: string): value is StimulusOutcome {
  return STIMULUS_OUTCOME_SET.has(value);
}

/** Type guard for {@link DurableWaitStatus}. */
export function isDurableWaitStatus(value: string): value is DurableWaitStatus {
  return DURABLE_WAIT_STATUS_SET.has(value);
}

/** Clamp a query `limit` into `[1, 500]`, falling back to `fallback` (default 100). */
export function clampInboxLimit(raw: unknown, fallback = 100): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(500, Math.floor(n));
}

// ─── Internal Helpers ───

function errorMessageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { readonly message?: unknown }).message;
    if (typeof msg === "string" && msg.trim() !== "") return msg;
  }
  return String(err);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isValidWorkItem(v: unknown): v is WorkItem {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isNonEmptyString(r.workItemId) &&
    isNonEmptyString(r.agentId) &&
    isNonEmptyString(r.title) &&
    typeof r.status === "string" &&
    isWorkItemStatus(r.status) &&
    isFiniteNumber(r.version) &&
    isFiniteNumber(r.createdAt) &&
    isFiniteNumber(r.updatedAt)
  );
}

function isValidTransition(v: unknown): v is WorkItemTransition {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  const validFrom = r.fromStatus === null || (typeof r.fromStatus === "string" && isWorkItemStatus(r.fromStatus));
  return (
    isNonEmptyString(r.workItemId) &&
    validFrom &&
    typeof r.toStatus === "string" &&
    isWorkItemStatus(r.toStatus) &&
    isFiniteNumber(r.version) &&
    isFiniteNumber(r.timestamp)
  );
}

function isValidDecisionGate(v: unknown): v is DecisionGate {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isNonEmptyString(r.gateId) &&
    isNonEmptyString(r.workItemId) &&
    typeof r.kind === "string" &&
    isDecisionGateKind(r.kind) &&
    isNonEmptyString(r.prompt) &&
    typeof r.status === "string" &&
    isDecisionGateStatus(r.status) &&
    isFiniteNumber(r.createdAt)
  );
}

export function isValidStimulus(v: unknown): v is StimulusEvaluated {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isNonEmptyString(r.evaluationId) &&
    isNonEmptyString(r.ruleId) &&
    isNonEmptyString(r.entityKey) &&
    isNonEmptyString(r.stateHash) &&
    typeof r.outcome === "string" &&
    isStimulusOutcome(r.outcome) &&
    typeof r.reason === "string" &&
    isFiniteNumber(r.timestamp)
  );
}

function isValidDurableWait(v: unknown): v is DurableWait {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isNonEmptyString(r.waitId) &&
    isNonEmptyString(r.dedupKey) &&
    isNonEmptyString(r.eventName) &&
    typeof r.status === "string" &&
    isDurableWaitStatus(r.status) &&
    isFiniteNumber(r.deadlineAt) &&
    isFiniteNumber(r.createdAt)
  );
}

function extractDurableRunsDir(json: string | null | undefined): string | undefined {
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const dr = (parsed as { readonly durableRuns?: unknown }).durableRuns;
    if (typeof dr !== "object" || dr === null) return undefined;
    const dir = (dr as { readonly dir?: unknown }).dir;
    return typeof dir === "string" && dir.trim() !== "" ? dir.trim() : undefined;
  } catch {
    return undefined;
  }
}

function isExistingFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveRunsBaseDir(opts: BotInboxOptions): string {
  if (opts.runsBaseDir && opts.runsBaseDir.trim() !== "") return opts.runsBaseDir.trim();
  if (opts.home && opts.home.trim() !== "") return join(opts.home.trim(), ".reactive-agents");
  const fromEnv = opts.env?.REACTIVE_AGENTS_RUNS_DIR?.trim();
  if (fromEnv) return fromEnv;
  return resolveReactiveAgentsHome(opts.env);
}

function collectCustomDirsFromCortexDb(db: DeskRunDb): readonly string[] {
  const dirs: string[] = [];
  try {
    const agentRows = db
      .prepare("SELECT config FROM cortex_agents WHERE config IS NOT NULL")
      .all() as ReadonlyArray<{ readonly config: string | null }>;
    for (const row of agentRows) {
      const dir = extractDurableRunsDir(row.config);
      if (dir) dirs.push(dir);
    }
  } catch {
    // Table may not exist in minimal test databases.
  }
  try {
    const runRows = db
      .prepare("SELECT DISTINCT launch_params_json FROM cortex_runs WHERE launch_params_json IS NOT NULL")
      .all() as ReadonlyArray<{ readonly launch_params_json: string | null }>;
    for (const row of runRows) {
      const dir = extractDurableRunsDir(row.launch_params_json);
      if (dir) dirs.push(dir);
    }
  } catch {
    // Table may not exist in minimal test databases.
  }
  return dirs;
}

/**
 * Discover existing C1 `runs.db` files without ever creating missing files.
 * Deduplicates by resolved absolute path and returns a deterministically sorted list.
 */
export function discoverRunLedgerDbPaths(opts: BotInboxOptions = {}): readonly string[] {
  const seen = new Set<string>();
  const addIfExists = (candidate: string): void => {
    const abs = resolve(candidate);
    if (seen.has(abs)) return;
    if (isExistingFile(abs)) seen.add(abs);
  };

  if (opts.dbPaths !== undefined) {
    for (const p of opts.dbPaths) addIfExists(p);
    return [...seen].sort();
  }

  const baseDir = resolveRunsBaseDir(opts);
  addIfExists(join(baseDir, "runs.db"));
  try {
    if (existsSync(baseDir) && statSync(baseDir).isDirectory()) {
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          addIfExists(join(baseDir, entry.name, "runs.db"));
        }
      }
    }
  } catch {
    // Unreadable base directory is treated as empty.
  }

  if (opts.db) {
    for (const dir of collectCustomDirsFromCortexDb(opts.db)) {
      addIfExists(join(dir, "runs.db"));
    }
  }

  return [...seen].sort();
}

// ─── Per-Store Safe Readers ───

interface LedgerSnapshot {
  readonly workItems: readonly WorkItem[];
  readonly decisionGates: readonly DecisionGate[];
  readonly stimuli: readonly StimulusEvaluated[];
  readonly waits: readonly DurableWait[];
  readonly warnings: readonly BotInboxWarning[];
}

function readSingleLedger(dbPath: string): Effect.Effect<LedgerSnapshot, never> {
  if (!isExistingFile(dbPath)) {
    return Effect.succeed({ workItems: [], decisionGates: [], stimuli: [], waits: [], warnings: [] });
  }

  const warnings: BotInboxWarning[] = [];

  const safeQuery = <A>(
    label: string,
    effect: Effect.Effect<readonly A[], unknown>,
    guard: (v: unknown) => v is A,
  ): Effect.Effect<readonly A[], never> =>
    effect.pipe(
      Effect.catchAllDefect((defect) => Effect.fail(defect)),
      Effect.match({
        onFailure: (err) => {
          warnings.push({ dbPath, message: `${label}: ${errorMessageOf(err)}` });
          return [] as readonly A[];
        },
        onSuccess: (rows) => {
          const valid: A[] = [];
          let dropped = 0;
          for (const row of rows) {
            if (guard(row)) valid.push(row);
            else dropped++;
          }
          if (dropped > 0) {
            warnings.push({ dbPath, message: `${label}: skipped ${dropped} malformed row(s)` });
          }
          return valid;
        },
      }),
    );

  const program = Effect.gen(function* () {
    const store = yield* RunStoreService;
    const workItems = yield* safeQuery("work_items", store.listWorkItems(), isValidWorkItem);
    const decisionGates = yield* safeQuery("decision_gates", store.listDecisionGates(), isValidDecisionGate);
    const stimuli = yield* safeQuery("stimulus_evaluations", store.listStimulusEvaluations(), isValidStimulus);
    const waits = yield* safeQuery("durable_waits", store.listDurableWaits(), isValidDurableWait);
    return { workItems, decisionGates, stimuli, waits, warnings } satisfies LedgerSnapshot;
  }).pipe(
    Effect.provide(RunStoreLive(dbPath)),
    Effect.catchAllDefect((defect) =>
      Effect.succeed<LedgerSnapshot>({
        workItems: [],
        decisionGates: [],
        stimuli: [],
        waits: [],
        warnings: [{ dbPath, message: `failed to open ledger: ${errorMessageOf(defect)}` }],
      }),
    ),
    Effect.catchAll((err) =>
      Effect.succeed<LedgerSnapshot>({
        workItems: [],
        decisionGates: [],
        stimuli: [],
        waits: [],
        warnings: [{ dbPath, message: `failed to read ledger: ${errorMessageOf(err)}` }],
      }),
    ),
  );

  return program;
}

interface SingleWorkItemRead {
  readonly workItem: WorkItem | undefined;
  readonly transitions: readonly WorkItemTransition[];
  readonly decisionGates: readonly DecisionGate[];
  readonly stimuli: readonly StimulusEvaluated[];
  readonly waits: readonly DurableWait[];
  readonly warnings: readonly BotInboxWarning[];
}

function readWorkItemFromLedger(dbPath: string, workItemId: string): Effect.Effect<SingleWorkItemRead, never> {
  if (!isExistingFile(dbPath)) {
    return Effect.succeed({ workItem: undefined, transitions: [], decisionGates: [], stimuli: [], waits: [], warnings: [] });
  }

  const warnings: BotInboxWarning[] = [];

  const program = Effect.gen(function* () {
    const store = yield* RunStoreService;
    const rawItem = yield* store.getWorkItem(workItemId).pipe(
      Effect.catchAllDefect((defect) => Effect.fail(defect)),
      Effect.match({
        onFailure: (err) => {
          warnings.push({ dbPath, message: `work_items: ${errorMessageOf(err)}` });
          return undefined;
        },
        onSuccess: (item) => {
          if (item === undefined) return undefined;
          if (!isValidWorkItem(item)) {
            warnings.push({ dbPath, message: `work_items: malformed work item "${workItemId}"` });
            return undefined;
          }
          return item;
        },
      }),
    );

    if (!rawItem) {
      return { workItem: undefined, transitions: [], decisionGates: [], stimuli: [], waits: [], warnings };
    }

    const transitions = yield* store.listWorkItemTransitions(workItemId).pipe(
      Effect.catchAllDefect((defect) => Effect.fail(defect)),
      Effect.match({
        onFailure: (err) => {
          warnings.push({ dbPath, message: `work_item_transitions: ${errorMessageOf(err)}` });
          return [] as readonly WorkItemTransition[];
        },
        onSuccess: (rows) => rows.filter(isValidTransition),
      }),
    );

    const decisionGates = yield* store.listDecisionGates({ workItemId }).pipe(
      Effect.catchAllDefect((defect) => Effect.fail(defect)),
      Effect.match({
        onFailure: (err) => {
          warnings.push({ dbPath, message: `decision_gates: ${errorMessageOf(err)}` });
          return [] as readonly DecisionGate[];
        },
        onSuccess: (rows) => rows.filter(isValidDecisionGate),
      }),
    );

    const stimuli = yield* store.listStimulusEvaluations({ workItemId }).pipe(
      Effect.catchAllDefect((defect) => Effect.fail(defect)),
      Effect.match({
        onFailure: (err) => {
          warnings.push({ dbPath, message: `stimulus_evaluations: ${errorMessageOf(err)}` });
          return [] as readonly StimulusEvaluated[];
        },
        onSuccess: (rows) => rows.filter(isValidStimulus),
      }),
    );

    const waits = yield* store.listDurableWaits({ workItemId }).pipe(
      Effect.catchAllDefect((defect) => Effect.fail(defect)),
      Effect.match({
        onFailure: (err) => {
          warnings.push({ dbPath, message: `durable_waits: ${errorMessageOf(err)}` });
          return [] as readonly DurableWait[];
        },
        onSuccess: (rows) => rows.filter(isValidDurableWait),
      }),
    );

    return { workItem: rawItem, transitions, decisionGates, stimuli, waits, warnings };
  }).pipe(
    Effect.provide(RunStoreLive(dbPath)),
    Effect.catchAllDefect((defect) =>
      Effect.succeed<SingleWorkItemRead>({
        workItem: undefined,
        transitions: [],
        decisionGates: [],
        stimuli: [],
        waits: [],
        warnings: [{ dbPath, message: `failed to open ledger: ${errorMessageOf(defect)}` }],
      }),
    ),
    Effect.catchAll((err) =>
      Effect.succeed<SingleWorkItemRead>({
        workItem: undefined,
        transitions: [],
        decisionGates: [],
        stimuli: [],
        waits: [],
        warnings: [{ dbPath, message: `failed to read ledger: ${errorMessageOf(err)}` }],
      }),
    ),
  );

  return program;
}

// ─── Sorting & Enriching ───

function sortWorkItems(items: readonly BotInboxWorkItem[]): BotInboxWorkItem[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt || a.workItemId.localeCompare(b.workItemId));
}

function sortDecisionGates(gates: readonly DecisionGate[]): DecisionGate[] {
  return [...gates].sort((a, b) => {
    const aPending = a.status === "pending" ? 0 : 1;
    const bPending = b.status === "pending" ? 0 : 1;
    if (aPending !== bPending) return aPending - bPending;
    return b.createdAt - a.createdAt || a.gateId.localeCompare(b.gateId);
  });
}

function sortStimuli(stimuli: readonly StimulusEvaluated[]): StimulusEvaluated[] {
  return [...stimuli].sort((a, b) => b.timestamp - a.timestamp || a.evaluationId.localeCompare(b.evaluationId));
}

function sortWaits(waits: readonly DurableWait[]): DurableWait[] {
  return [...waits].sort((a, b) => {
    const aPending = a.status === "pending" ? 0 : 1;
    const bPending = b.status === "pending" ? 0 : 1;
    if (aPending !== bPending) return aPending - bPending;
    if (aPending === 0) return a.deadlineAt - b.deadlineAt || a.waitId.localeCompare(b.waitId);
    return (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt) || a.waitId.localeCompare(b.waitId);
  });
}

function enrichWorkItem(item: WorkItem, gates: readonly DecisionGate[]): BotInboxWorkItem {
  const pending = gates.filter((g) => g.workItemId === item.workItemId && g.status === "pending");
  return {
    ...item,
    pendingGateCount: pending.length,
    ...(pending[0] ? { activeGateId: pending[0].gateId } : {}),
  };
}

function stimulusAgentId(stimulus: StimulusEvaluated, workItemAgentById: ReadonlyMap<string, string>): string | undefined {
  if (stimulus.workItemId) {
    const fromItem = workItemAgentById.get(stimulus.workItemId);
    if (fromItem) return fromItem;
  }
  const metaAgent = stimulus.metadata?.agentId;
  return typeof metaAgent === "string" && metaAgent.trim() !== "" ? metaAgent : undefined;
}

// ─── Public Projection Effects ───

/**
 * Project all discovered C1 RunLedger facts into a unified, strictly read-only Bot Inbox view.
 */
export const projectBotInbox = (
  opts: BotInboxOptions = {},
  query: BotInboxQuery = {},
): Effect.Effect<BotInboxProjection, never> =>
  Effect.gen(function* () {
    const dbPaths = discoverRunLedgerDbPaths(opts);
    const limit = clampInboxLimit(query.limit);
    const agentFilter = query.agentId?.trim() || undefined;

    const workItemMap = new Map<string, WorkItem>();
    const gateMap = new Map<string, DecisionGate>();
    const stimulusMap = new Map<string, StimulusEvaluated>();
    const waitMap = new Map<string, DurableWait>();
    const warnings: BotInboxWarning[] = [];

    for (const dbPath of dbPaths) {
      const snap = yield* readSingleLedger(dbPath);
      warnings.push(...snap.warnings);

      for (const item of snap.workItems) {
        const existing = workItemMap.get(item.workItemId);
        if (!existing || item.updatedAt > existing.updatedAt || (item.updatedAt === existing.updatedAt && item.version > existing.version)) {
          workItemMap.set(item.workItemId, item);
        }
      }
      for (const gate of snap.decisionGates) {
        const existing = gateMap.get(gate.gateId);
        if (!existing || (existing.status === "pending" && gate.status !== "pending") || gate.createdAt > existing.createdAt) {
          gateMap.set(gate.gateId, gate);
        }
      }
      for (const stimulus of snap.stimuli) {
        if (!stimulusMap.has(stimulus.evaluationId)) {
          stimulusMap.set(stimulus.evaluationId, stimulus);
        }
      }
      for (const wait of snap.waits) {
        const existing = waitMap.get(wait.waitId);
        if (
          !existing ||
          (existing.status === "pending" && wait.status !== "pending") ||
          (wait.resolvedAt ?? wait.createdAt) > (existing.resolvedAt ?? existing.createdAt)
        ) {
          waitMap.set(wait.waitId, wait);
        }
      }
    }

    const allWorkItems = [...workItemMap.values()];
    const allGates = [...gateMap.values()];
    const allStimuli = [...stimulusMap.values()];
    const allWaits = [...waitMap.values()];

    const workItemAgentById = new Map<string, string>();
    const agentSet = new Set<string>();
    for (const item of allWorkItems) {
      workItemAgentById.set(item.workItemId, item.agentId);
      agentSet.add(item.agentId);
    }
    for (const stimulus of allStimuli) {
      const metaAgent = stimulus.metadata?.agentId;
      if (typeof metaAgent === "string" && metaAgent.trim() !== "") agentSet.add(metaAgent);
    }

    const agentWorkItems = agentFilter ? allWorkItems.filter((w) => w.agentId === agentFilter) : allWorkItems;
    const agentGates = agentFilter
      ? allGates.filter((g) => workItemAgentById.get(g.workItemId) === agentFilter)
      : allGates;
    const agentStimuli = agentFilter
      ? allStimuli.filter((s) => stimulusAgentId(s, workItemAgentById) === agentFilter)
      : allStimuli;
    const agentWaits = agentFilter
      ? allWaits.filter((w) => (w.workItemId ? workItemAgentById.get(w.workItemId) === agentFilter : false))
      : allWaits;

    const filteredWorkItems = query.status
      ? agentWorkItems.filter((w) => w.status === query.status)
      : agentWorkItems;
    const filteredGates = query.gateStatus
      ? agentGates.filter((g) => g.status === query.gateStatus)
      : agentGates;
    const filteredStimuli = query.outcome
      ? agentStimuli.filter((s) => s.outcome === query.outcome)
      : agentStimuli;

    const enrichedWorkItems = sortWorkItems(filteredWorkItems.map((w) => enrichWorkItem(w, allGates))).slice(0, limit);
    const orderedGates = sortDecisionGates(filteredGates).slice(0, limit);
    const orderedStimuli = sortStimuli(filteredStimuli).slice(0, limit);
    const orderedWaits = sortWaits(agentWaits).slice(0, limit);

    const firedCount = agentStimuli.filter((s) => s.outcome === "fired").length;

    const summary: BotInboxSummary = {
      workItemsTotal: agentWorkItems.length,
      needsYouCount: agentWorkItems.filter((w) => w.status === "needs_you").length,
      pendingGatesCount: agentGates.filter((g) => g.status === "pending").length,
      pendingWaitsCount: agentWaits.filter((w) => w.status === "pending").length,
      activeWorkItemsCount: agentWorkItems.filter((w) => ACTIVE_WORK_ITEM_STATUSES.has(w.status)).length,
      recentStimuliCount: agentStimuli.length,
      firedCount,
      suppressedCount: agentStimuli.length - firedCount,
      agents: [...agentSet].sort(),
      ledgerCount: dbPaths.length,
    };

    return {
      summary,
      workItems: enrichedWorkItems,
      decisionGates: orderedGates,
      stimuli: orderedStimuli,
      waits: orderedWaits,
      warnings,
      readOnly: true,
    } satisfies BotInboxProjection;
  });

/**
 * Load a single `WorkItem` along with its append-only transitions, decision gates, and linked stimuli.
 * Returns `undefined` when no discovered ledger contains `workItemId`.
 */
export const getBotInboxWorkItemDetail = (
  workItemId: string,
  opts: BotInboxOptions = {},
): Effect.Effect<BotInboxWorkItemDetail | undefined, never> =>
  Effect.gen(function* () {
    const id = workItemId.trim();
    if (!id) return undefined;

    const dbPaths = discoverRunLedgerDbPaths(opts);
    const warnings: BotInboxWarning[] = [];
    let best: SingleWorkItemRead | undefined;

    for (const dbPath of dbPaths) {
      const read = yield* readWorkItemFromLedger(dbPath, id);
      warnings.push(...read.warnings);
      if (read.workItem) {
        if (
          !best?.workItem ||
          read.workItem.updatedAt > best.workItem.updatedAt ||
          (read.workItem.updatedAt === best.workItem.updatedAt && read.workItem.version > best.workItem.version)
        ) {
          best = read;
        }
      }
    }

    if (!best?.workItem) return undefined;

    const orderedGates = sortDecisionGates(best.decisionGates);
    const orderedTransitions = [...best.transitions].sort((a, b) => a.version - b.version || a.timestamp - b.timestamp);
    const orderedStimuli = sortStimuli(best.stimuli);
    const orderedWaits = sortWaits(best.waits);

    return {
      workItem: enrichWorkItem(best.workItem, orderedGates),
      transitions: orderedTransitions,
      decisionGates: orderedGates,
      stimuli: orderedStimuli,
      waits: orderedWaits,
      warnings,
      readOnly: true,
    } satisfies BotInboxWorkItemDetail;
  });
