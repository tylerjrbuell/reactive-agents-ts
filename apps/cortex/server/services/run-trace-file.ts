import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cortexEnv } from "../env-config.js";

/** Run ids are ULIDs / `cortex-run-…` slugs; anything else never touches the filesystem. */
const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Directories the framework tracer writes `<runId>.jsonl` into, most specific first.
 * Honors `CORTEX_TRACE_DIR`, `REACTIVE_AGENTS_TRACE_DIR`, and `REACTIVE_AGENTS_HOME/traces`
 * (matching `@reactive-agents/trace`'s `effectiveTraceDir`).
 * When `dataDir` is passed (isolated/custom Cortex storage), searches only `CORTEX_TRACE_DIR`
 * (if set) and `<dataDir>/traces`, never host `REACTIVE_AGENTS_HOME` or `~/.reactive-agents/traces`.
 */
export function traceDirs(dataDir?: string): string[] {
  const candidates: string[] = [];
  const add = (dir: string | undefined): void => {
    if (!dir) return;
    const trimmed = dir.trim();
    if (trimmed === "") return;
    const resolved = resolve(trimmed);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  add(process.env.CORTEX_TRACE_DIR);
  if (dataDir !== undefined && dataDir.trim() !== "") {
    add(join(resolve(dataDir), "traces"));
    return candidates;
  }
  const env = cortexEnv().raw;
  add(env.REACTIVE_AGENTS_TRACE_DIR);
  const raHome = env.REACTIVE_AGENTS_HOME?.trim();
  if (raHome) add(join(resolve(raHome), "traces"));
  add(join(homedir(), ".reactive-agents", "traces"));
  add(resolve(".reactive-agents", "traces"));
  return candidates;
}

/**
 * Raw framework trace (JSONL) for a run, exactly as the tracer wrote it, or
 * `undefined` when the run id is malformed or no trace file exists (tracing off,
 * or the run predates it).
 */
export function readRunTraceFile(runId: string, dirs: readonly string[] = traceDirs()): string | undefined {
  const file = findRunTraceFile(runId, dirs);
  return file === undefined ? undefined : readFileSync(file, "utf8");
}

/**
 * Path of a run's framework trace file (`<dir>/<runId>.jsonl`, first of `dirs` that has it),
 * or `undefined` when the run id is malformed or no trace file exists.
 */
export function findRunTraceFile(runId: string, dirs: readonly string[] = traceDirs()): string | undefined {
  if (!SAFE_RUN_ID.test(runId)) return undefined;
  for (const dir of dirs) {
    const file = join(dir, `${runId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** One run's trace within a delegation tree. */
export interface TreeTrace {
  readonly runId: string;
  readonly startedAt: number;
  readonly raw: string;
}

/** Upper bound for the first trace line; a longer first line is treated as unreadable. */
const FIRST_LINE_CAP = 1024 * 1024;
const FIRST_LINE_CHUNK = 8192;

/** First line of a file (bounded read, any length up to 1 MiB), parsed; `undefined` when unreadable or not JSON. */
function firstEvent(file: string): Record<string, unknown> | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(FIRST_LINE_CHUNK);
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      const nl = chunk.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(chunk.subarray(0, nl));
        break;
      }
      chunks.push(chunk);
      total += n;
      if (total > FIRST_LINE_CAP) return undefined;
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The root run's trace followed by every descendant's trace (files whose events carry
 * `rootRunId === rootRunId`, as the tracer stamps them), ordered root first, then by start time.
 * Malformed ids never touch the filesystem; returns `[]` when the root has no trace file.
 * Candidates are bounded to files modified at or after the root started, so a large trace
 * directory is not read in full.
 */
export function readRunTreeTraces(rootRunId: string, dirs: readonly string[] = traceDirs()): TreeTrace[] {
  const rootRaw = readRunTraceFile(rootRunId, dirs);
  if (rootRaw === undefined) return [];
  let rootFirst: unknown;
  try {
    rootFirst = JSON.parse(rootRaw.split("\n")[0] ?? "");
  } catch {
    return []; // unparseable root header: treat as no trace
  }
  if (rootFirst === null || typeof rootFirst !== "object") return [];
  const rootStart = Number((rootFirst as { timestamp?: unknown }).timestamp ?? 0) || 0;
  const out: TreeTrace[] = [{ runId: rootRunId, startedAt: rootStart, raw: rootRaw }];
  const seen = new Set<string>([rootRunId]);
  const kids: TreeTrace[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      if (seen.has(id) || !SAFE_RUN_ID.test(id)) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < rootStart) continue;
      } catch {
        continue;
      }
      const first = firstEvent(file);
      if (!first || first.rootRunId !== rootRunId) continue;
      seen.add(id);
      kids.push({ runId: id, startedAt: Number(first.timestamp ?? 0) || 0, raw: readFileSync(file, "utf8") });
    }
  }
  kids.sort((a, b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId));
  return [...out, ...kids];
}
