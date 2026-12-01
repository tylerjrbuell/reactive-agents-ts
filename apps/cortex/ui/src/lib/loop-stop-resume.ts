/**
 * Continue an interrupted run (Cortex chat and Runs). The framework leaves every run
 * that did not complete resumable in its durable store (`RunRecord.resumable`, `stop`)
 * and Cortex only renders what it recorded and calls `resumeRun` through the server.
 * The pure rules (input checks, "is Continue offered", one card per stop) live in
 * `@reactive-agents/ui-core` (`resume-rules.ts`); this file keeps what is Cortex's own:
 * the desk-run wire shape, the "/durable" hint wording and the clients of the Cortex routes.
 * Wording of why a run stopped: ui-core `run-stop.ts`. Server side:
 * `services/loop-stop-resume.ts`, `chat-resume.ts`, `loop-stopped-runs.ts` (names from
 * when only loop stops were listed; they cover every kind now).
 * Rendering: the `ContinueStopped` block of `@reactive-agents/svelte`, `ChatContinueCard.svelte`,
 * `components/runs/LoopStoppedRuns.svelte`.
 */
import type { ContinueBody, ContinueTurn, DurableRunStatus, ResumableRunWire, RunStopKind, StopWire } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "./constants.js";

/** One interrupted desk run (`GET /api/loop-stopped-runs`; the path predates the general interrupt). */
export interface LoopStoppedRunWire {
  /** Cortex run id. */
  readonly runId: string;
  readonly agentId: string;
  readonly name: string | null;
  readonly startedAt: number;
  readonly durableRunId: string;
  /** The iteration the run stopped at (the stop's iteration). */
  readonly checkpointIteration: number;
  readonly updatedAt: number;
  readonly status: DurableRunStatus;
  readonly kind: RunStopKind;
  readonly stop?: StopWire;
}

/**
 * A one-line hint for a latest turn a loop guard ended when there is nothing to continue
 * (after the stored-run lookup): Continue needs the agent's Durable execution setting.
 * `undefined` when Continue is offered, the lookup is not done, or the turn was not a loop stop.
 */
export function loopStopHint(
  turns: readonly ContinueTurn[],
  sending: boolean,
  target: ResumableRunWire | undefined,
  lookedUp: boolean,
): string | undefined {
  if (sending || !lookedUp || target !== undefined) return undefined;
  const last = turns.at(-1);
  if (last?.role !== "assistant" || last.streaming === true) return undefined;
  if (last.runFailed?.terminatedBy?.startsWith("loop")) {
    return "A loop guard stopped this run. To be able to continue a run like this, turn on Durable runs with /durable.";
  }
  if (last.runFailed?.interruptedBy === "user") {
    if (last.runFailed.userInterrupt === "pause") return "You paused this reply and there is no saved run to resume from. Turn on Durable runs with /durable to pause and resume a reply.";
    return "You stopped this reply and there is no saved run to continue from. Turn on Durable runs with /durable to stop and continue a reply.";
  }
  return undefined;
}

/**
 * Server answer to a Continue: the run finished (maybe stopped again), or the server's reason.
 * A desk Continue starts a NEW linked run and answers with its id (`runId`); chat answers carry none.
 */
export type ContinueResult =
  | { readonly ok: true; readonly success: boolean; readonly resumable: boolean; readonly runId?: string }
  | { readonly ok: false; readonly status: number; readonly error: string };

/** Where a desk Continue's new run is watched (`/run/<id>`), or `undefined` when the server named none. */
export const continuedRunPath = (runId: string | undefined): string | undefined =>
  runId !== undefined && runId !== "" ? `/run/${encodeURIComponent(runId)}` : undefined;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const realFetch: Fetch = (url, init) => fetch(url, init);

async function postContinue(url: string, body: ContinueBody, fetchFn: Fetch): Promise<ContinueResult> {
  try {
    const res = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as { error?: string; success?: boolean; resumable?: boolean; runId?: unknown };
    if (!res.ok) return { ok: false, status: res.status, error: json.error ?? `Server returned ${res.status}` };
    return { ok: true, success: json.success !== false, resumable: json.resumable === true, ...(typeof json.runId === "string" ? { runId: json.runId } : {}) };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/** A session's loop-stopped runs; `[]` on any failure (Continue is then simply not offered). */
export async function fetchChatResumable(sessionId: string, fetchFn: Fetch = realFetch): Promise<ResumableRunWire[]> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/resumable`);
    if (!res.ok) return [];
    return ((await res.json()) as { runs?: ResumableRunWire[] }).runs ?? [];
  } catch {
    return [];
  }
}

/** Continue a chat turn's loop-stopped run; the reply lands in the thread server side. Never throws. */
export function continueChatRun(sessionId: string, runId: string, body: ContinueBody, fetchFn: Fetch = realFetch): Promise<ContinueResult> {
  return postContinue(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/resume/${encodeURIComponent(runId)}`, body, fetchFn);
}

/**
 * Start Continue as a live turn (`POST .../resume/:runId/start`): the run goes on in the
 * background as the session's turn and answers at once, so the page attaches to it
 * (`chatStore.resumeActiveTurn`) and the thread fills in while the run works. Never throws.
 */
export async function startChatContinue(
  sessionId: string,
  runId: string,
  body: ContinueBody,
  fetchFn: Fetch = realFetch,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string }> {
  try {
    const url = `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/resume/${encodeURIComponent(runId)}/start`;
    const res = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) return { ok: false, status: res.status, error: json.error ?? `Server returned ${res.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Desk runs a loop guard stopped; `[]` on any failure. */
export async function fetchLoopStoppedRuns(fetchFn: Fetch = realFetch): Promise<LoopStoppedRunWire[]> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/loop-stopped-runs`);
    if (!res.ok) return [];
    return ((await res.json()) as { runs?: LoopStoppedRunWire[] }).runs ?? [];
  } catch {
    return [];
  }
}

/** Continue a loop-stopped desk run (same Cortex run; it starts and runs on). Never throws. */
export function continueDeskRun(runId: string, body: ContinueBody, fetchFn: Fetch = realFetch): Promise<ContinueResult> {
  return postContinue(`${CORTEX_SERVER_URL}/api/loop-stopped-runs/${encodeURIComponent(runId)}/resume`, body, fetchFn);
}
