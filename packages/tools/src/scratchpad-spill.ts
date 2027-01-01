/**
 * scratchpad-spill.ts — bounded scratchpad with canonical run-scoped disk spillover.
 *
 * `state.scratchpad` (kernel-state.ts) is an in-memory `Map<string,string>`
 * that `tool-execution.ts` auto-stores compressed-overflow tool results into
 * (see `ResultCompressionConfig`). Two gaps: no aggregate size cap (a long
 * run accumulating many large tool results grows this map unbounded), and no
 * disk persistence (content is lost if the process dies without a durable
 * checkpoint — the same class of evidence loss the 2026-08-16
 * `assembleDeliverable` grounding fix (c2418864) had to work around on the
 * READ side). This closes the WRITE-side gap: entries past a byte budget
 * spill to `<baseDir>/.rax/runs/<runId>/obs/<key>.txt`, the single canonical
 * run-scoped artifact spillover store shared with observation masking, and the
 * in-memory map keeps only a small marker string instead of the full value —
 * so the map itself is what gets durably checkpointed either way, unchanged
 * in shape, but bounded in size.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { getFileRoot } from "./skills/file-root.js";

/** Marker prefix distinguishing a spilled reference from real stored content. */
const SPILL_MARKER_PREFIX = "[SPILLED_TO_DISK:";
const SPILL_MARKER_RE = /^\[SPILLED_TO_DISK:(.+)\]$/;

/** Canonical path segments for the run-scoped artifact spillover store: `.rax/runs/<runId>/obs/`. */
export const RUN_SPILL_ROOT_DIR = ".rax";
export const RUN_SPILL_RUNS_DIR = "runs";
export const RUN_SPILL_OBS_DIR = "obs";

const SAFE_SPILL_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/** Aggregate scratchpad size (bytes, UTF-8) past which new writes spill to disk. Default: 5 MB. */
export const DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES = 5 * 1024 * 1024;

/** Single-entry size (bytes, UTF-8) past which a write spills to disk under the default threshold. Default: 16 KB. */
export const DEFAULT_SINGLE_ENTRY_SPILL_THRESHOLD_BYTES = 16 * 1024;

/** Maximum UTF-8 byte size for pretty-printing valid spilled JSON (2 MB). */
export const MAX_PRETTY_PRINT_SPILL_BYTES = 2 * 1024 * 1024;

function formatSpillContent(content: string): string {
  if (Buffer.byteLength(content, "utf8") > MAX_PRETTY_PRINT_SPILL_BYTES) return content;
  const trimmed = content.trim();
  if (trimmed.length === 0 || (trimmed[0] !== "{" && trimmed[0] !== "[")) return content;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return content;
  }
}

/** Default base directory for run-scoped spillover when callers omit `baseDir`. */
export function defaultSpillBaseDir(): string {
  return getFileRoot();
}

/**
 * True when `segment` is a single safe path segment (`[A-Za-z0-9._-]+`, never
 * `.` or `..`). Prevents path traversal in run IDs and spilled artifact keys.
 */
export function isSafeSpillSegment(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && SAFE_SPILL_SEGMENT_RE.test(segment);
}

function normalizeSpillFileStem(keyOrSeq: string | number): string | undefined {
  if (typeof keyOrSeq === "number") {
    return Number.isInteger(keyOrSeq) && keyOrSeq >= 0 ? String(keyOrSeq) : undefined;
  }
  return isSafeSpillSegment(keyOrSeq) ? keyOrSeq : undefined;
}

/**
 * Canonical repo-relative path for one spilled observation or scratchpad entry:
 * `.rax/runs/<runId>/obs/<keyOrSeq>.txt`.
 * Returns `undefined` when `runId` or `keyOrSeq` is not a safe path segment.
 */
export function runSpillRelativePath(runId: string, keyOrSeq: string | number): string | undefined {
  if (!isSafeSpillSegment(runId)) return undefined;
  const stem = normalizeSpillFileStem(keyOrSeq);
  if (stem === undefined) return undefined;
  return `${RUN_SPILL_ROOT_DIR}/${RUN_SPILL_RUNS_DIR}/${runId}/${RUN_SPILL_OBS_DIR}/${stem}.txt`;
}

/**
 * Absolute directory path for a run's spilled observations:
 * `<baseDir>/.rax/runs/<runId>/obs`.
 * Returns `undefined` when `runId` is not a safe path segment.
 */
export function resolveRunSpillDir(
  runId: string,
  baseDir: string = defaultSpillBaseDir(),
): string | undefined {
  if (!isSafeSpillSegment(runId)) return undefined;
  return join(baseDir, RUN_SPILL_ROOT_DIR, RUN_SPILL_RUNS_DIR, runId, RUN_SPILL_OBS_DIR);
}

/**
 * Absolute file path for one spilled observation or scratchpad entry:
 * `<baseDir>/.rax/runs/<runId>/obs/<keyOrSeq>.txt`.
 * Returns `undefined` when `runId` or `keyOrSeq` is not a safe path segment.
 */
export function resolveRunSpillPath(
  runId: string,
  keyOrSeq: string | number,
  baseDir: string = defaultSpillBaseDir(),
): string | undefined {
  const dir = resolveRunSpillDir(runId, baseDir);
  if (dir === undefined) return undefined;
  const stem = normalizeSpillFileStem(keyOrSeq);
  if (stem === undefined) return undefined;
  return join(dir, `${stem}.txt`);
}

/** Result of {@link writeRunSpillFile} when the spill file exists on disk. */
export interface RunSpillWriteResult {
  readonly absPath: string;
  readonly relPath: string;
  readonly bytes: number;
}

/** Options for {@link writeRunSpillFile}. */
export interface WriteRunSpillFileOptions {
  /** Base directory containing `.rax/runs/<runId>/obs/`. Defaults to `process.cwd()`. */
  readonly baseDir?: string;
  /**
   * When true, skip rewriting if a file with the exact same byte length
   * already exists (idempotent write-once for immutable observation indices).
   */
  readonly skipIfSameSize?: boolean;
}

/**
 * Write a spilled observation or scratchpad entry to the canonical run-scoped
 * store (`<baseDir>/.rax/runs/<runId>/obs/<keyOrSeq>.txt`) with owner-only
 * permissions (`0o700` dir, `0o600` file). Never throws; returns `undefined`
 * on invalid segments or any I/O failure.
 */
export function writeRunSpillFile(
  runId: string,
  keyOrSeq: string | number,
  content: string,
  options?: WriteRunSpillFileOptions,
): RunSpillWriteResult | undefined {
  const baseDir = options?.baseDir ?? defaultSpillBaseDir();
  const relPath = runSpillRelativePath(runId, keyOrSeq);
  const dir = resolveRunSpillDir(runId, baseDir);
  const absPath = resolveRunSpillPath(runId, keyOrSeq, baseDir);
  if (relPath === undefined || dir === undefined || absPath === undefined) return undefined;

  const formatted = formatSpillContent(content);
  const bytes = Buffer.byteLength(formatted, "utf8");
  try {
    if (options?.skipIfSameSize && existsSync(absPath) && statSync(absPath).size === bytes) {
      return { absPath, relPath, bytes };
    }
    // Spilled tool output is unredacted: owner-only dir and file.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(absPath, formatted, { encoding: "utf8", mode: 0o600 });
    chmodSync(dir, 0o700); // tighten dirs/files left by older versions
    chmodSync(absPath, 0o600);
    return { absPath, relPath, bytes };
  } catch {
    return undefined;
  }
}

function spillRunsRoot(baseDir: string = defaultSpillBaseDir()): string {
  return join(baseDir, RUN_SPILL_ROOT_DIR, RUN_SPILL_RUNS_DIR);
}

function aggregateBytes(scratchpad: ReadonlyMap<string, string>): number {
  let total = 0;
  for (const value of scratchpad.values()) total += Buffer.byteLength(value, "utf8");
  return total;
}

/** One entry written to disk instead of the in-memory scratchpad. */
export type SpilledScratchpadEntry = {
  /** Scratchpad key whose value now lives on disk (the map holds a marker). */
  readonly key: string;
  /** Length of the spilled value in UTF-16 code units (`value.length`). */
  readonly chars: number;
};

/**
 * Result of {@link setScratchpadBounded}: the entries this write spilled.
 * Empty when the value stayed in memory (under threshold, or the disk write
 * failed and fell back to memory). Lets the caller record a `spilled`
 * context change without re-inspecting the map.
 */
export type ScratchpadWriteResult = {
  readonly spilled: readonly SpilledScratchpadEntry[];
};

const NOTHING_SPILLED: ScratchpadWriteResult = { spilled: [] };

/**
 * Set a scratchpad entry, spilling to disk instead of growing the in-memory
 * map once the aggregate size would exceed `thresholdBytes`. `namespace`
 * scopes the run directory (`<baseDir>/.rax/runs/<namespace>/obs/<key>.txt`;
 * pass `runId`, `sessionId`, or `agentId`) so concurrent runs' same-named keys
 * (`_tool_result_1`) never collide on disk.
 *
 * Callers invoke this from plain synchronous callbacks (`Effect.map`, not
 * `Effect.try`), so a disk failure here (ENOSPC, EACCES, read-only FS) would
 * become an unstructured Effect defect and crash the whole tool-execution
 * fiber over what should be a degraded-but-recoverable condition — losing a
 * memory-usage optimization is not worth killing the run. Falls back to
 * keeping the value in memory (over the threshold, just this once) rather
 * than throwing.
 *
 * Returns the spilled entries (at most one per call); callers that ignore the
 * result keep working unchanged.
 */
export function setScratchpadBounded(
  scratchpad: Map<string, string>,
  key: string,
  value: string,
  namespace: string,
  thresholdBytes: number = DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES,
  baseDir: string = defaultSpillBaseDir(),
): ScratchpadWriteResult {
  const entryBytes = Buffer.byteLength(value, "utf8");
  const projected = aggregateBytes(scratchpad) + entryBytes;
  const exceedsSingleEntryDefault =
    thresholdBytes === DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES &&
    entryBytes > DEFAULT_SINGLE_ENTRY_SPILL_THRESHOLD_BYTES;
  if (projected <= thresholdBytes && !exceedsSingleEntryDefault) {
    scratchpad.set(key, value);
    return NOTHING_SPILLED;
  }
  const written = writeRunSpillFile(namespace, key, value, { baseDir });
  if (written === undefined) {
    scratchpad.set(key, value);
    return NOTHING_SPILLED;
  }
  scratchpad.set(key, `${SPILL_MARKER_PREFIX}${written.absPath}]`);
  return { spilled: [{ key, chars: value.length }] };
}

/**
 * Resolve a scratchpad value that may be a spill marker back to its full
 * content against an explicit `baseDir` (`<baseDir>/.rax/runs/<runId>/obs/`).
 * Returns the marker string unchanged if the spilled file is missing or
 * escapes the canonical run spill store (symlinks are resolved first).
 */
export function resolveScratchpadValueFrom(
  raw: string,
  baseDir: string = defaultSpillBaseDir(),
): string {
  const match = SPILL_MARKER_RE.exec(raw);
  if (!match) return raw;
  const path = match[1]!;
  // The marker is plain text in a map the model can write to, so its path is
  // untrusted: only files that resolve (symlinks included) inside the canonical
  // run spill store `<baseDir>/.rax/runs/<runId>/obs/<file>` are ever read.
  // Anything else stays an inert string.
  try {
    if (!existsSync(path)) return raw;
    if (!isWithinSpillBase(realpathSync(path), baseDir)) return raw;
    return readFileSync(path, "utf8");
  } catch {
    return raw;
  }
}

/**
 * Resolve a scratchpad value that may be a spill marker back to its full
 * content using the default canonical base directory (`process.cwd()`).
 * Kept single-argument so callers can pass it directly to `Array.prototype.map`.
 */
export function resolveScratchpadValue(raw: string): string {
  return resolveScratchpadValueFrom(raw, defaultSpillBaseDir());
}

/** True when `value` is shaped like a spill marker (never legitimate model-authored content). */
export function looksLikeSpillMarker(value: string): boolean {
  return value.trimStart().startsWith(SPILL_MARKER_PREFIX);
}

function isWithinSpillBase(realFile: string, baseDir: string = defaultSpillBaseDir()): boolean {
  const runsRoot = spillRunsRoot(baseDir);
  if (!existsSync(runsRoot)) return false;
  const base = realpathSync(runsRoot);
  const rel = relative(base, realFile);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return (
    parts.length === 3 &&
    isSafeSpillSegment(parts[0]!) &&
    parts[1] === RUN_SPILL_OBS_DIR &&
    isSafeSpillSegment(parts[2]!)
  );
}
