/**
 * Read-only zero-token trigger simulation service for Cortex Bot Inbox (UX Slice 5).
 *
 * Reuses the shipped `simulateTriggerRule` from `@reactive-agents/runtime`
 * over existing C1 RunLedger `runs.db` `stimulus_evaluations` rows — zero new
 * DB tables, zero duplicate simulator logic, zero LLM calls.
 */
import { Effect } from "effect";
import {
  RunStoreLive,
  RunStoreService,
  simulateTriggerRule,
  type StimulusEvaluated,
  type TriggerSimulationResult,
} from "@reactive-agents/runtime";
import {
  discoverRunLedgerDbPaths,
  isValidStimulus,
  type BotInboxOptions,
  type BotInboxWarning,
} from "./bot-inbox.js";

/** Input accepted by {@link simulateBotInboxTriggers}. */
export interface SimulateBotInboxTriggersInput {
  readonly ruleId?: string;
  readonly since?: number;
  readonly maxSamples?: number;
}

/** Response returned by `POST /api/bot-inbox/triggers/simulate`. */
export interface SimulateBotInboxTriggersResponse {
  readonly ruleId?: string;
  readonly since?: number;
  readonly eventCount: number;
  readonly ledgerCount: number;
  readonly simulation: TriggerSimulationResult;
  readonly warnings: readonly BotInboxWarning[];
  readonly readOnly: true;
}

/** Clamp `maxSamples` into `[1, 20]`, falling back to `5`. */
export function clampSimulateMaxSamples(raw: unknown, fallback = 5): number {
  const n = typeof raw === "number" ? raw : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(20, Math.floor(n));
}

function errorMessageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { readonly message?: unknown }).message;
    if (typeof msg === "string" && msg.trim() !== "") return msg;
  }
  return String(err);
}

interface SingleLedgerStimuli {
  readonly stimuli: readonly StimulusEvaluated[];
  readonly warnings: readonly BotInboxWarning[];
}

function readStimuliFromLedger(
  dbPath: string,
  filter: { readonly ruleId?: string; readonly since?: number },
): Effect.Effect<SingleLedgerStimuli, never> {
  const warnings: BotInboxWarning[] = [];

  return Effect.gen(function* () {
    const store = yield* RunStoreService;
    const rows = yield* store.listStimulusEvaluations(filter);
    const valid: StimulusEvaluated[] = [];
    let dropped = 0;
    for (const row of rows) {
      if (isValidStimulus(row)) valid.push(row);
      else dropped++;
    }
    if (dropped > 0) {
      warnings.push({ dbPath, message: `stimulus_evaluations: skipped ${dropped} malformed row(s)` });
    }
    return { stimuli: valid, warnings } satisfies SingleLedgerStimuli;
  }).pipe(
    Effect.provide(RunStoreLive(dbPath)),
    Effect.catchAllDefect((defect) =>
      Effect.succeed<SingleLedgerStimuli>({
        stimuli: [],
        warnings: [{ dbPath, message: `failed to open ledger: ${errorMessageOf(defect)}` }],
      }),
    ),
    Effect.catchAll((err) =>
      Effect.succeed<SingleLedgerStimuli>({
        stimuli: [],
        warnings: [{ dbPath, message: `stimulus_evaluations: ${errorMessageOf(err)}` }],
      }),
    ),
  );
}

/**
 * Replay recorded C1 `StimulusEvaluated` facts through `simulateTriggerRule`.
 * Strictly read-only: never mutates `runs.db` and never opens missing files.
 */
export const simulateBotInboxTriggers = (
  input: SimulateBotInboxTriggersInput = {},
  opts: BotInboxOptions = {},
): Effect.Effect<SimulateBotInboxTriggersResponse, never> =>
  Effect.gen(function* () {
    const dbPaths = discoverRunLedgerDbPaths(opts);
    const ruleId = input.ruleId?.trim() || undefined;
    const since =
      input.since !== undefined && Number.isFinite(input.since) && input.since >= 0
        ? input.since
        : undefined;
    const maxSamples = clampSimulateMaxSamples(input.maxSamples);

    const filter: { readonly ruleId?: string; readonly since?: number } = {
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(since !== undefined ? { since } : {}),
    };

    const stimulusMap = new Map<string, StimulusEvaluated>();
    const warnings: BotInboxWarning[] = [];

    for (const dbPath of dbPaths) {
      const snap = yield* readStimuliFromLedger(dbPath, filter);
      warnings.push(...snap.warnings);
      for (const stimulus of snap.stimuli) {
        if (!stimulusMap.has(stimulus.evaluationId)) {
          stimulusMap.set(stimulus.evaluationId, stimulus);
        }
      }
    }

    const events = [...stimulusMap.values()];
    const simulation = simulateTriggerRule(events, undefined, { maxSamples });

    return {
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(since !== undefined ? { since } : {}),
      eventCount: events.length,
      ledgerCount: dbPaths.length,
      simulation,
      warnings,
      readOnly: true as const,
    };
  });
