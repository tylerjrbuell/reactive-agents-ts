import { subAgentResultForDisplay } from "@reactive-agents/tools";
import { compressToolResult, type CompressResult } from "../attend/tool-formatting.js";
import { compressShellObservation } from "./shell-observation.js";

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
  if (!isRecord(value)) return false;
  if (Array.isArray(value.results)) {
    return value.results.length > 0 && value.results.every(delegationChildFailed);
  }
  if (isRecord(value.result) && typeof value.result.subAgentName === "string") {
    return value.result.success === false;
  }
  return typeof value.subAgentName === "string" && value.success === false;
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
 * compressor; a rendered shell result is cut per stream
 * ({@link compressShellObservation}); any other result is `compressToolResult`.
 * Blank text of any length passes through: a preview header over it would hide
 * that the tool returned nothing.
 * A caller must apply `CompressResult.finish` to the text it shows.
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
  if (delegated !== undefined) return { content: delegated };
  if (content.trim() === "") return { content };
  return (
    compressShellObservation(raw, content, toolName, budget, previewItems, scratchpad) ??
    compressToolResult(content, toolName, budget, previewItems, scratchpad)
  );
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
const BOUNDABLE_CONTROL_TEXT_FIELDS: ReadonlySet<string> = new Set([
  "summary",
  "output",
  "stdout",
  "stderr",
  "tail",
  "task",
  "lastLine",
  "command",
]);

const isControlPayloadEntry = (v: unknown): boolean =>
  isRecord(v) &&
  typeof v.id === "string" &&
  typeof v.status === "string" &&
  (typeof v.childState === "string" ||
    typeof v.done === "boolean" ||
    typeof v.activeCount === "number" ||
    typeof v.elapsedMs === "number" ||
    typeof v.next === "string");

const isManageAgentsControlPayload = (raw: unknown): boolean => {
  if (Array.isArray(raw)) {
    return raw.length > 0 && raw.every(isControlPayloadEntry);
  }
  if (!isRecord(raw)) return false;
  if (
    typeof raw.childState === "string" &&
    (typeof raw.status === "string" ||
      typeof raw.activeCount === "number" ||
      Array.isArray(raw.running) ||
      typeof raw.next === "string")
  ) {
    return true;
  }
  if (
    raw.status === "running" &&
    (Array.isArray(raw.running) ||
      typeof raw.activeCount === "number" ||
      typeof raw.elapsedMs === "number" ||
      typeof raw.childId === "string" ||
      typeof raw.next === "string")
  ) {
    return true;
  }
  return (
    Array.isArray(raw.results) &&
    raw.results.length === 0 &&
    Array.isArray(raw.running) &&
    raw.running.length > 0
  );
};

const isManageProcessesControlPayload = (raw: unknown): boolean => {
  if (!isRecord(raw)) return false;
  if (
    Array.isArray(raw.processes) &&
    raw.processes.every((p) => isRecord(p) && typeof p.processId === "string" && typeof p.status === "string")
  ) {
    return true;
  }
  return typeof raw.processId === "string" && typeof raw.status === "string";
};

function clipAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastSpace = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "), slice.lastIndexOf("\t"));
  if (lastSpace > Math.floor(maxChars * 0.5)) {
    return slice.slice(0, lastSpace).trimEnd();
  }
  return slice;
}

function boundControlValue(value: unknown, maxFieldChars: number): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => boundControlValue(item, maxFieldChars));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (BOUNDABLE_CONTROL_TEXT_FIELDS.has(k) && typeof v === "string" && v.length > maxFieldChars) {
      out[k] = `${clipAtWordBoundary(v, maxFieldChars)}… [truncated: ${v.length} chars]`;
    } else if (Array.isArray(v) || isRecord(v)) {
      out[k] = boundControlValue(v, maxFieldChars);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Serialize `manage-agents` / `manage-processes` control payloads as valid JSON
 * so `compressToolResult` never truncates live status fields (`status`,
 * `childState`, `activeCount`, `elapsedMs`, `done`, `next`). When the payload
 * exceeds `cap`, only large free-text fields (`summary`, `output`, `tail`,
 * `task`, etc.) are bounded; control keys stay intact.
 */
function controlPayloadForDisplay(raw: unknown, cap: number): string {
  const sanitized = subAgentResultForDisplay(raw);
  const full = JSON.stringify(sanitized);
  if (full.length <= cap) return full;
  let fieldCap = Math.max(40, Math.floor(cap / 4));
  let rendered = JSON.stringify(boundControlValue(sanitized, fieldCap));
  while (rendered.length > cap && fieldCap > 24) {
    fieldCap = Math.max(24, Math.floor(fieldCap / 2));
    rendered = JSON.stringify(boundControlValue(sanitized, fieldCap));
  }
  return rendered;
}

export function delegationResultForDisplay(raw: unknown, cap: number): string | undefined {
  const batch = isRecord(raw) && Array.isArray(raw.results) && raw.results.length > 0 && raw.results.every(isChildResult);
  const wrappedChild = isRecord(raw) && isChildResult(raw.result) ? raw.result : undefined;
  if (!batch && !isChildResult(raw) && wrappedChild === undefined) {
    if (isManageAgentsControlPayload(raw) || isManageProcessesControlPayload(raw)) {
      return controlPayloadForDisplay(raw, cap);
    }
    return undefined;
  }
  if (isRecord(raw) && wrappedChild !== undefined) {
    const shown = subAgentResultForDisplay(wrappedChild);
    if (!isChildResult(shown)) return undefined;
    const clipped =
      shown.summary.length <= cap
        ? shown.summary
        : (() => {
            const head = clipAtWordBoundary(shown.summary, cap);
            return `${head}\n[truncated: showing ${head.length} of ${shown.summary.length} chars of this child's answer]`;
          })();
    const metaParts: string[] = [];
    if (typeof raw.id === "string" && raw.id.length > 0) metaParts.push(`id=${raw.id}`);
    if (typeof raw.status === "string" && raw.status.length > 0) metaParts.push(`status=${raw.status}`);
    if (typeof raw.continuedFrom === "string" && raw.continuedFrom.length > 0) {
      metaParts.push(`continuedFrom=${raw.continuedFrom}`);
    }
    const prefix =
      raw.continued === true || metaParts.length > 0
        ? `[manage-agents ${raw.continued === true ? "continue" : "handoff"}${metaParts.length > 0 ? `: ${metaParts.join(", ")}` : ""}]\n`
        : "";
    return `${prefix}${renderChildResult(shown, clipped)}`;
  }
  const shown = subAgentResultForDisplay(raw);
  const shownRecord = isRecord(shown) ? shown : {};
  // Stripping only removes ledger carriers, so every child still passes the guard.
  const children = (batch ? (Array.isArray(shownRecord.results) ? shownRecord.results : []) : [shown]).filter(isChildResult);
  const room = allot(children.map((c) => c.summary.length), cap);
  const rendered = children.map((c, i) =>
    renderChildResult(
      c,
      c.summary.length <= room[i]!
        ? c.summary
        : (() => {
            const head = clipAtWordBoundary(c.summary, room[i]!);
            return `${head}\n[truncated: showing ${head.length} of ${c.summary.length} chars of this child's answer]`;
          })(),
    ),
  );
  if (!batch) return rendered[0];
  const runningEntries = Array.isArray(shownRecord.running)
    ? shownRecord.running.filter(
        (entry): entry is { readonly id?: unknown; readonly name?: unknown; readonly status?: unknown } => isRecord(entry),
      )
    : [];
  const runningLine =
    runningEntries.length > 0
      ? `⏳ Still running (${runningEntries.length}): ${runningEntries
          .map((c) => {
            const name = typeof c.name === "string" ? c.name : "sub-agent";
            const id = typeof c.id === "string" ? `id: ${c.id}, ` : "";
            const status = typeof c.status === "string" ? c.status : "running";
            return `${name} (${id}status: ${status})`;
          })
          .join(", ")}`
      : undefined;
  const nextLine =
    runningEntries.length > 0 && typeof shownRecord.next === "string" && shownRecord.next.trim().length > 0
      ? shownRecord.next.trim()
      : undefined;
  return [
    typeof shownRecord.summary === "string" ? shownRecord.summary : undefined,
    ...rendered,
    runningLine,
    nextLine,
  ]
    .filter((s): s is string => s !== undefined)
    .join("\n\n");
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
