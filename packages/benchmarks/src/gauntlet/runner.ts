/**
 * Dual-Surface (SDK + Ephemeral Cortex) Multi-Model Gauntlet Runner.
 *
 * Executes Chaos Fixtures and Catalyst Reality scenarios serially (model outermost)
 * across `sdk`, `cortex`, or `both` surfaces, lints every trace with
 * `@reactive-agents/trace`, audits `~/.reactive-agents/traces/` for zero host leaks,
 * and emits structured JSON + Markdown scorecards.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  clusterTraceLintResults,
  lintTraceEvents,
  lintTraceFile,
  parseTrace,
  type TraceEvent,
  type TraceLintReport,
} from "@reactive-agents/trace";
import { runSession } from "../runner.js";
import { isSolved } from "../report-format.js";
import type { ModelVariant } from "../types.js";
import { cellError, REALITY_VARIANT, runCell, seedCell } from "../spikes/catalyst-reality/cell.js";
import { scenarioById } from "../spikes/catalyst-reality/scenarios.js";
import {
  leakReport,
  realTraceDir,
  snapshotTraceDir,
  withIsolatedHome,
} from "../spikes/catalyst-reality/trace-lint-io.js";
import {
  createChaosFixture,
  isChaosFixtureId,
  resolveGauntletTasks,
} from "./chaos-fixtures.js";
import {
  resolveGauntletCortexTrustGrants,
  runCortexCell,
  startIsolatedCortexServer,
  type CortexServerHandle,
} from "./cortex-surface.js";
import {
  buildGauntletSummary,
  extractCellTelemetry,
  renderGauntletMarkdown,
} from "./scorecard.js";
import {
  CLOUD_API_KEY_ENV_VARS,
  CLOUD_PROVIDERS,
  GauntletError,
  TIER_B_MODELS,
  TIER_C_MODELS,
  type GauntletCellResult,
  type GauntletModelSpec,
  type GauntletOptions,
  type GauntletProvider,
  type GauntletReport,
  type GauntletSurface,
  type GauntletSurfaceSelection,
  type GauntletTaskDescriptor,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 180_000;
const CLOUD_MODEL_PREFIX_RE = /^(claude-|gpt-|o1-|o3-|o4-|gemini-)/i;
const VALID_PROVIDERS: ReadonlySet<string> = new Set<GauntletProvider>([
  "anthropic",
  "openai",
  "ollama",
  "gemini",
  "litellm",
  "groq",
  "xai",
  "test",
]);

function asGauntletProvider(raw: string): GauntletProvider {
  if (!VALID_PROVIDERS.has(raw)) {
    throw new GauntletError({
      message: `Unsupported provider "${raw}". Expected one of: ${[...VALID_PROVIDERS].join(", ")}.`,
    });
  }
  return raw as GauntletProvider;
}

/** Parse a model spec string (`provider/model` or bare Ollama model name). */
export function parseModelSpec(raw: string): GauntletModelSpec {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new GauntletError({ message: "Empty model specification." });
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const provider = asGauntletProvider(trimmed.slice(0, slash).trim().toLowerCase());
    const model = trimmed.slice(slash + 1).trim();
    if (model === "") {
      throw new GauntletError({
        message: `Invalid model spec "${raw}": missing model name after "/"`,
      });
    }
    return { id: `${provider}/${model}`, provider, model };
  }
  if (trimmed === "test") {
    return { id: "test/test", provider: "test", model: "test" };
  }
  const inferredProvider: GauntletProvider = CLOUD_MODEL_PREFIX_RE.test(trimmed)
    ? trimmed.toLowerCase().startsWith("claude-")
      ? "anthropic"
      : trimmed.toLowerCase().startsWith("gemini-")
        ? "gemini"
        : "openai"
    : "ollama";
  return { id: `${inferredProvider}/${trimmed}`, provider: inferredProvider, model: trimmed };
}

/** Resolve surfaces from `"sdk" | "cortex" | "both"`. */
export function resolveSurfaces(selection: GauntletSurfaceSelection = "both"): readonly GauntletSurface[] {
  if (selection === "both") return ["sdk", "cortex"];
  return [selection];
}

/** Resolve models from explicit `--models` list or `--tier B|C`. */
export function resolveModels(opts: Pick<GauntletOptions, "models" | "tier">): readonly GauntletModelSpec[] {
  const rawList =
    opts.models && opts.models.length > 0
      ? opts.models
      : opts.tier === "C"
        ? TIER_C_MODELS
        : TIER_B_MODELS;
  return rawList.map(parseModelSpec);
}

/**
 * Enforce local-by-default policy: refuse cloud providers or cloud models
 * (and cloud API keys paired with cloud models) unless `allowCloud` is true.
 */
export function validateCloudPolicy(
  models: readonly GauntletModelSpec[],
  allowCloud: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (allowCloud) return;
  const cloudModels = models.filter(
    (m) => CLOUD_PROVIDERS.has(m.provider) || CLOUD_MODEL_PREFIX_RE.test(m.model),
  );
  if (cloudModels.length === 0) return;
  const presentKeys = CLOUD_API_KEY_ENV_VARS.filter((k) => Boolean(env[k]?.trim()));
  const keyNote = presentKeys.length > 0 ? ` (detected cloud env keys: ${presentKeys.join(", ")})` : "";
  throw new GauntletError({
    message:
      `Refusing cloud model(s) [${cloudModels.map((m) => m.id).join(", ")}]${keyNote} without --allow-cloud. ` +
      `Pass --allow-cloud to opt in to billed cloud provider calls.`,
  });
}

async function stopOllamaModel(model: string): Promise<void> {
  try {
    const proc = Bun.spawn(["ollama", "stop", model], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await Promise.race([proc.exited, Bun.sleep(5_000)]);
  } catch {
    // ollama CLI may not be installed in CI or non-Ollama environments
  }
}

function readEventsFromFile(traceFile: string | null): readonly TraceEvent[] {
  if (!traceFile || !existsSync(traceFile)) return [];
  try {
    return parseTrace(readFileSync(traceFile, "utf8")).events;
  } catch {
    return [];
  }
}

async function lintFromEventsOrFile(
  traceFile: string | null,
  events: readonly TraceEvent[],
  runId: string,
  model: string,
): Promise<TraceLintReport> {
  if (traceFile && existsSync(traceFile)) {
    return await lintTraceFile(traceFile, { runId, model });
  }
  return lintTraceEvents(events, { runId, model });
}

function recordRunIds(events: readonly TraceEvent[], sink: Set<string>): void {
  for (const e of events) {
    sink.add(e.runId);
    if (e.rootRunId !== undefined) sink.add(e.rootRunId);
  }
}

async function runChaosOnSdk(args: {
  readonly taskId: GauntletTaskDescriptor["id"];
  readonly model: GauntletModelSpec;
  readonly timeoutMs: number;
  readonly traceRoot?: string;
  readonly runIds: Set<string>;
  readonly taskMarkers: Set<string>;
}): Promise<GauntletCellResult> {
  if (!isChaosFixtureId(args.taskId)) {
    throw new GauntletError({ message: `Expected chaos fixture ID, got "${args.taskId}"` });
  }
  const fixture = createChaosFixture(args.taskId);
  args.taskMarkers.add(fixture.prompt.slice(0, 64));

  try {
    return await withIsolatedHome(async ({ traceDir }) => {
      mkdirSync(traceDir, { recursive: true });
      const modelVariant: ModelVariant =
        args.model.provider === "test"
          ? {
              id: "test",
              provider: "test",
              model: "test",
              scenarios: { [fixture.task.id]: fixture.script },
            }
          : {
              id: args.model.id,
              provider: args.model.provider,
              model: args.model.model,
            };

      const rep = await runSession({
        id: "gauntlet-chaos-sdk",
        name: "Gauntlet Chaos SDK",
        version: "1.0.0",
        taskIds: [fixture.task.id],
        tasks: [fixture.task],
        models: [modelVariant],
        harnessVariants: [REALITY_VARIANT],
        runs: 1,
        traceDir,
        concurrency: 1,
        timeoutMs: args.timeoutMs,
        logLevel: "silent",
        buildHooks: { configure: fixture.configure },
      });

      const r0 = rep.taskReports?.[0]?.runs[0];
      const rawTrace = r0?.traceId ? join(traceDir, `${r0.traceId}.jsonl`) : null;
      const traceExists = rawTrace !== null && existsSync(rawTrace);
      const events = traceExists ? readEventsFromFile(rawTrace) : [];
      recordRunIds(events, args.runIds);

      let savedTraceFile: string | null = traceExists ? rawTrace : null;
      if (args.traceRoot && traceExists && rawTrace) {
        mkdirSync(args.traceRoot, { recursive: true });
        const dest = join(args.traceRoot, `sdk-${fixture.id}-${basename(rawTrace)}`);
        copyFileSync(rawTrace, dest);
        savedTraceFile = dest;
      }

      const output = r0?.output ?? "";
      const graded = fixture.grade(output, events);
      const lintReport = await lintFromEventsOrFile(
        savedTraceFile,
        events,
        r0?.traceId ?? `sdk-${fixture.id}`,
        args.model.model,
      );
      const telemetry = extractCellTelemetry({
        acc: graded.accuracy,
        events,
        lintReport,
        tokens: r0?.tokensUsed ?? 0,
        billedTokens: r0?.billedTokens ?? null,
        durationMs: Math.round(r0?.durationMs ?? 0),
      });

      return {
        surface: "sdk",
        model: args.model.model,
        provider: args.model.provider,
        taskId: fixture.id,
        taskKind: "chaos",
        solved: graded.solved,
        status: r0?.status ?? "no-run",
        error: cellError(r0),
        output,
        gradeDetails: graded.details,
        traceFile: savedTraceFile,
        lintReport,
        telemetry,
      };
    });
  } finally {
    fixture.close();
  }
}

async function runChaosOnCortex(args: {
  readonly server: CortexServerHandle;
  readonly taskId: GauntletTaskDescriptor["id"];
  readonly model: GauntletModelSpec;
  readonly timeoutMs: number;
  readonly traceRoot?: string;
  readonly runIds: Set<string>;
  readonly taskMarkers: Set<string>;
}): Promise<{ readonly cell: GauntletCellResult; readonly timedOut: boolean }> {
  if (!isChaosFixtureId(args.taskId)) {
    throw new GauntletError({ message: `Expected chaos fixture ID, got "${args.taskId}"` });
  }
  const fixture = createChaosFixture(args.taskId);
  args.taskMarkers.add(fixture.prompt.slice(0, 64));

  try {
    const out = await runCortexCell({
      server: args.server,
      taskId: fixture.id,
      prompt: fixture.prompt,
      workspaceDir: fixture.workspaceDir,
      toolPosture: fixture.toolPosture,
      model: args.model,
      maxIterations: fixture.task.maxIterations,
      timeoutMs: args.timeoutMs,
      traceRoot: args.traceRoot,
      trustGrants: resolveGauntletCortexTrustGrants({
        taskId: fixture.id,
        toolPosture: fixture.toolPosture,
      }),
    });
    recordRunIds(out.traceEvents, args.runIds);
    const graded = fixture.grade(out.output, out.traceEvents);
    const lintReport = lintTraceEvents(out.traceEvents, {
      runId: out.runId ?? `cortex-${fixture.id}`,
      model: args.model.model,
      ...(out.traceFile ? { filePath: out.traceFile } : {}),
    });
    const telemetry = extractCellTelemetry({
      acc: graded.accuracy,
      events: out.traceEvents,
      lintReport,
      tokens: out.tokens,
      billedTokens: null,
      durationMs: out.durationMs,
    });

    return {
      timedOut: out.timedOut === true,
      cell: {
        surface: "cortex",
        model: args.model.model,
        provider: args.model.provider,
        taskId: fixture.id,
        taskKind: "chaos",
        solved: graded.solved,
        status: out.status,
        error: out.error,
        output: out.output,
        gradeDetails: graded.details,
        traceFile: out.traceFile,
        lintReport,
        telemetry,
      },
    };
  } finally {
    fixture.close();
  }
}

async function runRealityOnSdk(args: {
  readonly taskId: GauntletTaskDescriptor["id"];
  readonly model: GauntletModelSpec;
  readonly timeoutMs: number;
  readonly traceRoot?: string;
  readonly runIds: Set<string>;
  readonly taskMarkers: Set<string>;
}): Promise<GauntletCellResult> {
  const scenario = scenarioById(args.taskId);
  if (!scenario) {
    throw new GauntletError({ message: `Unknown Catalyst Reality scenario "${args.taskId}"` });
  }

  return withIsolatedHome(async ({ home, traceDir }) => {
    const cellRoot = join(home, "cells");
    mkdirSync(cellRoot, { recursive: true });
    const modelVariant: ModelVariant = {
      id: args.model.id,
      provider: args.model.provider,
      model: args.model.model,
    };
    const cell = await runCell({
      scenario,
      model: modelVariant,
      traceDir,
      cellRoot,
      timeoutMs: args.timeoutMs,
      ...(args.model.provider === "ollama"
        ? {
            modelParams: {
              ...(args.model.numCtx !== undefined ? { numCtx: args.model.numCtx } : {}),
              ...(args.model.ollamaKeepAlive !== undefined
                ? { ollamaKeepAlive: args.model.ollamaKeepAlive }
                : {}),
            },
          }
        : {}),
    });

    args.taskMarkers.add(cell.instance.task.prompt.slice(0, 64));
    const events = readEventsFromFile(cell.traceFile);
    recordRunIds(events, args.runIds);

    let savedTraceFile: string | null = cell.traceFile;
    if (args.traceRoot && cell.traceFile && existsSync(cell.traceFile)) {
      mkdirSync(args.traceRoot, { recursive: true });
      const dest = join(args.traceRoot, `sdk-${scenario.id}-${basename(cell.traceFile)}`);
      copyFileSync(cell.traceFile, dest);
      savedTraceFile = dest;
    }

    const lintReport = await lintFromEventsOrFile(
      savedTraceFile,
      events,
      cell.run?.traceId ?? `sdk-${scenario.id}`,
      args.model.model,
    );
    const acc = cell.accuracy ?? (cell.solved ? 1 : 0);
    const telemetry = extractCellTelemetry({
      acc,
      events,
      lintReport,
      tokens: cell.tokens,
      billedTokens: cell.billedTokens,
      durationMs: cell.durationMs,
    });

    return {
      surface: "sdk",
      model: args.model.model,
      provider: args.model.provider,
      taskId: scenario.id,
      taskKind: "reality",
      solved: cell.run ? isSolved(cell.run) : cell.solved,
      status: cell.status,
      error: cell.error,
      output: cell.run?.output ?? "",
      gradeDetails: `reality:${cell.status}`,
      traceFile: savedTraceFile,
      lintReport,
      telemetry,
    };
  });
}

async function runRealityOnCortex(args: {
  readonly server: CortexServerHandle;
  readonly taskId: GauntletTaskDescriptor["id"];
  readonly model: GauntletModelSpec;
  readonly timeoutMs: number;
  readonly traceRoot?: string;
  readonly runIds: Set<string>;
  readonly taskMarkers: Set<string>;
}): Promise<{ readonly cell: GauntletCellResult; readonly timedOut: boolean }> {
  const scenario = scenarioById(args.taskId);
  if (!scenario) {
    throw new GauntletError({ message: `Unknown Catalyst Reality scenario "${args.taskId}"` });
  }
  const cellDir = mkdtempSync(join(tmpdir(), `gauntlet-cortex-${scenario.id}-`));
  const workDir = join(cellDir, "work");
  mkdirSync(workDir, { recursive: true });

  try {
    const instance = scenario.make({ cellDir });
    seedCell(instance);
    args.taskMarkers.add(instance.task.prompt.slice(0, 64));

    const out = await runCortexCell({
      server: args.server,
      taskId: scenario.id,
      prompt: instance.task.prompt,
      workspaceDir: workDir,
      toolPosture: "auto",
      model: args.model,
      maxIterations: instance.task.maxIterations,
      timeoutMs: args.timeoutMs,
      traceRoot: args.traceRoot,
      trustGrants: resolveGauntletCortexTrustGrants({
        taskId: scenario.id,
        toolPosture: "auto",
      }),
    });
    recordRunIds(out.traceEvents, args.runIds);

    const solved = out.status === "completed" && out.output.trim().length > 0;
    const acc = solved ? 1 : 0;
    const lintReport = lintTraceEvents(out.traceEvents, {
      runId: out.runId ?? `cortex-${scenario.id}`,
      model: args.model.model,
      ...(out.traceFile ? { filePath: out.traceFile } : {}),
    });
    const telemetry = extractCellTelemetry({
      acc,
      events: out.traceEvents,
      lintReport,
      tokens: out.tokens,
      billedTokens: null,
      durationMs: out.durationMs,
    });

    return {
      timedOut: out.timedOut === true,
      cell: {
        surface: "cortex",
        model: args.model.model,
        provider: args.model.provider,
        taskId: scenario.id,
        taskKind: "reality",
        solved,
        status: out.status,
        error: out.error,
        output: out.output,
        gradeDetails: `cortex-reality:${out.status}`,
        traceFile: out.traceFile,
        lintReport,
        telemetry,
      },
    };
  } finally {
    rmSync(cellDir, { recursive: true, force: true });
  }
}

/**
 * Run the Dual-Surface Chaos & Cortex Gauntlet.
 *
 * Enforces local-by-default cloud refusal, runs models serially (with optional
 * `ollama stop` between models), audits `~/.reactive-agents/traces/` for zero
 * host leaks, clusters all `@reactive-agents/trace` lint reports, and optionally
 * writes JSON + Markdown scorecards.
 */
export async function runGauntlet(opts: GauntletOptions = {}): Promise<GauntletReport> {
  const startedAt = new Date().toISOString();
  const surfaces = resolveSurfaces(opts.surface ?? "both");
  const models = resolveModels(opts);
  const tasks = resolveGauntletTasks(opts.tasks ?? "all");
  const allowCloud = opts.allowCloud ?? false;
  const stopBetweenModels = opts.stopBetweenModels ?? true;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const dryRun = opts.dryRun ?? false;

  validateCloudPolicy(models, allowCloud, opts.env ?? process.env);

  const watchedTraceDir = realTraceDir();
  const beforeSnapshot = snapshotTraceDir(watchedTraceDir);
  const cells: GauntletCellResult[] = [];
  const runIds = new Set<string>();
  const taskMarkers = new Set<string>();

  if (!dryRun) {
    for (let mIdx = 0; mIdx < models.length; mIdx++) {
      const model = models[mIdx]!;
      for (const surface of surfaces) {
        if (surface === "sdk") {
          for (const task of tasks) {
            const cell =
              task.kind === "chaos"
                ? await runChaosOnSdk({
                    taskId: task.id,
                    model,
                    timeoutMs,
                    traceRoot: opts.traceRoot,
                    runIds,
                    taskMarkers,
                  })
                : await runRealityOnSdk({
                    taskId: task.id,
                    model,
                    timeoutMs,
                    traceRoot: opts.traceRoot,
                    runIds,
                    taskMarkers,
                  });
            cells.push(cell);
          }
        } else {
          let server = await startIsolatedCortexServer({
            bootTimeoutMs: opts.cortexBootTimeoutMs,
            repoRoot: opts.repoRoot,
          });
          try {
            for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
              const task = tasks[tIdx]!;
              const outcome =
                task.kind === "chaos"
                  ? await runChaosOnCortex({
                      server,
                      taskId: task.id,
                      model,
                      timeoutMs,
                      traceRoot: opts.traceRoot,
                      runIds,
                      taskMarkers,
                    })
                  : await runRealityOnCortex({
                      server,
                      taskId: task.id,
                      model,
                      timeoutMs,
                      traceRoot: opts.traceRoot,
                      runIds,
                      taskMarkers,
                    });
              cells.push(outcome.cell);
              if (outcome.timedOut && tIdx < tasks.length - 1) {
                await server.stop();
                server = await startIsolatedCortexServer({
                  bootTimeoutMs: opts.cortexBootTimeoutMs,
                  repoRoot: opts.repoRoot,
                });
              }
            }
          } finally {
            await server.stop();
          }
        }
      }

      if (stopBetweenModels && model.provider === "ollama" && mIdx < models.length - 1) {
        await stopOllamaModel(model.model);
      }
    }
  }

  const leaks = leakReport(beforeSnapshot, watchedTraceDir, {
    runIds,
    taskMarkers: [...taskMarkers],
  });
  const clusterSummary = clusterTraceLintResults(cells.map((c) => c.lintReport));
  const summary = buildGauntletSummary(cells, leaks, clusterSummary);

  const report: GauntletReport = {
    version: "1.0.0",
    dryRun,
    startedAt,
    finishedAt: new Date().toISOString(),
    surfaces,
    models,
    tasks,
    cells,
    summary,
  };

  if (opts.outPath) {
    mkdirSync(dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.markdownOutPath) {
    mkdirSync(dirname(opts.markdownOutPath), { recursive: true });
    writeFileSync(opts.markdownOutPath, renderGauntletMarkdown(report), "utf8");
  }

  return report;
}
