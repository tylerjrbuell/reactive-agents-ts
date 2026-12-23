/**
 * Pure UI helpers for reactive Bot Worker suspend & wake indicators (Item 212).
 *
 * - Parses `WakeupBoundary` (`<agent_message ...>`) turns delivered into a parent
 *   Bot's Home Chat so `ChatUserTurn.svelte` renders a crisp clickable
 *   `Worker reported: <workerName>` badge and clean summary text.
 * - Formats low-profile `Waiting on <worker>` / `Waiting on N workers` labels for
 *   `BotWorkspaceHeader.svelte` and `FloatingRunningPill.svelte`.
 */

/** Active registered WaitService entry mirrored from `GET /api/autonomics`. */
export interface ActiveWorkerWait {
  readonly workerId: string;
  readonly workerName: string;
  readonly workerSlug: string;
  readonly waitId: string;
  readonly eventName: string;
  readonly createdAt: number;
  readonly deadlineAt: number;
}

/** Parsed badge metadata for a reactive worker-wake turn in parent Bot Home Chat. */
export interface WorkerWakeBadgeInfo {
  readonly workerId: string;
  readonly workerName: string;
  readonly workerSlug: string;
  readonly kind: "handoff" | "question";
  readonly status: "completed" | "failed" | "question";
  readonly summary: string;
}

const AGENT_MESSAGE_RE = /^<agent_message\s+([^>]+)>\s*\n([\s\S]*?)\n<\/agent_message>$/;
const ATTR_RE = /([a-zA-Z0-9_]+)="([^"]*)"/g;
const WORKER_HEADER_RE = /^\[Worker (report|question):\s+(.+?)\s+\(([^)]+)\)\s+·\s+(completed|failed|question)\]\s*(?:\n|$)/;

function unescapeAttr(val: string): string {
  return val
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Attributes and body of one `WakeupBoundary` `<agent_message ...>` fence. */
export interface AgentMessageFence {
  readonly attrs: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Parse a fenced `<agent_message ...>` user turn. Returns `null` for ordinary user messages. */
export function parseAgentMessageFence(content: string): AgentMessageFence | null {
  const match = AGENT_MESSAGE_RE.exec(content.trim());
  if (!match) return null;
  const attrs: Record<string, string> = {};
  for (const m of (match[1] ?? "").matchAll(ATTR_RE)) {
    const key = m[1];
    if (key) attrs[key] = unescapeAttr(m[2] ?? "");
  }
  return { attrs, body: (match[2] ?? "").trim() };
}

/**
 * Parse a `WakeupBoundary`-fenced worker report or question turn into badge
 * metadata and clean summary text. Returns `null` for ordinary user messages.
 */
export function parseWorkerWakeTurn(content: string): WorkerWakeBadgeInfo | null {
  const fence = parseAgentMessageFence(content);
  if (!fence) return null;
  const { attrs, body } = fence;

  const origin = attrs.origin ?? "";
  if (!origin.startsWith("cortex:bot-worker:")) return null;

  const workerId = attrs.senderId?.trim();
  if (!workerId) return null;

  const originSlug = origin.slice("cortex:bot-worker:".length).trim() || workerId;
  const kind: "handoff" | "question" = attrs.kind === "question" ? "question" : "handoff";

  const headerMatch = WORKER_HEADER_RE.exec(body);
  if (headerMatch) {
    const workerName = headerMatch[2]?.trim() || originSlug;
    const workerSlug = headerMatch[3]?.trim() || originSlug;
    const status = (headerMatch[4] as "completed" | "failed" | "question") ?? (kind === "question" ? "question" : "completed");
    const summary = body.slice(headerMatch[0].length).trim() || body;
    return { workerId, workerName, workerSlug, kind, status, summary };
  }

  return {
    workerId,
    workerName: originSlug,
    workerSlug: originSlug,
    kind,
    status: kind === "question" ? "question" : "completed",
    summary: body,
  };
}

/**
 * Format a compact, low-profile label for active registered worker waits:
 * - `0` -> `""`
 * - `1` -> `"Waiting on <workerName>"`
 * - `N` -> `"Waiting on N workers"`
 */
export function formatWaitingWorkersLabel(waits: readonly ActiveWorkerWait[]): string {
  if (waits.length === 0) return "";
  if (waits.length === 1) {
    const first = waits[0]!;
    return `Waiting on ${first.workerName || first.workerSlug}`;
  }
  return `Waiting on ${waits.length} workers`;
}
