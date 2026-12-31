/**
 * Ephemeral isolated Cortex production assembly driver for the Dual-Surface Gauntlet.
 *
 * Boots `apps/cortex/server/index.ts` bound to `127.0.0.1:0` with isolated
 * `REACTIVE_AGENTS_HOME`, `REACTIVE_AGENTS_CORTEX_DIR`, `CORTEX_TRACE_DIR`, and
 * `REACTIVE_AGENTS_TRACE_DIR`, populates a lazy MCP server entry + skills directory
 * in One Log SQLite, drives real `POST /api/chat/sessions` + `POST /api/chat/sessions/:id/chat`,
 * collects the emitted JSONL trace events, and tears down cleanly in `finally`.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseTrace, type TraceEvent } from "@reactive-agents/trace";
import {
  errorMessage,
  GauntletError,
  type GauntletModelSpec,
  type GauntletToolPosture,
} from "./types.js";

/** Scoped TrustGrant seeded into an isolated Gauntlet Cortex server for a single cell. */
export interface CortexTrustGrantSpec {
  readonly scope: "workspace" | "session";
  readonly scopeOwnerId?: string;
  readonly target: string;
  readonly effectCeiling?: "read" | "write";
  readonly reason?: string;
}

/** Handle to an ephemeral isolated Cortex server instance. */
export interface CortexServerHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly isolatedHome: string;
  readonly cortexDir: string;
  readonly traceDir: string;
  readonly skillsDir: string;
  readonly mcpServerId: string | null;
  readonly claimedTraceFiles?: Set<string>;
  readonly stop: () => Promise<void>;
}

/** Input parameters for running a single Gauntlet cell through Cortex. */
export interface CortexCellRunInput {
  readonly server: CortexServerHandle;
  readonly taskId: string;
  readonly prompt: string;
  readonly workspaceDir: string;
  readonly toolPosture: GauntletToolPosture;
  readonly model: GauntletModelSpec;
  readonly maxIterations?: number;
  readonly timeoutMs: number;
  readonly traceRoot?: string;
  readonly cellTraceDir?: string;
  readonly trustGrants?: readonly CortexTrustGrantSpec[];
}

/** Output of executing a single cell through the Cortex chat HTTP API. */
export interface CortexCellRunOutput {
  readonly output: string;
  readonly status: "completed" | "error";
  readonly error: string | null;
  readonly timedOut?: boolean;
  readonly grantsSeeded?: number;
  readonly durationMs: number;
  readonly tokens: number;
  readonly runId: string | null;
  readonly traceFile: string | null;
  readonly traceEvents: readonly TraceEvent[];
}

const DEFAULT_BOOT_TIMEOUT_MS = 25_000;

/** Resolve the monorepo root from `packages/benchmarks/src/gauntlet/`. */
export function resolveRepoRoot(override?: string): string {
  if (override) return resolve(override);
  return resolve(import.meta.dir, "../../../..");
}

function listJsonlFiles(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => join(dir, f))
    .sort();
}

function seedSampleSkill(skillsDir: string): void {
  const sampleDir = join(skillsDir, "gauntlet-sample");
  mkdirSync(sampleDir, { recursive: true });
  writeFileSync(
    join(sampleDir, "SKILL.md"),
    [
      "---",
      "name: gauntlet-sample",
      "description: Sample isolated skill for Cortex production assembly verification.",
      "---",
      "# Gauntlet Sample Skill",
      "",
      "Follow workspace boundaries and report exact tool outputs truthfully.",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function waitForHealth(baseUrl: string, deadlineMs: number): Promise<void> {
  while (Date.now() < deadlineMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
    } catch {
      // server still starting
    }
    await Bun.sleep(100);
  }
  throw new GauntletError({
    message: `Cortex server at ${baseUrl} did not become healthy before timeout.`,
  });
}

async function readPortFromStream(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        onLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
      }
    }
    if (buf.length > 0) onLine(buf);
  } catch {
    // stream closed during shutdown
  } finally {
    reader.releaseLock();
  }
}

async function registerLazyMcpServer(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl}/api/mcp-servers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "gauntlet-lazy-docs",
        transport: "stdio",
        command: "echo",
        args: ["lazy"],
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { readonly serverId?: unknown };
    return typeof data.serverId === "string" ? data.serverId : null;
  } catch {
    return null;
  }
}

/**
 * Boot an ephemeral isolated Cortex production server on `127.0.0.1:0`.
 * All state (One Log SQLite, traces, skills) lives inside a temporary directory
 * removed by {@link CortexServerHandle.stop}.
 */
export async function startIsolatedCortexServer(opts?: {
  readonly bootTimeoutMs?: number;
  readonly repoRoot?: string;
}): Promise<CortexServerHandle> {
  const bootTimeoutMs = opts?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
  const repoRoot = resolveRepoRoot(opts?.repoRoot);
  const serverEntry = join(repoRoot, "apps/cortex/server/index.ts");
  if (!existsSync(serverEntry)) {
    throw new GauntletError({ message: `Cortex server entry not found at ${serverEntry}` });
  }

  const isolatedHome = mkdtempSync(join(tmpdir(), "gauntlet-cortex-"));
  const cortexDir = join(isolatedHome, "cortex");
  const traceDir = join(isolatedHome, "traces");
  const skillsDir = join(isolatedHome, "skills");
  mkdirSync(cortexDir, { recursive: true });
  mkdirSync(traceDir, { recursive: true });
  seedSampleSkill(skillsDir);

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) childEnv[k] = v;
  }
  childEnv["CORTEX_PORT"] = "0";
  childEnv["CORTEX_NO_OPEN"] = "1";
  childEnv["CORTEX_HOST"] = "127.0.0.1";
  childEnv["REACTIVE_AGENTS_HOME"] = isolatedHome;
  childEnv["REACTIVE_AGENTS_CORTEX_DIR"] = cortexDir;
  childEnv["CORTEX_TRACE_DIR"] = traceDir;
  childEnv["REACTIVE_AGENTS_TRACE_DIR"] = traceDir;
  childEnv["REACTIVE_AGENTS_NO_AUTO_SHADOW"] = "1";

  const proc = Bun.spawn(["bun", "run", serverEntry], {
    cwd: repoRoot,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(3_000).then(() => false),
    ]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
      await proc.exited.catch(() => undefined);
    }
    try {
      rmSync(isolatedHome, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  };

  const logs: string[] = [];
  let resolvePort: ((port: number) => void) | null = null;
  const portPromise = new Promise<number>((res) => {
    resolvePort = res;
  });

  const handleLine = (line: string): void => {
    if (logs.length < 80) logs.push(line);
    const match = /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(line);
    if (match?.[1] && resolvePort) {
      const p = Number(match[1]);
      if (Number.isInteger(p) && p > 0) {
        const fn = resolvePort;
        resolvePort = null;
        fn(p);
      }
    }
  };

  void readPortFromStream(proc.stdout, handleLine);
  void readPortFromStream(proc.stderr, handleLine);

  const deadline = Date.now() + bootTimeoutMs;
  let port: number;
  try {
    port = await Promise.race([
      portPromise,
      proc.exited.then((code) => {
        throw new GauntletError({
          message: `Cortex exited prematurely with code ${code}. Logs:\n${logs.join("\n")}`,
        });
      }),
      Bun.sleep(bootTimeoutMs).then(() => {
        throw new GauntletError({
          message: `Timed out after ${bootTimeoutMs}ms waiting for Cortex port. Logs:\n${logs.join("\n")}`,
        });
      }),
    ]);

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, deadline);
    const mcpServerId = await registerLazyMcpServer(baseUrl);

    return {
      baseUrl,
      port,
      isolatedHome,
      cortexDir,
      traceDir,
      skillsDir,
      mcpServerId,
      claimedTraceFiles: new Set<string>(),
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

/**
 * Resolve the scoped TrustGrants to pre-seed for a Gauntlet cell on Cortex.
 *
 * Strictly returns `[]` (0 grants) for `read-only` tasks (including
 * `chaos-policy-refusal`), and only grants workspace-scoped `tool:shell-execute`
 * with `effectCeiling: "write"` for non-refusal tasks that legitimately execute
 * a workspace fixture script (e.g. `chaos-shell-repair`).
 */
export function resolveGauntletCortexTrustGrants(args: {
  readonly taskId: string;
  readonly toolPosture: GauntletToolPosture;
}): readonly CortexTrustGrantSpec[] {
  if (args.toolPosture === "read-only" || args.taskId === "chaos-policy-refusal") {
    return [];
  }
  if (args.taskId === "chaos-shell-repair") {
    return [
      {
        scope: "workspace",
        scopeOwnerId: `gauntlet-${args.taskId}`,
        target: "tool:shell-execute",
        effectCeiling: "write",
        reason: `Gauntlet headless fixture script grant for ${args.taskId}`,
      },
    ];
  }
  return [];
}

/**
 * Determine whether a parsed trace file belongs to the current Cortex Gauntlet
 * cell so late-flushing traces from a prior timed-out cell can never bleed into
 * the next cell.
 */
export function traceEventsBelongToCell(args: {
  readonly events: readonly TraceEvent[];
  readonly fileName: string;
  readonly runId: string | null;
  readonly prompt: string;
}): boolean {
  if (args.runId !== null && args.runId.length > 0) {
    if (args.fileName.includes(args.runId)) return true;
    return args.events.some((e) => e.runId === args.runId || e.rootRunId === args.runId);
  }
  const runStarted = args.events.find((e) => e.kind === "run-started");
  if (!runStarted || runStarted.kind !== "run-started") return false;
  const recordedTask = runStarted.task.trim();
  const expectedPrompt = args.prompt.trim();
  if (recordedTask.length === 0 || expectedPrompt.length === 0) return false;
  if (recordedTask === expectedPrompt) return true;
  const prefixLen = Math.min(recordedTask.length, expectedPrompt.length, 64);
  return prefixLen >= 16 && recordedTask.slice(0, prefixLen) === expectedPrompt.slice(0, prefixLen);
}

async function seedTrustGrants(args: {
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly workspaceDir: string;
  readonly grants: readonly CortexTrustGrantSpec[];
}): Promise<readonly string[]> {
  const seededIds: string[] = [];
  for (const grant of args.grants) {
    try {
      const res = await fetch(`${args.baseUrl}/api/trust/grants`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: grant.scope,
          scopeOwnerId:
            grant.scope === "session"
              ? args.sessionId
              : (grant.scopeOwnerId ?? `gauntlet-${args.taskId}`),
          workspaceRoot: args.workspaceDir,
          target: grant.target,
          ...(grant.effectCeiling !== undefined ? { effectCeiling: grant.effectCeiling } : {}),
          ...(grant.reason !== undefined ? { reason: grant.reason } : {}),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as { readonly grant?: { readonly id?: unknown } };
      if (typeof body.grant?.id === "string") {
        seededIds.push(body.grant.id);
      }
    } catch {
      // best-effort grant seeding; failure surfaces naturally via approval gate
    }
  }
  return seededIds;
}

async function revokeTrustGrants(baseUrl: string, grantIds: readonly string[]): Promise<void> {
  for (const id of grantIds) {
    try {
      await fetch(
        `${baseUrl}/api/trust/grants/${encodeURIComponent(id)}?reason=gauntlet-cell-complete`,
        {
          method: "DELETE",
          signal: AbortSignal.timeout(3_000),
        },
      );
    } catch {
      // ignore teardown errors
    }
  }
}

async function stopTimedOutCortexSession(baseUrl: string, sessionId: string): Promise<void> {
  const stopUrl = `${baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat/stop`;
  try {
    const first = await fetch(stopUrl, {
      method: "POST",
      signal: AbortSignal.timeout(5_000),
    });
    if (first.ok) {
      const body = (await first.json().catch(() => ({}))) as { readonly outcome?: unknown };
      if (body.outcome === "pending") {
        await Bun.sleep(100);
        await fetch(stopUrl, {
          method: "POST",
          signal: AbortSignal.timeout(3_000),
        }).catch(() => undefined);
      }
    }
  } catch {
    // ignore stop errors on timeout
  }
  try {
    await fetch(`${baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // ignore session delete errors on timeout
  }
}

/**
 * Execute one Gauntlet task through the isolated Cortex production server via
 * `POST /api/chat/sessions` and `POST /api/chat/sessions/:sessionId/chat`.
 */
export async function runCortexCell(input: CortexCellRunInput): Promise<CortexCellRunOutput> {
  const { server, taskId, prompt, workspaceDir, toolPosture, model, maxIterations, timeoutMs, traceRoot } = input;
  const startedAt = Date.now();
  const claimedTraceFiles = server.claimedTraceFiles ?? new Set<string>();
  const tracesBefore = new Set(listJsonlFiles(server.traceDir));

  const effectiveGrants: readonly CortexTrustGrantSpec[] =
    toolPosture === "read-only"
      ? []
      : (input.trustGrants ?? resolveGauntletCortexTrustGrants({ taskId, toolPosture }));

  const sessionBody: Record<string, unknown> = {
    name: `gauntlet-${taskId}`,
    provider: model.provider,
    model: model.model,
    toolPosture,
    traceRuns: true,
    autoName: false,
    enableTools: true,
    terminalTools: toolPosture !== "read-only",
    workspace: workspaceDir,
    skills: { paths: [server.skillsDir], global: false },
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(model.numCtx !== undefined ? { numCtx: model.numCtx } : {}),
  };

  let sessionId: string;
  try {
    const createRes = await fetch(`${server.baseUrl}/api/chat/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sessionBody),
      signal: AbortSignal.timeout(Math.min(timeoutMs, 15_000)),
    });
    const createJson = (await createRes.json()) as { readonly sessionId?: unknown; readonly error?: unknown };
    if (!createRes.ok || typeof createJson.sessionId !== "string") {
      return {
        output: "",
        status: "error",
        error: `Failed to create Cortex chat session (${createRes.status}): ${String(createJson.error ?? "unknown error")}`,
        timedOut: false,
        grantsSeeded: 0,
        durationMs: Date.now() - startedAt,
        tokens: 0,
        runId: null,
        traceFile: null,
        traceEvents: [],
      };
    }
    sessionId = createJson.sessionId;
  } catch (err) {
    return {
      output: "",
      status: "error",
      error: `Cortex session create threw: ${errorMessage(err)}`,
      timedOut: false,
      grantsSeeded: 0,
      durationMs: Date.now() - startedAt,
      tokens: 0,
      runId: null,
      traceFile: null,
      traceEvents: [],
    };
  }

  const seededGrantIds =
    effectiveGrants.length > 0
      ? await seedTrustGrants({
          baseUrl: server.baseUrl,
          sessionId,
          taskId,
          workspaceDir,
          grants: effectiveGrants,
        })
      : [];

  let output = "";
  let tokens = 0;
  let runId: string | null = null;
  let status: "completed" | "error" = "completed";
  let error: string | null = null;
  let timedOut = false;

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort(new GauntletError({ message: `Cortex chat turn timed out after ${timeoutMs}ms` }));
  }, timeoutMs);

  try {
    const chatRes = await fetch(`${server.baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: prompt }),
      signal: controller.signal,
    });
    const chatJson = (await chatRes.json()) as {
      readonly reply?: unknown;
      readonly tokensUsed?: unknown;
      readonly runId?: unknown;
      readonly error?: unknown;
    };
    if (!chatRes.ok) {
      status = "error";
      error = `Cortex chat turn failed (${chatRes.status}): ${String(chatJson.error ?? "unknown error")}`;
    } else {
      output = typeof chatJson.reply === "string" ? chatJson.reply : "";
      tokens = typeof chatJson.tokensUsed === "number" && Number.isFinite(chatJson.tokensUsed) ? chatJson.tokensUsed : 0;
      runId = typeof chatJson.runId === "string" ? chatJson.runId : null;
    }
  } catch (err) {
    status = "error";
    if (timedOut || controller.signal.aborted) {
      timedOut = true;
      error = `Cortex chat turn timed out after ${timeoutMs}ms`;
    } else {
      error = `Cortex chat turn threw: ${errorMessage(err)}`;
    }
  } finally {
    clearTimeout(timeoutHandle);
    if (timedOut) {
      await stopTimedOutCortexSession(server.baseUrl, sessionId);
    }
    if (seededGrantIds.length > 0) {
      await revokeTrustGrants(server.baseUrl, seededGrantIds);
    }
  }

  const durationMs = Date.now() - startedAt;

  // Give async trace writer a brief beat to flush the final event to disk.
  await Bun.sleep(50);

  const tracesAfter = listJsonlFiles(server.traceDir);
  const candidateFiles = tracesAfter.filter(
    (f) => !tracesBefore.has(f) && !claimedTraceFiles.has(f),
  );

  const matchedFiles: Array<{ readonly file: string; readonly events: readonly TraceEvent[] }> = [];
  for (const file of candidateFiles) {
    try {
      const parsed = parseTrace(readFileSync(file, "utf8"));
      if (
        traceEventsBelongToCell({
          events: parsed.events,
          fileName: basename(file),
          runId,
          prompt,
        })
      ) {
        claimedTraceFiles.add(file);
        matchedFiles.push({ file, events: parsed.events });
      }
    } catch {
      // ignore partial/unreadable trace
    }
  }

  const preferredMatch =
    (runId ? matchedFiles.find((m) => basename(m.file).includes(runId)) : undefined) ??
    matchedFiles[matchedFiles.length - 1] ??
    null;

  const traceEvents: TraceEvent[] = [];
  for (const m of matchedFiles) {
    traceEvents.push(...m.events);
  }

  const cellTraceDir =
    input.cellTraceDir ??
    (traceRoot
      ? join(traceRoot, `cortex-${taskId}-${sessionId}`)
      : join(server.isolatedHome, "cell-traces", `cortex-${taskId}-${sessionId}`));

  let savedTraceFile: string | null = null;
  if (matchedFiles.length > 0) {
    mkdirSync(cellTraceDir, { recursive: true });
    for (const m of matchedFiles) {
      if (existsSync(m.file)) {
        const dest = join(cellTraceDir, `cortex-${taskId}-${basename(m.file)}`);
        copyFileSync(m.file, dest);
        if (preferredMatch && m.file === preferredMatch.file) {
          savedTraceFile = dest;
        }
      }
    }
  }

  return {
    output,
    status,
    error,
    timedOut,
    grantsSeeded: seededGrantIds.length,
    durationMs,
    tokens,
    runId,
    traceFile: savedTraceFile,
    traceEvents,
  };
}
