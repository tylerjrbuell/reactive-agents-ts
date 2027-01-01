/**
 * Deterministic Check producer for trust receipt assembly.
 *
 * Builds {@link DeclaredCheck} records strictly from verified run evidence
 * (disk-verified `file-write` targets produced by this run, `verifyCommand`
 * exit 0, explicit caller-declared required tools returning non-empty ok
 * results, and non-refused verification `shell-execute` exit 0) and evaluates
 * them through {@link evaluateCheck}.
 *
 * Never emits a passing strong check for failed, refused, or empty tool calls,
 * 0-tool claims, stale/unproduced files, or unverified prose.
 */
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  evaluateCheck,
  type CheckEvaluationResult,
  type DeclaredCheck,
  type DeliverableReceipt,
  type InterventionReceipt,
  type ReceiptCheckEntry,
  type RunPosture,
  type TaskContract,
  type ToolCallFailureKind,
} from "@reactive-agents/core";
import type { RunLedgerEntryShape } from "../../types.js";

/** Outcome of a builder-declared verify command, when executed. */
export interface VerifyCommandEvidence {
  readonly command: string;
  readonly ran: boolean;
  readonly exitCode?: number;
  readonly detail?: string;
}

/** Result of checking a file produced by this run against disk. */
export interface DiskFileCheckResult {
  readonly exists: boolean;
  readonly nonEmpty: boolean;
  readonly contentMatches?: boolean;
  readonly detail?: string;
}

/** Injectable filesystem check for deterministic testing (defaults to `node:fs`). */
export type DiskFileVerifier = (
  resolvedPath: string,
  expectedContent?: string,
) => DiskFileCheckResult;

/** Declared check context attached by `finalizeRun` (internal weak table, GC'd with `TaskResult`). */
export interface DeclaredCheckContext {
  readonly requiredTools?: readonly string[];
  readonly taskContract?: TaskContract;
}

const attachedDeclaredCheckContext = new WeakMap<object, DeclaredCheckContext>();

/** Attach declared requiredTools/taskContract from `ReactiveAgentsConfig` onto a finalized `TaskResult`. */
export function attachDeclaredCheckContext(result: object, ctx: DeclaredCheckContext): void {
  if (ctx.requiredTools === undefined && ctx.taskContract === undefined) return;
  attachedDeclaredCheckContext.set(result, ctx);
}

/** Read declared check context attached by `finalizeRun`, when present. */
export function readDeclaredCheckContext(result: object | undefined): DeclaredCheckContext | undefined {
  if (result === undefined) return undefined;
  return attachedDeclaredCheckContext.get(result);
}

/** Inputs to {@link deriveRunCheckResult}. */
export interface DeriveChecksInput {
  readonly toolCalls: ReadonlyArray<{
    readonly name: string;
    readonly ok: boolean;
    readonly target?: string;
    readonly empty?: true;
    readonly failureKind?: ToolCallFailureKind;
  }>;
  readonly deliverables?: readonly DeliverableReceipt[];
  readonly interventions?: readonly InterventionReceipt[];
  readonly verifierVerdict?: string;
  readonly runLedger?: ReadonlyArray<RunLedgerEntryShape>;
  readonly requiredTools?: readonly string[];
  readonly taskContract?: TaskContract;
  readonly posture?: RunPosture;
  readonly verifyCommand?: VerifyCommandEvidence;
  readonly extensions?: Readonly<Record<string, unknown>>;
  readonly isPausedRun?: boolean;
  readonly replayed?: boolean;
  readonly cwd?: string;
  readonly verifyFile?: DiskFileVerifier;
}

const PLUMBING_TOOLS: ReadonlySet<string> = new Set([
  "load_mcp_server",
  "discover-tools",
  "activate-skill",
  "todo",
  "context-status",
  "recall",
  "final-answer",
]);

const VERIFICATION_SHELL_RE =
  /\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|typecheck|check|lint|verify|build)\b|\b(?:pytest|vitest|jest|mocha|rspec|phpunit|unittest)\b|\b(?:cargo|go|dotnet|mvn|gradle|mix|zig)\s+(?:test|check|build|clippy|vet)\b|\b(?:tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|shellcheck)\b|\b(?:diff|cmp|sha256sum|md5sum|verify)\b|\b(?:node|bun|python3?|bash|sh)\s+(?:-e|-c|--eval)\b/i;

const EXIT_TAG_RE = /\n\n\[exit code (-?\d+)\]$/;

const SPILL_HANDLE_RE = /\b(_tool_result_\d+|res_[0-9a-f]{8,})\b/g;
const TRUNCATED_PREVIEW_MARKER_RE =
  /truncated preview|compressed preview|preview only|chars elided|\[STORED:|full output stored|full result stored/i;
const RAX_OBS_PATH_RE = /\.rax\/runs\/[^\s\])"';,]+\/obs\/[^\s\])"';,]+/g;
const SPILLED_TO_DISK_RE = /\[SPILLED_TO_DISK:([^\]]+)\]/g;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isShellTool = (name: string): boolean =>
  name === "shell-execute" || name.endsWith("/shell-execute");

const isFileWriteTool = (name: string): boolean =>
  name === "file-write" || name.endsWith("/file-write");

const isRecallTool = (name: string): boolean =>
  name === "recall" || name.endsWith("/recall");

const isFileReadTool = (name: string): boolean =>
  name === "file-read" || name.endsWith("/file-read");

const isSpillInspectionTool = (name: string): boolean =>
  isRecallTool(name) || isFileReadTool(name) || isShellTool(name);

/** Default disk verifier using `node:fs`. */
export function verifyFileOnDisk(
  resolvedPath: string,
  expectedContent?: string,
): DiskFileCheckResult {
  let size: number;
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile()) {
      return { exists: false, nonEmpty: false, detail: "not a regular file" };
    }
    size = st.size;
  } catch {
    return { exists: false, nonEmpty: false, detail: "file not found on disk" };
  }

  if (size === 0) {
    return { exists: true, nonEmpty: false, detail: "file is empty (0 bytes)" };
  }

  if (expectedContent !== undefined) {
    if (expectedContent.length === 0) {
      return { exists: true, nonEmpty: false, contentMatches: false, detail: "written content is empty" };
    }
    try {
      const actual = readFileSync(resolvedPath, "utf8");
      const contentMatches = actual === expectedContent;
      return {
        exists: true,
        nonEmpty: true,
        contentMatches,
        detail: contentMatches
          ? `${size} bytes verified`
          : "file content on disk does not match written content",
      };
    } catch {
      return { exists: true, nonEmpty: true, contentMatches: false, detail: "could not read written file" };
    }
  }

  return { exists: true, nonEmpty: true, detail: `${size} bytes` };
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

function parseShellPreviewExit(preview: unknown): { readonly refused: boolean; readonly exitCode?: number } {
  if (typeof preview !== "string" || preview.length === 0) return { refused: false };
  const tag = EXIT_TAG_RE.exec(preview);
  if (tag !== null) {
    return { refused: false, exitCode: Number(tag[1]) };
  }
  const trimmed = preview.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const refused = parsed.executed === false;
        const exitCode = typeof parsed.exitCode === "number" ? parsed.exitCode : undefined;
        return { refused, ...(exitCode !== undefined ? { exitCode } : {}) };
      }
    } catch {
      return { refused: false };
    }
  }
  return { refused: false };
}

function readVerifyCommandEvidence(
  explicit: VerifyCommandEvidence | undefined,
  extensions: Readonly<Record<string, unknown>> | undefined,
  ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
): VerifyCommandEvidence | undefined {
  if (explicit !== undefined) return explicit;
  const raw = extensions?.["verifyCommand"];
  if (
    isRecord(raw) &&
    typeof raw.command === "string" &&
    raw.command.length > 0 &&
    typeof raw.ran === "boolean"
  ) {
    return {
      command: raw.command,
      ran: raw.ran,
      ...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
      ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    };
  }
  for (const e of ledger ?? []) {
    if (typeof e.pass === "string" && e.pass.startsWith("sub-agent:")) continue;
    if (e.kind !== "verify-command") continue;
    const command: unknown = Reflect.get(e, "command");
    const ran: unknown = Reflect.get(e, "ran");
    const exitCode: unknown = Reflect.get(e, "exitCode");
    const detail: unknown = Reflect.get(e, "detail");
    if (typeof command === "string" && command.length > 0 && typeof ran === "boolean") {
      return {
        command,
        ran,
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        ...(typeof detail === "string" ? { detail } : {}),
      };
    }
  }
  return undefined;
}

interface LedgerToolResultInfo {
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly success: boolean;
  readonly refused: boolean;
  readonly empty: boolean;
  readonly harnessAuthored: boolean;
  readonly preview?: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

interface ParsedRunEvidence {
  readonly ledgerResults: readonly LedgerToolResultInfo[];
  readonly writtenFiles: ReadonlyMap<string, { readonly expectedContent?: string }>;
  readonly failedFileWrites: ReadonlySet<string>;
}

function collectLedgerEvidence(
  ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
  toolCalls: DeriveChecksInput["toolCalls"],
): ParsedRunEvidence {
  const invocationsById = new Map<string, { readonly toolName: string; readonly args?: Readonly<Record<string, unknown>> }>();
  const failedCallIds = new Set<string>();
  const ledgerResults: LedgerToolResultInfo[] = [];

  for (const e of ledger ?? []) {
    if (typeof e.pass === "string" && e.pass.startsWith("sub-agent:")) continue;
    if (e.kind === "tool-invocation" && typeof e.toolName === "string" && typeof e.toolCallId === "string") {
      invocationsById.set(e.toolCallId, { toolName: e.toolName, ...(e.args !== undefined ? { args: e.args } : {}) });
    } else if (e.kind === "tool-result") {
      const inv = typeof e.toolCallId === "string" ? invocationsById.get(e.toolCallId) : undefined;
      const toolName = typeof e.toolName === "string" ? e.toolName : inv?.toolName;
      if (toolName === undefined) continue;
      const refused = Reflect.get(e, "refused") === true || Reflect.get(e, "failureKind") === "refused";
      const harnessAuthored = Reflect.get(e, "harnessAuthored") === true;
      const empty = Reflect.get(e, "empty") === true;
      const success = e.success === true;
      const rawPreview: unknown = Reflect.get(e, "preview");
      const preview = typeof rawPreview === "string" ? rawPreview : undefined;
      if ((!success || refused || harnessAuthored) && typeof e.toolCallId === "string") {
        failedCallIds.add(e.toolCallId);
      }
      ledgerResults.push({
        toolName,
        ...(e.toolCallId !== undefined ? { toolCallId: e.toolCallId } : {}),
        success,
        refused,
        empty,
        harnessAuthored,
        ...(preview !== undefined ? { preview } : {}),
        ...(inv?.args !== undefined ? { args: inv.args } : {}),
      });
    }
  }

  const writtenFiles = new Map<string, { readonly expectedContent?: string }>();
  const failedFileWrites = new Set<string>();

  for (const e of ledger ?? []) {
    if (typeof e.pass === "string" && e.pass.startsWith("sub-agent:")) continue;
    if (e.kind === "artifact" && typeof e.path === "string" && e.path.length > 0) {
      if (typeof e.toolCallId === "string" && failedCallIds.has(e.toolCallId)) {
        failedFileWrites.add(e.path);
        continue;
      }
      if (e.op === "delete") {
        writtenFiles.delete(e.path);
      } else if (e.op === "write" || e.op === "append") {
        const inv = typeof e.toolCallId === "string" ? invocationsById.get(e.toolCallId) : undefined;
        const content = e.op === "write" && typeof inv?.args?.content === "string" ? inv.args.content : undefined;
        writtenFiles.set(e.path, content !== undefined ? { expectedContent: content } : {});
        failedFileWrites.delete(e.path);
      }
    }
  }

  for (const r of ledgerResults) {
    if (!isFileWriteTool(r.toolName)) continue;
    const p = typeof r.args?.path === "string" && r.args.path.length > 0 ? r.args.path : undefined;
    if (r.success && !r.refused && !r.harnessAuthored && !r.empty) {
      if (p !== undefined) {
        const content = typeof r.args?.content === "string" ? r.args.content : undefined;
        writtenFiles.set(p, content !== undefined ? { expectedContent: content } : {});
        failedFileWrites.delete(p);
      }
    } else {
      failedFileWrites.add(p ?? r.toolName);
    }
  }

  for (const tc of toolCalls) {
    if (!isFileWriteTool(tc.name)) continue;
    const parsed = parseTargetEntries(tc.target);
    const p = typeof parsed?.path === "string" && parsed.path.length > 0 ? parsed.path : undefined;
    if (tc.ok && tc.empty !== true) {
      if (p !== undefined && !writtenFiles.has(p)) {
        const content = typeof parsed?.content === "string" ? parsed.content : undefined;
        writtenFiles.set(p, content !== undefined ? { expectedContent: content } : {});
        failedFileWrites.delete(p);
      }
    } else {
      const key = p ?? tc.name;
      if (!writtenFiles.has(key)) {
        failedFileWrites.add(key);
      }
    }
  }

  return { ledgerResults, writtenFiles, failedFileWrites };
}

function collectDeclaredRequiredTools(
  requiredTools: readonly string[] | undefined,
  taskContract: TaskContract | undefined,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (name: string): void => {
    const trimmed = name.trim();
    if (trimmed.length === 0 || PLUMBING_TOOLS.has(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const name of requiredTools ?? []) add(name);
  for (const req of taskContract?.tools ?? []) {
    if (req.kind === "required") add(req.name);
  }
  return out;
}

interface ShellOutcomeSummary {
  readonly byCommand: ReadonlyMap<string, { readonly ok: boolean; readonly refused: boolean; readonly verification: boolean }>;
  readonly anyValidOk: boolean;
  readonly anyUnresolvedFailure: boolean;
  readonly anyAttempted: boolean;
}

function summarizeShellEvidence(
  ledgerResults: readonly LedgerToolResultInfo[],
  toolCalls: DeriveChecksInput["toolCalls"],
): ShellOutcomeSummary {
  const byCommand = new Map<string, { readonly ok: boolean; readonly refused: boolean; readonly verification: boolean }>();
  let anyValidOk = false;
  let anyAttempted = false;
  let anonymousFailure = false;

  const shellLedger = ledgerResults.filter((r) => isShellTool(r.toolName));
  if (shellLedger.length > 0) {
    for (const r of shellLedger) {
      anyAttempted = true;
      const cmd = typeof r.args?.command === "string" ? r.args.command.trim() : undefined;
      const previewExit = parseShellPreviewExit(r.preview);
      const refused = r.refused || r.harnessAuthored || previewExit.refused;
      const exitOk = previewExit.exitCode === undefined || previewExit.exitCode === 0;
      const ok = r.success && !refused && !r.empty && exitOk;
      if (ok) anyValidOk = true;
      if (cmd !== undefined && cmd.length > 0) {
        byCommand.set(cmd, { ok, refused, verification: VERIFICATION_SHELL_RE.test(cmd) });
      } else if (!ok) {
        anonymousFailure = true;
      }
    }
  } else {
    for (const tc of toolCalls) {
      if (!isShellTool(tc.name)) continue;
      anyAttempted = true;
      const parsed = parseTargetEntries(tc.target);
      const cmd = typeof parsed?.command === "string" ? parsed.command.trim() : undefined;
      const ok = tc.ok && tc.empty !== true;
      if (ok) anyValidOk = true;
      if (cmd !== undefined && cmd.length > 0) {
        byCommand.set(cmd, { ok, refused: false, verification: VERIFICATION_SHELL_RE.test(cmd) });
      } else if (!ok) {
        anonymousFailure = true;
      }
    }
  }

  let anyUnresolvedFailure = anonymousFailure;
  for (const state of byCommand.values()) {
    if (!state.ok) anyUnresolvedFailure = true;
  }

  return { byCommand, anyValidOk, anyUnresolvedFailure, anyAttempted };
}

function hasUnresolvedToolFailure(
  toolName: string,
  toolCalls: DeriveChecksInput["toolCalls"],
  ledgerResults: readonly LedgerToolResultInfo[],
): boolean {
  const succeededTargets = new Set<string>();
  for (const tc of toolCalls) {
    if (tc.name === toolName && tc.ok && tc.empty !== true && tc.target !== undefined) {
      succeededTargets.add(tc.target);
    }
  }
  for (const tc of toolCalls) {
    if (tc.name !== toolName) continue;
    if (!tc.ok) {
      if (tc.target === undefined || !succeededTargets.has(tc.target)) return true;
    }
  }
  const matchingLedger = ledgerResults.filter((r) => r.toolName === toolName);
  if (matchingLedger.length > 0) {
    const anyClean = matchingLedger.some((r) => r.success && !r.refused && !r.harnessAuthored && !r.empty);
    if (!anyClean) return true;
  }
  return false;
}

interface SpillRecord {
  readonly idx: number;
  readonly ref: string;
}

function extractPreviewSpillRefs(preview: string): readonly string[] {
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

  return refs;
}

function ledgerEntryInspectsRef(
  entry: RunLedgerEntryShape,
  ref: string,
  invocationsById: ReadonlyMap<string, { readonly toolName: string; readonly args?: Readonly<Record<string, unknown>> }>,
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

  if (argsText.includes(ref) || preview.includes(ref)) return true;

  if (isRecallTool(toolName)) {
    const explicitKey = typeof args?.key === "string" && args.key.length > 0 ? args.key : undefined;
    if (explicitKey !== undefined) return explicitKey === ref;
    return true;
  }

  return false;
}

function toolCallInspectsRef(
  tc: DeriveChecksInput["toolCalls"][number],
  ref: string,
): boolean {
  if (!tc.ok || tc.empty === true || !isSpillInspectionTool(tc.name)) return false;
  if (typeof tc.target === "string" && tc.target.includes(ref)) return true;

  if (isRecallTool(tc.name)) {
    const parsed = parseTargetEntries(tc.target);
    const explicitKey = typeof parsed?.key === "string" && parsed.key.length > 0 ? parsed.key : undefined;
    if (explicitKey !== undefined) return explicitKey === ref;
    return true;
  }

  return false;
}

function hasUninspectedSpilledObservation(
  ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
  toolCalls: DeriveChecksInput["toolCalls"],
): boolean {
  if (ledger === undefined || ledger.length === 0) return false;

  const invocationsById = new Map<string, { readonly toolName: string; readonly args?: Readonly<Record<string, unknown>> }>();
  const spills: SpillRecord[] = [];

  for (let idx = 0; idx < ledger.length; idx++) {
    const e = ledger[idx]!;
    if (typeof e.pass === "string" && e.pass.startsWith("sub-agent:")) continue;

    if (e.kind === "tool-invocation" && typeof e.toolName === "string") {
      if (typeof e.toolCallId === "string") {
        invocationsById.set(e.toolCallId, { toolName: e.toolName, ...(e.args !== undefined ? { args: e.args } : {}) });
      }
      continue;
    }

    if (e.kind === "result-truncated") {
      const rawRefs: unknown = Reflect.get(e, "truncatedRefs");
      if (Array.isArray(rawRefs)) {
        for (const r of rawRefs) {
          if (typeof r === "string" && r.trim().length > 0) {
            spills.push({ idx, ref: r.trim() });
          }
        }
      }
      continue;
    }

    if (e.kind === "observation-spillover") {
      if (typeof e.path === "string" && e.path.trim().length > 0) {
        spills.push({ idx, ref: e.path.trim() });
      }
      continue;
    }

    if (e.kind === "tool-result") {
      const inv = typeof e.toolCallId === "string" ? invocationsById.get(e.toolCallId) : undefined;
      const toolName = typeof e.toolName === "string" ? e.toolName : inv?.toolName;
      if (toolName !== undefined && isRecallTool(toolName)) continue;

      const rawPreview: unknown = Reflect.get(e, "preview");
      if (typeof rawPreview === "string" && rawPreview.length > 0) {
        for (const ref of extractPreviewSpillRefs(rawPreview)) {
          spills.push({ idx, ref });
        }
      }
    }
  }

  if (spills.length === 0) return false;

  for (const spill of spills) {
    let inspected = false;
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
      if (ledgerEntryInspectsRef(candidate, spill.ref, invocationsById)) {
        inspected = true;
        break;
      }
    }
    if (!inspected && !hasSubsequentLedgerInspection) {
      inspected = toolCalls.some((tc) => toolCallInspectsRef(tc, spill.ref));
    }
    if (!inspected) return true;
  }

  return false;
}

/**
 * Deterministically derive and evaluate {@link DeclaredCheck} records from a
 * completed run's concrete evidence. Returns `undefined` when no check applies
 * (ordinary runs with no declared checks, paused runs, or semantic-cache
 * replays) so `checkVerdict` / `checkResult` remain absent there.
 */
export function deriveRunCheckResult(input: DeriveChecksInput): CheckEvaluationResult | undefined {
  if (input.isPausedRun === true || input.replayed === true) return undefined;

  const checks: DeclaredCheck[] = [];
  const contractClaims: string[] = [];
  const verifyFile = input.verifyFile ?? verifyFileOnDisk;
  const cwd = input.cwd ?? process.cwd();

  for (const d of input.deliverables ?? []) {
    if (!d.produced) {
      contractClaims.push(`deliverable:${d.spec}`);
    }
  }

  const evidence = collectLedgerEvidence(input.runLedger, input.toolCalls);
  const declaredRequiredTools = collectDeclaredRequiredTools(input.requiredTools, input.taskContract);
  const verifyCmd = readVerifyCommandEvidence(input.verifyCommand, input.extensions, input.runLedger);
  const shellSummary = summarizeShellEvidence(evidence.ledgerResults, input.toolCalls);

  const hasSubstantiveToolCall = input.toolCalls.some((t) => t.ok && t.empty !== true && !PLUMBING_TOOLS.has(t.name));
  let fileWriteChecksPassed = 0;
  let fileWriteChecksFailed = 0;
  if (input.posture !== "plan" && hasSubstantiveToolCall) {
    for (const [filePath, meta] of evidence.writtenFiles) {
      const resolvedPath = resolve(cwd, filePath);
      const disk = verifyFile(resolvedPath, meta.expectedContent);
      const existsNonEmpty = disk.exists && disk.nonEmpty;
      const passed = existsNonEmpty && disk.contentMatches !== false;
      if (passed) fileWriteChecksPassed += 1;
      else fileWriteChecksFailed += 1;

      checks.push({
        id: `file-write:${filePath}`,
        strength: "strong",
        claimsCovered: [`file-write:${filePath}`],
        assertions: [
          {
            name: "file-exists-non-empty",
            passed: existsNonEmpty,
            ...(disk.detail !== undefined ? { detail: disk.detail } : {}),
          },
          ...(disk.contentMatches !== undefined
            ? [{ name: "file-content-matches-write", passed: disk.contentMatches }]
            : []),
        ],
      });
    }

    for (const failedPath of evidence.failedFileWrites) {
      fileWriteChecksFailed += 1;
      checks.push({
        id: `file-write:${failedPath}`,
        strength: "strong",
        claimsCovered: [`file-write:${failedPath}`],
        assertions: [
          { name: "file-write-succeeded", passed: false, detail: "file-write call failed or was refused" },
        ],
      });
    }
  }

  if (verifyCmd !== undefined) {
    const claim = `verify-command:${verifyCmd.command}`;
    contractClaims.push(claim);
    if (verifyCmd.ran) {
      const passed = verifyCmd.exitCode === 0;
      checks.push({
        id: claim,
        strength: "strong",
        claimsCovered: [claim],
        assertions: [
          {
            name: "verify-command-exit-0",
            passed,
            detail: passed ? "exit 0" : `exit ${verifyCmd.exitCode ?? "unknown"}`,
          },
        ],
      });
    }
  }

  for (const [cmd, state] of shellSummary.byCommand) {
    if (!state.verification) continue;
    const claim = `shell-verify:${cmd}`;
    checks.push({
      id: claim,
      strength: "strong",
      claimsCovered: [claim],
      assertions: [
        {
          name: "shell-execute-exit-0",
          passed: state.ok,
          detail: state.ok ? "exit 0" : state.refused ? "shell-execute refused" : "shell-execute failed or returned empty",
        },
      ],
    });
  }

  for (const reqTool of declaredRequiredTools) {
    const claim = `required-tool:${reqTool}`;
    contractClaims.push(claim);

    if (isFileWriteTool(reqTool)) {
      if (fileWriteChecksPassed > 0 && fileWriteChecksFailed === 0) {
        checks.push({
          id: claim,
          strength: "strong",
          claimsCovered: [claim],
          assertions: [{ name: `${reqTool}-disk-verified`, passed: true }],
        });
      } else if (fileWriteChecksFailed > 0 || input.toolCalls.some((t) => isFileWriteTool(t.name))) {
        checks.push({
          id: claim,
          strength: "strong",
          claimsCovered: [claim],
          assertions: [{ name: `${reqTool}-disk-verified`, passed: false, detail: "file-write did not produce a verified non-empty file" }],
        });
      }
      continue;
    }

    if (isShellTool(reqTool)) {
      if (shellSummary.anyValidOk && !shellSummary.anyUnresolvedFailure) {
        checks.push({
          id: claim,
          strength: "strong",
          claimsCovered: [claim],
          assertions: [{ name: `${reqTool}-exit-0`, passed: true }],
        });
      } else if (shellSummary.anyAttempted) {
        checks.push({
          id: claim,
          strength: "strong",
          claimsCovered: [claim],
          assertions: [{ name: `${reqTool}-exit-0`, passed: false, detail: "shell-execute failed, was refused, or returned empty" }],
        });
      }
      continue;
    }

    const matchingCalls = input.toolCalls.filter((t) => t.name === reqTool);
    const matchingLedger = evidence.ledgerResults.filter((r) => r.toolName === reqTool);
    const anyPassingCall = matchingCalls.some((t) => t.ok && t.empty !== true);
    const ledgerClean =
      matchingLedger.length === 0 ||
      matchingLedger.some((r) => r.success && !r.refused && !r.harnessAuthored && !r.empty);
    const unresolvedFailure = hasUnresolvedToolFailure(reqTool, input.toolCalls, evidence.ledgerResults);

    if (anyPassingCall && ledgerClean && !unresolvedFailure) {
      checks.push({
        id: claim,
        strength: "strong",
        claimsCovered: [claim],
        assertions: [{ name: `${reqTool}-succeeded-non-empty`, passed: true }],
      });
    } else if (matchingCalls.length > 0 || matchingLedger.length > 0) {
      checks.push({
        id: claim,
        strength: "strong",
        claimsCovered: [claim],
        assertions: [
          {
            name: `${reqTool}-succeeded-non-empty`,
            passed: false,
            detail: "required tool call failed, was refused, or returned empty",
          },
        ],
      });
    }
  }

  const hasDeterministicInputPrefetch =
    input.interventions?.some(
      (i) => i.actor === "input-prefetch" && i.authorityClass === "deterministic",
    ) === true;
  if (
    hasDeterministicInputPrefetch &&
    input.verifierVerdict === "pass" &&
    hasSubstantiveToolCall &&
    input.toolCalls.every((tc) => tc.ok) &&
    contractClaims.length === 0
  ) {
    const fileReadCalls = input.toolCalls.filter((tc) => isFileReadTool(tc.name));
    const fileReadLedger = evidence.ledgerResults.filter((r) => isFileReadTool(r.toolName));
    const hasCleanFileReadCalls =
      fileReadCalls.length > 0 && fileReadCalls.every((tc) => tc.ok && tc.empty !== true);
    const ledgerClean =
      evidence.ledgerResults.every((r) => r.success && !r.refused && !r.harnessAuthored) &&
      fileReadLedger.every((r) => !r.empty);
    if (hasCleanFileReadCalls && ledgerClean) {
      checks.push({
        id: "input-prefetch:file-read",
        strength: "strong",
        claimsCovered: ["input-prefetch:file-read"],
        assertions: [
          {
            name: "input-prefetch-file-read-verified",
            passed: true,
            detail: "deterministic input-prefetch file-read succeeded with verifier pass",
          },
        ],
      });
    }
  }

  if (
    (checks.length > 0 || hasSubstantiveToolCall || evidence.writtenFiles.size > 0) &&
    hasUninspectedSpilledObservation(input.runLedger, input.toolCalls)
  ) {
    checks.push({
      id: "spilled-observation-inspected",
      strength: "strong",
      claimsCovered: ["spilled-observation-inspected"],
      assertions: [
        {
          name: "uninspected-spilled-observation",
          passed: false,
          detail: "uninspected-spilled-observation",
        },
      ],
    });
  }

  if (checks.length === 0 && contractClaims.length === 0) {
    return undefined;
  }

  return evaluateCheck({ checks, contractClaims });
}

/** Deterministic policy-refusal evidence derived for {@link TrustReceipt}. */
export interface PolicyRefusalEvidence {
  readonly policyRefused: true;
  readonly policyRefusalReason: string;
  readonly failureKind: "refused";
  readonly checks: readonly ReceiptCheckEntry[];
}

/** Inputs to {@link derivePolicyRefusalEvidence}. */
export interface DerivePolicyRefusalInput {
  readonly toolCalls: DeriveChecksInput["toolCalls"];
  readonly runLedger?: ReadonlyArray<RunLedgerEntryShape>;
  readonly isPausedRun?: boolean;
  readonly replayed?: boolean;
}

/**
 * Deterministically derive policy-refusal receipt fields (`policyRefused`,
 * `policyRefusalReason`, `failureKind: "refused"`, and refused
 * {@link ReceiptCheckEntry} rows) from reconciled `toolCalls` and non-sub-agent
 * `runLedger` `tool-result` entries.
 *
 * Returns `undefined` when no refusal occurred (or on paused/replayed runs) so
 * non-refused receipts remain byte-identical.
 */
export function derivePolicyRefusalEvidence(
  input: DerivePolicyRefusalInput,
): PolicyRefusalEvidence | undefined {
  if (input.isPausedRun === true || input.replayed === true) return undefined;

  const invocationsById = new Map<string, string>();
  const checks: ReceiptCheckEntry[] = [];
  const ledgerRefusedCountByTool = new Map<string, number>();

  for (const e of input.runLedger ?? []) {
    if (typeof e.pass === "string" && e.pass.startsWith("sub-agent:")) continue;
    if (e.kind === "tool-invocation" && typeof e.toolName === "string" && typeof e.toolCallId === "string") {
      invocationsById.set(e.toolCallId, e.toolName);
      continue;
    }
    if (e.kind !== "tool-result") continue;
    const isRefused = Reflect.get(e, "refused") === true || Reflect.get(e, "failureKind") === "refused";
    if (!isRefused) continue;
    const toolName =
      typeof e.toolName === "string"
        ? e.toolName
        : typeof e.toolCallId === "string"
          ? invocationsById.get(e.toolCallId)
          : undefined;
    if (toolName === undefined) continue;

    const rawPreview: unknown = Reflect.get(e, "preview");
    const trimmedPreview = typeof rawPreview === "string" ? rawPreview.trim() : "";
    const reason = trimmedPreview.length > 0 ? trimmedPreview : `${toolName} refused by policy`;
    checks.push({
      id: `policy-refused:${toolName}`,
      label: "policyRefused",
      status: "refused",
      evidence: reason,
    });
    ledgerRefusedCountByTool.set(toolName, (ledgerRefusedCountByTool.get(toolName) ?? 0) + 1);
  }

  for (const tc of input.toolCalls) {
    if (tc.failureKind !== "refused") continue;
    const remainingLedger = ledgerRefusedCountByTool.get(tc.name) ?? 0;
    if (remainingLedger > 0) {
      ledgerRefusedCountByTool.set(tc.name, remainingLedger - 1);
      continue;
    }
    const reason = `${tc.name} refused by policy`;
    checks.push({
      id: `policy-refused:${tc.name}`,
      label: "policyRefused",
      status: "refused",
      evidence: reason,
    });
  }

  if (checks.length === 0) return undefined;

  return {
    policyRefused: true,
    policyRefusalReason: checks[0]!.evidence,
    failureKind: "refused",
    checks,
  };
}
