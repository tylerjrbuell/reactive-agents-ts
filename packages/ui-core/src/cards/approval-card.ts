/**
 * Headless rules of an approval card: the human-in-the-loop prompt an agent app shows when a run
 * is paused on an approval gate (a tool call that needs a person's yes or no). What the card
 * needs to show (the gated call and its parameters), which controls it offers in which state,
 * and how a Dismiss is read. No DOM, no framework, no request: the host performs the decision.
 *
 * Two kinds of "Dismiss" exist and must not be confused. A HIDE only takes the card off the
 * screen: the approval stays pending and reachable elsewhere (a run header, a "waiting on you"
 * list). A DISMISS is a decision the host sends to the server. {@link cardDismissKind} reads
 * which one a host wired.
 */

import type {
  ApprovalGrantOption,
  PauseReasonKindWire,
  PendingApprovalBatchWire,
} from "./trust-approval.js";

/** The gated call an approval card is about. Matches the stream's `ApprovalRequested` event. */
export interface ApprovalRequest {
  readonly runId: string;
  /** Identifies this request: parallel sub-agents share `runId`, and an answer targets one `gateId`. */
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  /** The sub-agent asking (its name), when the gated call runs inside one. */
  readonly subAgent?: string;
  /** Structured reason why this call paused for human approval. */
  readonly pauseReasonKind?: PauseReasonKindWire;
  /** Classified tool effect (`read`, `write`, `destructive`, `unknown`), when known. */
  readonly effect?: string;
  /** Human-readable explanation of why approval is required. */
  readonly reason?: string;
  /** Grouped batch of gated calls paused within the same iteration. */
  readonly batch?: PendingApprovalBatchWire;
  /** Expired grant id when `pauseReasonKind === "grant-expired"`. */
  readonly expiredGrantId?: string;
  /** Calls already consumed on `expiredGrantId`. */
  readonly callsUsed?: number;
  /** Maximum calls configured on `expiredGrantId`. */
  readonly maxCalls?: number;
  /** Optional summary of a matched grant or provenance badge. */
  readonly matchedGrantSummary?: string;
  /** Optional `answer-for-me` judge escalation rationale. */
  readonly judgeRationale?: string;
  /** Optional server-computed TrustGrant suggestions (takes precedence over offline UI heuristics). */
  readonly suggestedGrants?: readonly ApprovalGrantOption[];
}

/** What a person can decide on an approval gate. */
export type ApprovalDecision = "approve" | "deny";

/** Text transform applied to every parameter value before it is shown (secret masking). */
export type ParamMask = (text: string) => string;

/** Longest one-line parameter value; longer values are clipped with an ellipsis. */
export const MAX_ARG_CHARS = 160;

/** Most characters of the full parameter text shown when a card is expanded (a file body can be huge). */
export const MAX_FULL_ARG_CHARS = 20_000;

const identity: ParamMask = (text) => text;

/**
 * One `key: value` row per top-level argument, values clipped so a long file body stays one line.
 * Pass `mask` to redact credential-shaped text; the default shows values as they are.
 */
export function approvalArgRows(args: unknown, mask: ParamMask = identity): { key: string; value: string }[] {
  const clip = (s: string) => (s.length > MAX_ARG_CHARS ? `${s.slice(0, MAX_ARG_CHARS)}…` : s);
  const show = (v: unknown): string => {
    if (typeof v === "string") return clip(mask(v.replace(/\s+/g, " ")));
    try {
      return clip(mask(JSON.stringify(v) ?? String(v)));
    } catch {
      return clip(mask(String(v)));
    }
  };
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    return Object.entries(args as Record<string, unknown>).map(([key, value]) => ({ key, value: show(value) }));
  }
  return args === null || args === undefined ? [] : [{ key: "args", value: show(args) }];
}

/**
 * The full parameters of a gated call as readable text: pretty JSON (a plain string stays as it
 * is), masked, capped at {@link MAX_FULL_ARG_CHARS}. `""` when the call has none. The one-line
 * rows clip long values; this is what an expander shows.
 */
export function approvalFullArgs(args: unknown, mask: ParamMask = identity): string {
  if (args === null || args === undefined) return "";
  let text: string;
  if (typeof args === "string") text = args;
  else {
    try {
      text = JSON.stringify(args, null, 2) ?? String(args);
    } catch {
      text = String(args);
    }
  }
  const safe = mask(text);
  return safe.length > MAX_FULL_ARG_CHARS ? `${safe.slice(0, MAX_FULL_ARG_CHARS)}\n… (cut at ${MAX_FULL_ARG_CHARS} characters)` : safe;
}

/** True when the one-line rows lose something the full text shows (a clipped or multi-line value, or a nested one). */
export function approvalArgsNeedDetail(args: unknown): boolean {
  if (args === null || args === undefined) return false;
  const values = typeof args === "object" && !Array.isArray(args) ? Object.values(args as Record<string, unknown>) : [args];
  return values.some((v) => (typeof v === "string" ? v.length > MAX_ARG_CHARS || v.includes("\n") : v !== null && typeof v === "object"));
}

/** The key a card is tracked under: one gate of one run. */
export const approvalCardKey = (a: { readonly runId: string; readonly gateId: string }): string => `${a.runId}|${a.gateId}`;

/** `hidden` with `key` added; the same set when it was already there. Hosts keep the set in their own store. */
export function hideCardKey(hidden: ReadonlySet<string>, key: string): ReadonlySet<string> {
  return hidden.has(key) ? hidden : new Set([...hidden, key]);
}

/** What a card shows for its controls: the decision is on its way, the deny-reason row is open, or the plain buttons. */
export type CardMode = "busy" | "deny-reason" | "decide";

/**
 * The controls an approval card offers. `busy` (a decision, or a Dismiss decision, on its way)
 * wins; `denying` opens the reason row.
 */
export function approvalCardMode(state: { readonly busy?: ApprovalDecision | "dismiss" | undefined; readonly denying?: boolean }): CardMode {
  if (state.busy !== undefined) return "busy";
  return state.denying === true ? "deny-reason" : "decide";
}

/** The reason to send with a denial: trimmed, `undefined` when blank. */
export const denyReasonOf = (text: string): string | undefined => (text.trim() === "" ? undefined : text.trim());

/**
 * What the card's Dismiss button does, from the callbacks the host passed: `"dismiss"` when the
 * host sends a Dismiss decision (it wins, and the card shows the host's busy state), `"hide"`
 * when it only takes the card off the screen, `undefined` for no button.
 */
export function cardDismissKind(wired: { readonly onHide?: unknown; readonly onDismiss?: unknown }): "dismiss" | "hide" | undefined {
  if (wired.onDismiss !== undefined) return "dismiss";
  return wired.onHide !== undefined ? "hide" : undefined;
}
