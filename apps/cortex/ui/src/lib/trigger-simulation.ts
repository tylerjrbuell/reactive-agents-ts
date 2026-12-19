/**
 * Pure formatting helpers and read-only HTTP client for zero-token
 * `StimulusPipeline` trigger simulation (`POST /api/bot-inbox/triggers/simulate`).
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import type {
  BotInboxStimulus,
  BotInboxWarning,
  InboxFetchResult,
  InboxFetcher,
  StimulusOutcome,
} from "./bot-inbox.js";

/** Outcome tallies returned by `@reactive-agents/runtime`'s `simulateTriggerRule`. */
export interface TriggerSimulationCounts {
  readonly totalEvaluated: number;
  readonly wouldFire: number;
  readonly deduped: number;
  readonly debounced: number;
  readonly edgeSuppressed: number;
  readonly precheckSkipped: number;
  readonly quietHoursDeferred: number;
  readonly cancelled: number;
}

export interface TriggerSimulationSample {
  readonly evaluationId: string;
  readonly ruleId: string;
  readonly entityKey: string;
  readonly timestamp: number;
  readonly outcome: StimulusOutcome;
  readonly reason: string;
  readonly recordedOutcome: StimulusOutcome;
}

export interface TriggerSimulationBreakdownEntry extends TriggerSimulationCounts {
  readonly key: string;
}

export interface TriggerSimulationResult extends TriggerSimulationCounts {
  readonly byRule: readonly TriggerSimulationBreakdownEntry[];
  readonly byEntity: readonly TriggerSimulationBreakdownEntry[];
  readonly samples: {
    readonly fired: readonly TriggerSimulationSample[];
    readonly suppressed: readonly TriggerSimulationSample[];
  };
}

export interface SimulateTriggerInput {
  readonly ruleId?: string;
  readonly since?: number;
  readonly maxSamples?: number;
}

export interface SimulateTriggerResponse {
  readonly ruleId?: string;
  readonly since?: number;
  readonly eventCount: number;
  readonly ledgerCount: number;
  readonly simulation: TriggerSimulationResult;
  readonly warnings: readonly BotInboxWarning[];
  readonly readOnly: true;
}

export interface TriggerSimulationSummaryView {
  readonly total: number;
  readonly wouldFire: number;
  readonly suppressed: number;
  readonly headline: string;
  readonly breakdownText: string;
  readonly empty: boolean;
}

/** Total suppressed (non-fired) count from a simulation tally. */
export function suppressedCountOf(counts: TriggerSimulationCounts): number {
  return (
    counts.deduped +
    counts.debounced +
    counts.edgeSuppressed +
    counts.precheckSkipped +
    counts.quietHoursDeferred +
    counts.cancelled
  );
}

/** Distinct sorted rule IDs present in recorded stimuli. */
export function stimulusRuleIds(stimuli: readonly Pick<BotInboxStimulus, "ruleId">[]): readonly string[] {
  const set = new Set<string>();
  for (const s of stimuli) {
    const id = s.ruleId.trim();
    if (id) set.add(id);
  }
  return [...set].sort();
}

/** Concise sentence-case summary of a trigger simulation response. */
export function formatSimulationSummary(res: SimulateTriggerResponse): TriggerSimulationSummaryView {
  const sim = res.simulation;
  const suppressed = suppressedCountOf(sim);
  if (sim.totalEvaluated === 0) {
    return {
      total: 0,
      wouldFire: 0,
      suppressed: 0,
      headline: res.ruleId
        ? `No recorded evaluations for ${res.ruleId}.`
        : "No recorded stimulus evaluations to simulate.",
      breakdownText: "",
      empty: true,
    };
  }

  const parts: string[] = [];
  if (sim.deduped > 0) parts.push(`${sim.deduped} deduped`);
  if (sim.debounced > 0) parts.push(`${sim.debounced} debounced`);
  if (sim.edgeSuppressed > 0) parts.push(`${sim.edgeSuppressed} edge suppressed`);
  if (sim.precheckSkipped > 0) parts.push(`${sim.precheckSkipped} precheck skipped`);
  if (sim.quietHoursDeferred > 0) parts.push(`${sim.quietHoursDeferred} quiet hours`);
  if (sim.cancelled > 0) parts.push(`${sim.cancelled} cancelled`);

  const scope = res.ruleId ? ` for ${res.ruleId}` : "";
  return {
    total: sim.totalEvaluated,
    wouldFire: sim.wouldFire,
    suppressed,
    headline: `${sim.wouldFire} would fire, ${suppressed} suppressed (${sim.totalEvaluated} evaluated${scope})`,
    breakdownText: parts.join(", "),
    empty: false,
  };
}

/** Compact sentence-case count summary for the inspector section header. */
export function formatTriggerCountsPill(firedCount: number, skippedCount: number): string {
  return `${firedCount} fired, ${skippedCount} suppressed`;
}

/** Call the read-only `POST /api/bot-inbox/triggers/simulate` endpoint. */
export async function simulateTriggers(
  input: SimulateTriggerInput = {},
  baseUrl = CORTEX_SERVER_URL,
  fetcher: InboxFetcher = fetch,
): Promise<InboxFetchResult<SimulateTriggerResponse>> {
  try {
    const payload: Record<string, unknown> = {};
    if (input.ruleId?.trim()) payload.ruleId = input.ruleId.trim();
    if (input.since !== undefined && Number.isFinite(input.since) && input.since >= 0) {
      payload.since = input.since;
    }
    if (input.maxSamples !== undefined && Number.isInteger(input.maxSamples) && input.maxSamples >= 1) {
      payload.maxSamples = input.maxSamples;
    }
    const res = await fetcher(`${baseUrl}/api/bot-inbox/triggers/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      let msg = `Request failed (${res.status})`;
      try {
        const body = (await res.json()) as { readonly error?: unknown };
        if (typeof body.error === "string" && body.error.trim() !== "") msg = body.error;
      } catch {
        // non-JSON error
      }
      return { ok: false, error: msg };
    }
    const data = (await res.json()) as SimulateTriggerResponse;
    return { ok: true, data };
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
    return { ok: false, error: message };
  }
}
