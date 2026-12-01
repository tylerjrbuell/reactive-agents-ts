/**
 * kernel/state/scratchpad-spill.ts — bounded scratchpad with disk spill.
 *
 * `state.scratchpad` (kernel-state.ts) is an in-memory `Map<string,string>`
 * that `tool-execution.ts` auto-stores compressed-overflow tool results into
 * (see `ResultCompressionConfig`). Two gaps: no aggregate size cap (a long
 * run accumulating many large tool results grows this map unbounded), and no
 * disk persistence (content is lost if the process dies without a durable
 * checkpoint — the same class of evidence loss the 2026-08-16
 * `assembleDeliverable` grounding fix (c2418864) had to work around on the
 * READ side). This closes the WRITE-side gap: entries past a byte budget
 * spill to `~/.reactive-agents/spill/<namespace>/<key>.txt`, and the
 * in-memory map keeps only a small marker string instead of the full value —
 * so the map itself is what gets durably checkpointed either way, unchanged
 * in shape, but bounded in size.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

/** Marker prefix distinguishing a spilled reference from real stored content. */
const SPILL_MARKER_PREFIX = "[SPILLED_TO_DISK:";
const SPILL_MARKER_RE = /^\[SPILLED_TO_DISK:(.+)\]$/;

/** Aggregate scratchpad size (bytes, UTF-8) past which new writes spill to disk. Default: 5 MB. */
export const DEFAULT_SCRATCHPAD_SPILL_THRESHOLD_BYTES = 5 * 1024 * 1024;

function spillBase(): string {
  const home = homedir();
  return home ? join(home, ".reactive-agents", "spill") : join(".reactive-agents", "spill");
}

function spillDir(namespace: string): string {
  return join(spillBase(), namespace);
}

function spillPath(namespace: string, key: string): string {
  // Keys are harness-generated (`_tool_result_N`, compressor keys) — never
  // model-supplied — so no path-traversal sanitization is needed here, unlike
  // the file-write tool's model-facing path handling.
  return join(spillDir(namespace), `${key}.txt`);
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
 * scopes the spill directory (pass `sessionId` or `agentId` — whatever the
 * caller already threads) so concurrent runs' same-named keys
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
): ScratchpadWriteResult {
  const projected = aggregateBytes(scratchpad) + Buffer.byteLength(value, "utf8");
  if (projected <= thresholdBytes) {
    scratchpad.set(key, value);
    return NOTHING_SPILLED;
  }
  try {
    const path = spillPath(namespace, key);
    // Spilled tool output is unredacted: owner-only dir and file.
    mkdirSync(spillDir(namespace), { recursive: true, mode: 0o700 });
    writeFileSync(path, value, { encoding: "utf8", mode: 0o600 });
    chmodSync(spillDir(namespace), 0o700); // tighten dirs/files left by older versions
    chmodSync(path, 0o600);
    scratchpad.set(key, `${SPILL_MARKER_PREFIX}${path}]`);
    return { spilled: [{ key, chars: value.length }] };
  } catch {
    scratchpad.set(key, value);
    return NOTHING_SPILLED;
  }
}

/**
 * Resolve a scratchpad value that may be a spill marker back to its full
 * content. Transparent to every read site (`resolveStoredToolObservation`,
 * `resolveUnconsumedEvidence`) — they call this instead of using the raw map
 * value directly. Returns the marker string unchanged if the spilled file is
 * missing (defensive; should not happen in practice).
 */
export function resolveScratchpadValue(raw: string): string {
  const match = SPILL_MARKER_RE.exec(raw);
  if (!match) return raw;
  const path = match[1]!;
  // The marker is plain text in a map the model can write to, so its path is
  // untrusted: only files that resolve (symlinks included) inside the spill
  // directory are ever read. Anything else stays an inert string.
  try {
    if (!existsSync(path)) return raw;
    if (!isWithinSpillBase(realpathSync(path))) return raw;
    return readFileSync(path, "utf8");
  } catch {
    return raw;
  }
}

/** True when `value` is shaped like a spill marker (never legitimate model-authored content). */
export function looksLikeSpillMarker(value: string): boolean {
  return value.trimStart().startsWith(SPILL_MARKER_PREFIX);
}

function isWithinSpillBase(realFile: string): boolean {
  const base = realpathSync(spillBase());
  const rel = relative(base, realFile);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
