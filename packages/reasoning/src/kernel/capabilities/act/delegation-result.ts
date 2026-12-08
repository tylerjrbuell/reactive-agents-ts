import { subAgentResultForDisplay } from "@reactive-agents/tools";
import { compressToolResult, type CompressResult } from "../attend/tool-formatting.js";

/**
 * True when a delegation result says its child run failed: a `SubAgentResult`
 * (`subAgentName` + `success: false`), or a batch (`results`) in which every
 * child failed. The delegation call itself completed, so the tool service
 * reports success; without this check a failed child satisfied the required
 * delegation and the run shipped as a verified success (GH #301). Keyed on the
 * payload shape (never a tool name); a batch with any succeeded child stays a
 * success, its failed children reach the parent through the child envelopes.
 */
export function delegationChildFailed(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const payload = value as { subAgentName?: unknown; success?: unknown; results?: unknown };
  if (Array.isArray(payload.results)) {
    return payload.results.length > 0 && payload.results.every(delegationChildFailed);
  }
  return typeof payload.subAgentName === "string" && payload.success === false;
}

/** Rough chars-per-token ratio used to turn a token window into a char budget. */
const CHARS_PER_TOKEN = 4;
/** Share of the context window one delegated result may fill. */
const DELEGATION_WINDOW_SHARE = 0.25;
/** Window assumed when the profile carries none (the tier profiles' 32K floor). */
const DEFAULT_WINDOW_TOKENS = 32_768;

/**
 * Char cap for one delegation observation: a quarter of the context window,
 * never below the ordinary per-result budget. A delegated result is the
 * product of the delegation, so the per-result preview budget (600-1200 chars)
 * is the wrong ceiling for it.
 */
export function delegationResultBudget(budget: number, windowTokens?: number): number {
  const window = windowTokens !== undefined && windowTokens > 0 ? windowTokens : DEFAULT_WINDOW_TOKENS;
  return Math.max(budget, Math.floor(window * CHARS_PER_TOKEN * DELEGATION_WINDOW_SHARE));
}

/**
 * The act-time compression step for one tool result: a delegation payload
 * (`raw`) goes through {@link delegationResultForDisplay}, never the preview
 * compressor; any other result is `compressToolResult` exactly as before.
 */
export function compressOrDelegation(
  raw: unknown,
  content: string,
  toolName: string,
  budget: number,
  previewItems: number,
  scratchpad: ReadonlyMap<string, string> | undefined,
  windowTokens?: number,
): CompressResult {
  const delegated = delegationResultForDisplay(raw, delegationResultBudget(budget, windowTokens));
  return delegated !== undefined ? { content: delegated } : compressToolResult(content, toolName, budget, previewItems, scratchpad);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A single child result: `subAgentName` plus a string `summary` (the child's final answer). */
const isChildResult = (v: unknown): v is Record<string, unknown> & { summary: string } =>
  isRecord(v) && typeof v.subAgentName === "string" && typeof v.summary === "string";

/** Per-child allotments: shorter answers keep their length, the slack goes to longer ones. */
function allot(lengths: readonly number[], cap: number): number[] {
  const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
  const out = new Array<number>(lengths.length).fill(0);
  let remaining = cap;
  order.forEach(({ len, i }, k) => {
    const share = Math.floor(remaining / (order.length - k));
    out[i] = Math.min(len, share);
    remaining -= out[i]!;
  });
  return out;
}

/**
 * The text of a delegation observation (a single child result, or a batch
 * `{ results, summary }`), keyed on payload shape and never a tool name; or
 * `undefined` for any other payload, which then compresses as usual.
 *
 * Each child's final answer arrives whole while all answers fit `cap`. Past
 * it, each answer is shortened to its allotment with an explicit marker that
 * states how much was shown. `cap` bounds the answer text; the one-line
 * header per child is not counted. The child ledger carriers are stripped
 * (`subAgentResultForDisplay`), as for every delegation observation.
 */
export function delegationResultForDisplay(raw: unknown, cap: number): string | undefined {
  const batch = isRecord(raw) && Array.isArray(raw.results) && raw.results.length > 0 && raw.results.every(isChildResult);
  if (!batch && !isChildResult(raw)) return undefined;
  const shown = subAgentResultForDisplay(raw) as Record<string, unknown>;
  const children = (batch ? shown.results : [shown]) as Array<Record<string, unknown> & { summary: string }>;
  const room = allot(children.map((c) => c.summary.length), cap);
  const rendered = children.map((c, i) =>
    renderChildResult(
      c,
      c.summary.length <= room[i]!
        ? c.summary
        : `${c.summary.slice(0, room[i])}\n[truncated: showing ${room[i]} of ${c.summary.length} chars of this child's answer]`,
    ),
  );
  if (!batch) return rendered[0];
  return [typeof shown.summary === "string" ? shown.summary : undefined, ...rendered].filter((s) => s !== undefined).join("\n\n");
}

/**
 * One child result as the parent reads it: `✓|✗ Sub-agent "<name>" (<steps>, <tokens>):`
 * then the answer text. The one rendering for a delegation result; the
 * observation normalizer and the display path both call it.
 */
export function renderChildResult(child: Record<string, unknown>, answer: string): string {
  const icon = child.success ? "✓" : "✗";
  const steps = typeof child.stepsCompleted === "number" ? `${child.stepsCompleted} steps` : "";
  const toks = typeof child.tokensUsed === "number" && child.tokensUsed > 0 ? `${child.tokensUsed} tok` : "";
  const meta = [steps, toks].filter(Boolean).join(", ");
  return `${icon} Sub-agent "${String(child.subAgentName)}"${meta ? ` (${meta})` : ""}:\n${answer}`;
}
