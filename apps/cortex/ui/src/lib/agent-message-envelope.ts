/**
 * The one parser for `<agent_message ...>` envelopes: the durable user turns the server delivers
 * into a Bot's Home Chat when a reflex fires, a worker reports back, a peer bot writes, or a run
 * hands off (`WakeupBoundary`). Chat bubbles, the Paused banner, sidebar / session previews and
 * notification chips all read an envelope through `parseAgentMessageEnvelope` /
 * `previewLabelForAgentMessage`, so raw XML never reaches the DOM.
 *
 * Tolerant by design: previews are truncated by callers (`<agent_message messageId="reflex_fire…`),
 * so a missing `>` / closing tag / half attribute still yields a clean label, never an exception.
 */

/** Who wrote the envelope. */
export type AgentMessageSource = "reflex" | "worker" | "peer" | "system";

/** The one truthful status an envelope card shows. */
export type AgentMessageStatus = "completed" | "failed" | "handoff" | "question" | "status";

/** Envelope attributes the server stamps (`WakeupBoundary`); every field may be absent on a partial envelope. */
export interface AgentMessageMeta {
  readonly messageId?: string;
  readonly senderId?: string;
  readonly recipientId?: string;
  readonly origin?: string;
  readonly correlationId?: string;
  readonly hopCount?: string;
  readonly trust?: string;
  readonly kind?: string;
}

/** One parsed envelope. */
export interface AgentMessageEnvelope {
  readonly source: AgentMessageSource;
  /** `Reflex "Check"`, `From Planner`, `Worker Researcher` or `Agent message`. */
  readonly sourceLabel: string;
  readonly status: AgentMessageStatus;
  /** Markdown body without the status header line. Empty for a truncated envelope. */
  readonly body: string;
  /** Run the message reports on, when the body or attributes name one. */
  readonly runId?: string;
  /** Worker id (workers) or bot id (peers) of the sender when known; opens that worker's chat. */
  readonly workerId?: string;
  /** True when the open tag, closing tag or body was cut off. */
  readonly partial: boolean;
  readonly meta: AgentMessageMeta;
}

/** Attributes and body of one fence (the low-level view `parsePeerMessageTurn` builds on). */
export interface AgentMessageFence {
  readonly attrs: Readonly<Record<string, string>>;
  readonly body: string;
  readonly partial: boolean;
}

const OPEN_RE = /^<agent_message\b/i;
const CLOSE_RE = /\s*<\/agent_message>\s*$/i;
const PARTIAL_CLOSE_RE = /\s*<\/?(?:a(?:g(?:e(?:n(?:t(?:_(?:m(?:e(?:s(?:s(?:a(?:g(?:e)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;
const ATTR_RE = /([a-zA-Z0-9_]+)="([^"]*)"/g;
const REFLEX_HEADER_RE = /^\[Reflex\s+"([^"]*)"\s*·\s*([^\]]*)\]\s*(?:\n|$)/i;
const WORKER_HEADER_RE = /^\[Worker (report|question):\s+(.+?)\s+\(([^)]+)\)\s+·\s+([^\]]*)\]\s*(?:\n|$)/i;
const PEER_HEADER_RE = /^\[Peer (question|handoff|status|reply) from\s+(.+?)\s+\(([^)]+)\)\s+·\s+([^\]]*)\]\s*(?:\n|$)/i;
const RUN_ID_PATTERNS: readonly RegExp[] = [
  /\bruns?\.get\b[^\n]*?\b(?:runId|id)["']?\s*[:=]\s*["'`]?([A-Za-z0-9_.:-]{3,})/i,
  /\bruns?\.get\(\s*["'`]([A-Za-z0-9_.:-]{3,})["'`]/i,
  /\brun\s*id\b["'`]?\s*[:=]?\s*["'`]?([A-Za-z0-9_.:-]{3,})/i,
  /\brunId["']?\s*[:=]\s*["'`]?([A-Za-z0-9_.:-]{3,})/i,
  /\brun\s*[:=]\s*["'`]?([A-Za-z0-9_.:-]{3,})/i,
];

function unescapeAttr(val: string): string {
  return val.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Parse a possibly truncated fence. `null` for text that does not open with `<agent_message`. */
export function parseAgentMessageFence(content: string): AgentMessageFence | null {
  const text = content.trim();
  if (!OPEN_RE.test(text)) return null;
  const gt = text.indexOf(">");
  const head = gt === -1 ? text : text.slice(0, gt);
  const attrs: Record<string, string> = {};
  for (const m of head.matchAll(ATTR_RE)) {
    if (m[1]) attrs[m[1]] = unescapeAttr(m[2] ?? "");
  }
  if (gt === -1) {
    const cut = /([a-zA-Z0-9_]+)="([^"]*)$/.exec(head);
    if (cut?.[1] && cut[2]) attrs[cut[1]] = unescapeAttr(cut[2]);
    return { attrs, body: "", partial: true };
  }
  let body = text.slice(gt + 1).replace(/^\s*\n/, "");
  const closed = CLOSE_RE.test(body);
  body = body.replace(closed ? CLOSE_RE : PARTIAL_CLOSE_RE, "");
  return { attrs, body: body.trim(), partial: !closed };
}

function runIdOf(attrs: Readonly<Record<string, string>>, body: string): string | undefined {
  const fromAttr = attrs.runId?.trim();
  if (fromAttr) return fromAttr;
  for (const re of RUN_ID_PATTERNS) {
    const hit = re.exec(body)?.[1];
    if (hit) return hit.replace(/[.,;:)]+$/, "");
  }
  return undefined;
}

function metaOf(attrs: Readonly<Record<string, string>>): AgentMessageMeta {
  const pick = (k: string): { [key: string]: string } => (attrs[k] ? { [k]: attrs[k] } : {});
  return {
    ...pick("messageId"),
    ...pick("senderId"),
    ...pick("recipientId"),
    ...pick("origin"),
    ...pick("correlationId"),
    ...pick("hopCount"),
    ...pick("trust"),
    ...pick("kind"),
  };
}

function statusOfWord(word: string): AgentMessageStatus {
  const w = word.trim().toLowerCase();
  if (/(fail|error|abort|cancel|stopp)/.test(w)) return "failed";
  if (/(complet|success|done|finish)/.test(w)) return "completed";
  if (w.includes("question")) return "question";
  if (w.includes("handoff")) return "handoff";
  return "status";
}

/** Outcome the body itself states (`Alert:` / `FAILED` / `· failed`, `completed (` / `· completed`), when it states one. */
function outcomeOfBody(body: string): "failed" | "completed" | undefined {
  if (/^\s*Alert:/.test(body) || /\bFAILED\b/.test(body) || /·\s*failed\b/i.test(body)) return "failed";
  if (/\bcompleted \(/i.test(body) || /·\s*completed\b/i.test(body)) return "completed";
  return undefined;
}

function statusOfKind(kind: string | undefined): AgentMessageStatus {
  return kind === "question" ? "question" : kind === "status" ? "status" : "handoff";
}

const REPORT_TEXT_RE = /^(Alert:\s*)?([^"\n]{1,40}?)\s*"([^"\n]{1,120})"\s+(FAILED|completed|COMPLETED|failed)\b/;
const REPORT_HINT_LINE_RE = /^.*\bop\s*:\s*["']runs?\.get["'].*$/gim;

/**
 * The delivered report as plain text (an assistant turn, no fence): `Alert: <label> "name" FAILED
 * [terminatedBy]…` or `<label> "name" completed (…)`, ending with the `runs.get` hint. Requires the
 * hint so ordinary prose is never taken for a report.
 */
function parseRunReportText(text: string): AgentMessageEnvelope | null {
  const t = text.trim();
  const m = REPORT_TEXT_RE.exec(t);
  if (!m || !/\bruns?\.get\b/i.test(t)) return null;
  const label = (m[2] ?? "").trim();
  const name = (m[3] ?? "").trim();
  const failed = Boolean(m[1]) || /^failed$/i.test(m[4] ?? "");
  const source: AgentMessageSource = /reflex/i.test(label) ? "reflex" : /worker/i.test(label) ? "worker" : "system";
  const runId = runIdOf({}, t);
  const body = t.replace(REPORT_HINT_LINE_RE, "").trim();
  return {
    source,
    sourceLabel: source === "system" ? `${label || "Agent"} "${name}"` : `${source === "reflex" ? "Reflex" : "Worker"} "${name}"`,
    status: failed ? "failed" : "completed",
    body,
    ...(runId ? { runId } : {}),
    partial: false,
    meta: {},
  };
}

/**
 * Parse an `<agent_message>` envelope into one view model. `null` for ordinary text.
 * Never throws; truncated input is reported through `partial`.
 */
export function parseAgentMessageEnvelope(text: string): AgentMessageEnvelope | null {
  const fence = parseAgentMessageFence(text);
  if (!fence) return parseRunReportText(text);
  const { attrs, partial } = fence;
  const meta = metaOf(attrs);
  const origin = attrs.origin ?? "";
  const messageId = attrs.messageId ?? "";
  const body = fence.body;

  const reflex = REFLEX_HEADER_RE.exec(body);
  const worker = WORKER_HEADER_RE.exec(body);
  const peer = PEER_HEADER_RE.exec(body);

  if (reflex || (!worker && !peer && (/reflex/i.test(origin) || /^reflex[_-]/i.test(messageId)))) {
    const name = reflex?.[1]?.trim();
    const rest = reflex ? body.slice(reflex[0].length).trim() : body;
    const runId = runIdOf(attrs, body);
    return {
      source: "reflex",
      sourceLabel: name ? `Reflex "${name}"` : "Reflex",
      status: reflex ? statusOfWord(reflex[2] ?? "") : (outcomeOfBody(body) ?? statusOfKind(attrs.kind)),
      body: rest,
      ...(runId ? { runId } : {}),
      partial,
      meta,
    };
  }

  if (worker || origin.startsWith("cortex:bot-worker:")) {
    const slug = origin.slice("cortex:bot-worker:".length).trim();
    const name = worker?.[2]?.trim() || slug || attrs.senderId || "worker";
    const isQuestion = worker?.[1]?.toLowerCase() === "question" || attrs.kind === "question";
    const rest = worker ? body.slice(worker[0].length).trim() : body;
    const status = worker ? statusOfWord(worker[4] ?? "") : isQuestion ? "question" : (outcomeOfBody(body) ?? "handoff");
    const runId = runIdOf(attrs, body);
    const workerId = attrs.senderId?.trim();
    return {
      source: "worker",
      sourceLabel: `Worker ${name}`,
      status: isQuestion ? "question" : status,
      body: rest,
      ...(runId ? { runId } : {}),
      ...(workerId ? { workerId } : {}),
      partial,
      meta,
    };
  }

  if (peer || origin.startsWith("cortex:peer-bot:")) {
    const id = attrs.senderId?.trim() || origin.slice("cortex:peer-bot:".length).trim();
    const name = peer?.[2]?.trim() || id || "peer";
    const headerKind = peer?.[1]?.toLowerCase();
    const status = headerKind === "reply" ? "handoff" : statusOfKind(headerKind ?? attrs.kind);
    const rest = peer ? body.slice(peer[0].length).trim() : body;
    const runId = runIdOf(attrs, body);
    return {
      source: "peer",
      sourceLabel: `From ${name}`,
      status,
      body: rest,
      ...(runId ? { runId } : {}),
      ...(id ? { workerId: id } : {}),
      partial,
      meta,
    };
  }

  const runId = runIdOf(attrs, body);
  return {
    source: "system",
    sourceLabel: "Agent message",
    status: outcomeOfBody(body) ?? statusOfKind(attrs.kind),
    body,
    ...(runId ? { runId } : {}),
    partial,
    meta,
  };
}

/** Human word for a status pill. */
export function agentMessageStatusLabel(status: AgentMessageStatus): string {
  switch (status) {
    case "completed": return "Completed";
    case "failed": return "Failed";
    case "handoff": return "Handoff";
    case "question": return "Question";
    case "status": return "Update";
  }
}

const PREVIEW_MAX = 90;

/**
 * One-line label for banners, sidebar rows and chips. Text that is not an envelope comes back
 * unchanged; an envelope (even truncated mid-tag) becomes `Reflex "Check" · Failed — first line`.
 */
export function previewLabelForAgentMessage(text: string): string {
  const env = parseAgentMessageEnvelope(text);
  if (!env) return text;
  const head = env.partial && env.body === "" ? env.sourceLabel : `${env.sourceLabel} · ${agentMessageStatusLabel(env.status)}`;
  const first = env.body.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("<"));
  if (!first) return head;
  const clipped = first.length > PREVIEW_MAX ? `${first.slice(0, PREVIEW_MAX - 1)}…` : first;
  return `${head} — ${clipped}`;
}

/** True when `text` opens an `<agent_message` envelope (complete or truncated). */
export function isAgentMessageText(text: string): boolean {
  return OPEN_RE.test(text.trim());
}
