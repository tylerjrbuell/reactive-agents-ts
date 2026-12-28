/**
 * Unread bot run reports. The server raises `cortex.resource.changed` with resource
 * `notifications`, action `bot-run-report` and `detail { kind, botId, sessionId, runId, status,
 * source, name, delivery, ts }` when a reflex or worker finishes and its report lands in the bot's
 * Home Chat. There is no server unread counter, so the UI counts reports per Home Chat session
 * while that session is not open; opening it clears the count. Pure core + a small store.
 */
import { writable, type Readable } from "svelte/store";
import { agentMessageStatusLabel, type AgentMessageStatus } from "../agent-message-envelope.js";
import { parseResourceChangedMessage } from "../resource-sync.js";

/** One unread report as the sidebar chip shows it. */
export interface BotRunReport {
  readonly botId: string;
  readonly sessionId: string;
  readonly runId?: string;
  readonly status: AgentMessageStatus;
  readonly source: string;
  readonly name: string;
  readonly ts: number;
}

/** Unread state of one Home Chat session. */
export interface UnreadBotReports {
  readonly botId: string;
  readonly count: number;
  readonly last: BotRunReport;
}

/** Unread reports keyed by Home Chat session id. */
export type UnreadBotReportsState = Readonly<Record<string, UnreadBotReports>>;

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function statusOfDetail(status: string | undefined): AgentMessageStatus {
  const s = (status ?? "").toLowerCase();
  if (/(fail|error|abort|stop|cancel)/.test(s)) return "failed";
  if (/(complet|success|done)/.test(s)) return "completed";
  return "status";
}

/** Read a `notifications` / `bot-run-report` frame; `null` for anything else or a frame with no session. */
export function botRunReportOfFrame(raw: unknown): BotRunReport | null {
  const ev = parseResourceChangedMessage(raw);
  if (!ev || ev.resource !== "notifications" || ev.action !== "bot-run-report") return null;
  const d = ev.detail ?? {};
  const sessionId = str(d.sessionId) ?? ev.id;
  const botId = str(d.botId) ?? ev.id;
  if (!sessionId || !botId) return null;
  const runId = str(d.runId);
  return {
    botId,
    sessionId,
    ...(runId ? { runId } : {}),
    status: statusOfDetail(str(d.status)),
    source: str(d.source) ?? "reflex",
    name: str(d.name) ?? "",
    ts: typeof d.ts === "number" ? d.ts : ev.ts,
  };
}

/** Count `report` unless its session is the open one. */
export function countReport(state: UnreadBotReportsState, report: BotRunReport, openSessionId: string | null | undefined): UnreadBotReportsState {
  if (openSessionId && openSessionId === report.sessionId) return state;
  const prev = state[report.sessionId];
  return { ...state, [report.sessionId]: { botId: report.botId, count: (prev?.count ?? 0) + 1, last: report } };
}

/** Clear one session's count (the user opened it). */
export function clearSession(state: UnreadBotReportsState, sessionId: string | null | undefined): UnreadBotReportsState {
  if (!sessionId || state[sessionId] === undefined) return state;
  const { [sessionId]: _gone, ...rest } = state;
  return rest;
}

/** Total unread reports of one bot across its sessions. */
export function unreadForBot(state: UnreadBotReportsState, botId: string): UnreadBotReports | null {
  const rows = Object.values(state).filter((r) => r.botId === botId);
  if (rows.length === 0) return null;
  const count = rows.reduce((n, r) => n + r.count, 0);
  const last = rows.map((r) => r.last).sort((a, b) => b.ts - a.ts)[0]!;
  return { botId, count, last };
}

/** Chip text, e.g. `2 reports` or `1 failed report`. */
export function unreadChipLabel(unread: UnreadBotReports): string {
  const noun = unread.count === 1 ? "report" : "reports";
  return unread.count === 1 && unread.last.status === "failed"
    ? `1 ${agentMessageStatusLabel("failed").toLowerCase()} ${noun}`
    : `${unread.count} ${noun}`;
}

const state = writable<UnreadBotReportsState>({});

/** Unread bot run reports per Home Chat session id. */
export const unreadBotReports: Readable<UnreadBotReportsState> = { subscribe: state.subscribe };

/** Count the report in a raw WS frame (when it is one) unless its session is open. */
export function recordBotRunReportFrame(raw: unknown, openSessionId: string | null | undefined): void {
  const report = botRunReportOfFrame(raw);
  if (report) state.update((s) => countReport(s, report, openSessionId));
}

/** Clear a session's unread count. */
export function markBotSessionRead(sessionId: string | null | undefined): void {
  state.update((s) => clearSession(s, sessionId));
}
