import type { ToolCallFailureKind } from "@reactive-agents/core";
import type { RunLedgerEntryShape } from "../../types.js";

const SPILL_HANDLE_RE = /\b(_tool_result_\d+|res_[0-9a-f]{8,})\b/g;
const SPILL_HANDLE_SINGLE_RE = /\b(_tool_result_\d+|res_[0-9a-f]{8,})\b/;
const TRUNCATED_PREVIEW_MARKER_RE =
  /truncated preview|compressed preview|preview only|chars elided|\[STORED:|full output stored|full result stored/i;
const COMPLETE_PREVIEW_MARKER_RE =
  /complete preview|✓ Preview is complete|All \d+ items:|full content (?:kept )?inline|not truncated/i;
const RAX_OBS_PATH_RE = /\.rax\/runs\/[^\s\])"';,]+\/obs\/[^\s\])"';,]+/g;
const RAX_OBS_PATH_TEST_RE = /\.rax\/runs\/[^\s\])"';,]+\/obs\/[^\s\])"';,]+/;
const SPILLED_TO_DISK_RE = /\[SPILLED_TO_DISK:([^\]]+)\]/g;
const SPILLED_TO_DISK_TEST_RE = /\[SPILLED_TO_DISK:([^\]]+)\]/;
const RECALL_UNAVAILABLE_RE =
  /not\s+(?:found|available|registered)|unknown\s+tool|recall\s+(?:is\s+)?unavailable|no\s+recall\s+tool/i;

type ToolCallItem = {
  readonly name: string;
  readonly ok: boolean;
  readonly target?: string;
  readonly empty?: true;
  readonly failureKind?: ToolCallFailureKind;
};

interface InvocationInfo {
  readonly toolName: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly sourceKey: string;
}

interface SpillRecord {
  readonly idx: number;
  readonly iteration?: number;
  readonly toolCallId?: string;
  readonly sourceKey?: string;
  readonly refs: string[];
  hasDiskPath: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isShellTool = (name: string): boolean =>
  name === "shell-execute" || name.endsWith("/shell-execute");

const isRecallTool = (name: string): boolean =>
  name === "recall" || name.endsWith("/recall");

const isFileReadTool = (name: string): boolean =>
  name === "file-read" || name.endsWith("/file-read");

const isSpillInspectionTool = (name: string): boolean =>
  isRecallTool(name) || isFileReadTool(name) || isShellTool(name);

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function makeSourceKey(toolName: string, args: Readonly<Record<string, unknown>> | undefined): string {
  return args !== undefined ? `${toolName}::${stableStringify(args)}` : toolName;
}

function parseTargetEntries(target: string | undefined): Record<string, unknown> | undefined {
  if (typeof target !== "string" || target.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(target);
    if (Array.isArray(parsed)) {
      const out: Record<string, unknown> = {};
      for (const pair of parsed) {
        if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string") {
          out[pair[0]] = pair[1];
        }
      }
      return out;
    }
    if (isRecord(parsed)) return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

function extractPreviewSpillRefs(preview: string): { readonly refs: readonly string[]; readonly hasDiskPath: boolean } {
  const hasDisk = SPILLED_TO_DISK_TEST_RE.test(preview) || RAX_OBS_PATH_TEST_RE.test(preview);
  if (!hasDisk && COMPLETE_PREVIEW_MARKER_RE.test(preview)) {
    return { refs: [], hasDiskPath: false };
  }

  const refs: string[] = [];
  const add = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !refs.includes(trimmed)) refs.push(trimmed);
  };

  for (const m of preview.matchAll(SPILLED_TO_DISK_RE)) {
    if (m[1] !== undefined) add(m[1]);
  }
  for (const m of preview.matchAll(RAX_OBS_PATH_RE)) {
    if (m[0] !== undefined) add(m[0]);
  }
  if (TRUNCATED_PREVIEW_MARKER_RE.test(preview)) {
    for (const m of preview.matchAll(SPILL_HANDLE_RE)) {
      if (m[1] !== undefined) add(m[1]);
    }
  }

  return { refs, hasDiskPath: hasDisk };
}

function refAliases(ref: string): readonly string[] {
  const aliases = [ref];
  if (RAX_OBS_PATH_TEST_RE.test(ref)) {
    const handle = SPILL_HANDLE_SINGLE_RE.exec(ref)?.[1];
    if (handle !== undefined && !aliases.includes(handle)) {
      aliases.push(handle);
    }
  }
  return aliases;
}

function ledgerEntryInspectsSpill(
  entry: RunLedgerEntryShape,
  spill: SpillRecord,
  invocationsById: ReadonlyMap<string, InvocationInfo>,
): boolean {
  if (typeof entry.pass === "string" && entry.pass.startsWith("sub-agent:")) return false;
  if (entry.kind !== "tool-invocation" && entry.kind !== "tool-result") return false;

  const inv = typeof entry.toolCallId === "string" ? invocationsById.get(entry.toolCallId) : undefined;
  const toolName = typeof entry.toolName === "string" ? entry.toolName : inv?.toolName;
  if (toolName === undefined || !isSpillInspectionTool(toolName)) return false;

  if (entry.kind === "tool-result") {
    const refused = Reflect.get(entry, "refused") === true || Reflect.get(entry, "failureKind") === "refused";
    if (entry.success === false || refused) return false;
  }

  const args = entry.args ?? inv?.args;
  const rawPreview: unknown = entry.kind === "tool-result" ? Reflect.get(entry, "preview") : undefined;
  const preview = typeof rawPreview === "string" ? rawPreview : "";
  const argsText = args !== undefined ? JSON.stringify(args) : "";

  const allAliases = spill.refs.flatMap(refAliases);
  if (allAliases.some((a) => argsText.includes(a) || preview.includes(a))) return true;

  if (isRecallTool(toolName)) {
    const explicitKey = typeof args?.key === "string" && args.key.length > 0 ? args.key : undefined;
    if (explicitKey !== undefined) return allAliases.includes(explicitKey);
    return true;
  }

  return false;
}

function toolCallInspectsSpill(tc: ToolCallItem, spill: SpillRecord): boolean {
  if (!tc.ok || tc.empty === true || !isSpillInspectionTool(tc.name)) return false;
  const allAliases = spill.refs.flatMap(refAliases);
  if (typeof tc.target === "string" && allAliases.some((a) => tc.target!.includes(a))) return true;

  if (isRecallTool(tc.name)) {
    const parsed = parseTargetEntries(tc.target);
    const explicitKey = typeof parsed?.key === "string" && parsed.key.length > 0 ? parsed.key : undefined;
    if (explicitKey !== undefined) return allAliases.includes(explicitKey);
    return true;
  }

  return false;
}

export function hasUninspectedSpilledObservation(
  ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
  toolCalls: ReadonlyArray<ToolCallItem>,
  opts?: {
    readonly recallAvailable?: boolean;
    readonly extensions?: Readonly<Record<string, unknown>>;
  },
): boolean {
  if (ledger === undefined || ledger.length === 0) return false;

  const invocationsById = new Map<string, InvocationInfo>();
  const spills: SpillRecord[] = [];
  let recallUnavailable =
    opts?.recallAvailable === false ||
    opts?.extensions?.["recallAvailable"] === false ||
    opts?.extensions?.["hasRecall"] === false;
  let lastToolResult: {
    readonly iteration?: number;
    readonly toolCallId?: string;
    readonly sourceKey?: string;
    readonly spill?: SpillRecord;
  } | undefined;

  const addOrMergeSpill = (
    idx: number,
    refs: readonly string[],
    hasDiskPath: boolean,
    iteration: number | undefined,
    toolCallId: string | undefined,
    sourceKey: string | undefined,
  ): SpillRecord | undefined => {
    if (refs.length === 0) return undefined;
    const prev = lastToolResult?.spill;
    const sameObservation =
      prev !== undefined &&
      ((toolCallId !== undefined && prev.toolCallId === toolCallId) ||
        (iteration !== undefined &&
          prev.iteration === iteration &&
          refs.some((r) => refAliases(r).some((a) => prev.refs.some((pr) => refAliases(pr).includes(a))))));
    if (sameObservation && prev !== undefined) {
      for (const r of refs) {
        if (!prev.refs.includes(r)) prev.refs.push(r);
      }
      if (hasDiskPath) prev.hasDiskPath = true;
      return prev;
    }
    const rec: SpillRecord = {
      idx,
      ...(iteration !== undefined ? { iteration } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(sourceKey !== undefined ? { sourceKey } : {}),
      refs: [...refs],
      hasDiskPath,
    };
    spills.push(rec);
    return rec;
  };

  for (let idx = 0; idx < ledger.length; idx++) {
    const e = ledger[idx]!;
    if (typeof e.pass === "string" && e.pass.startsWith("sub-agent:")) continue;
    const iteration = typeof e.iteration === "number" ? e.iteration : undefined;

    if (e.kind === "tool-invocation" && typeof e.toolName === "string") {
      if (typeof e.toolCallId === "string") {
        invocationsById.set(e.toolCallId, {
          toolName: e.toolName,
          ...(e.args !== undefined ? { args: e.args } : {}),
          sourceKey: makeSourceKey(e.toolName, e.args),
        });
      }
      continue;
    }

    if (e.kind === "result-truncated") {
      if (Reflect.get(e, "inline") === true || Reflect.get(e, "truncated") === false) continue;
      if (Reflect.get(e, "recallAvailable") === false) recallUnavailable = true;
      const rawRefs: unknown = Reflect.get(e, "truncatedRefs");
      if (Array.isArray(rawRefs)) {
        const refs = rawRefs.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim());
        const sameIter = iteration !== undefined && lastToolResult?.iteration === iteration;
        const hasDisk = refs.some((r) => RAX_OBS_PATH_TEST_RE.test(r));
        addOrMergeSpill(
          idx,
          refs,
          hasDisk,
          iteration,
          sameIter ? lastToolResult?.toolCallId : undefined,
          sameIter ? lastToolResult?.sourceKey : undefined,
        );
      }
      continue;
    }

    if (e.kind === "observation-spillover") {
      if (typeof e.path === "string" && e.path.trim().length > 0) {
        const sameIter = iteration !== undefined && lastToolResult?.iteration === iteration;
        addOrMergeSpill(
          idx,
          [e.path.trim()],
          true,
          iteration,
          sameIter ? lastToolResult?.toolCallId : undefined,
          sameIter ? lastToolResult?.sourceKey : undefined,
        );
      }
      continue;
    }

    if (e.kind === "tool-result") {
      const inv = typeof e.toolCallId === "string" ? invocationsById.get(e.toolCallId) : undefined;
      const toolName = typeof e.toolName === "string" ? e.toolName : inv?.toolName;
      const rawPreview: unknown = Reflect.get(e, "preview");
      const preview = typeof rawPreview === "string" ? rawPreview : "";
      if (toolName !== undefined && isRecallTool(toolName)) {
        if (e.success === false && RECALL_UNAVAILABLE_RE.test(preview)) {
          recallUnavailable = true;
        }
        continue;
      }
      if (Reflect.get(e, "inline") === true || Reflect.get(e, "truncated") === false) {
        lastToolResult = { iteration, toolCallId: e.toolCallId, sourceKey: inv?.sourceKey };
        continue;
      }
      const extracted = preview.length > 0 ? extractPreviewSpillRefs(preview) : { refs: [], hasDiskPath: false };
      const spill = addOrMergeSpill(
        idx,
        extracted.refs,
        extracted.hasDiskPath,
        iteration,
        e.toolCallId,
        inv?.sourceKey,
      );
      lastToolResult = { iteration, toolCallId: e.toolCallId, sourceKey: inv?.sourceKey, spill };
    }
  }

  if (spills.length === 0) return false;

  const inspectedFlags: boolean[] = spills.map((spill) => {
    let hasSubsequentLedgerInspection = false;
    for (let j = spill.idx + 1; j < ledger.length; j++) {
      const candidate = ledger[j]!;
      if (typeof candidate.pass === "string" && candidate.pass.startsWith("sub-agent:")) continue;
      if (candidate.kind === "tool-invocation" || candidate.kind === "tool-result") {
        const inv = typeof candidate.toolCallId === "string" ? invocationsById.get(candidate.toolCallId) : undefined;
        const toolName = typeof candidate.toolName === "string" ? candidate.toolName : inv?.toolName;
        if (toolName !== undefined && isSpillInspectionTool(toolName)) {
          hasSubsequentLedgerInspection = true;
        }
      }
      if (ledgerEntryInspectsSpill(candidate, spill, invocationsById)) {
        return true;
      }
    }
    if (!hasSubsequentLedgerInspection) {
      return toolCalls.some((tc) => toolCallInspectsSpill(tc, spill));
    }
    return false;
  });

  const latestInspectedIdxBySource = new Map<string, number>();
  for (let i = 0; i < spills.length; i++) {
    const spill = spills[i]!;
    if (inspectedFlags[i] === true && spill.sourceKey !== undefined) {
      const prev = latestInspectedIdxBySource.get(spill.sourceKey);
      if (prev === undefined || spill.idx > prev) {
        latestInspectedIdxBySource.set(spill.sourceKey, spill.idx);
      }
    }
  }

  for (let i = 0; i < spills.length; i++) {
    const spill = spills[i]!;
    if (recallUnavailable && !spill.hasDiskPath) continue;
    if (inspectedFlags[i] === true) continue;
    if (spill.sourceKey !== undefined) {
      const newerIdx = latestInspectedIdxBySource.get(spill.sourceKey);
      if (newerIdx !== undefined && newerIdx > spill.idx) continue;
    }
    return true;
  }

  return false;
}
