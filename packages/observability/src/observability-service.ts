import { Effect, Context, Layer, Ref } from "effect";
import type { LogLevel, Metric, AgentStateSnapshot, Span, LogEntry, SpanStatus } from "./types.js";
import { ExporterError } from "./errors.js";
import { makeTracer } from "./tracing/tracer.js";
import { makeStructuredLogger } from "./logging/structured-logger.js";
import { makeMetricsCollector, MetricsCollectorTag } from "./metrics/metrics-collector.js";
import { makeStateInspector } from "./debugging/state-inspector.js";
import {
  makeConsoleExporter,
  makeFileExporter,
  makeLiveLogWriter,
  OTLP_INSTALL_HINT,
  setupOTLPExporterEffect,
} from "./exporters/index.js";
import type { ConsoleExporterOptions, FileExporterOptions, OTLPExporterConfig } from "./exporters/index.js";
import { buildDashboardData, type DashboardData } from "./exporters/console-exporter.js";
import { defaultRedactors } from "./redaction/index.js";
import type { Redactor } from "./redaction/index.js";

// ─── Verbosity / Exporter Config ───

/**
 * Logging verbosity level for observability output.
 *
 * @remarks
 * - `minimal`: Instrumentation only; no console logs, spans, or metrics dashboard on flush
 * - `normal`: Standard logs with phase boundaries and tool calls
 * - `verbose`: Detailed logs including thought traces and LLM requests
 * - `debug`: Full debug output with all internal state changes
 */
export type VerbosityLevel =
  /** Instrumentation only; no console output on flush. */
  | "minimal"
  /** Standard logs with phase boundaries and tool calls. */
  | "normal"
  /** Detailed logs including thought traces and LLM requests. */
  | "verbose"
  /** Full debug output with all internal state changes. */
  | "debug";

/**
 * Configuration for observability exporters (console, file, live streaming).
 *
 * @example
 * ```typescript
 * const config: ExporterConfig = {
 *   console: { colorize: true },
 *   file: { filePath: "./logs/execution.jsonl" },
 *   verbosity: "verbose",
 *   live: true,
 * };
 * ```
 */
export type ExporterConfig = {
  /**
   * Identity stamped onto every log entry this service writes, alongside the
   * live trace/span ids. `LogEntry` has declared `agentId`/`sessionId` since it
   * was written and nothing populated them, so `getLogs({ agentId })` filtered
   * on a permanently-undefined field and matched nothing. Supplying these makes
   * that filter real and makes each log line joinable to its span.
   */
  readonly agentId?: string;
  readonly sessionId?: string;

  /**
   * Console exporter options for pretty-printing to stdout.
   * Set to `false` to disable console output.
   *
   * @default `{ colorize: true }`
   */
  readonly console?: ConsoleExporterOptions | false;

  /**
   * File exporter options for JSONL output to disk.
   * Set to `false` to disable file output.
   *
   * @default disabled
   */
  readonly file?: FileExporterOptions | false;

  /**
   * Verbosity level for structured log output. An explicit value always wins.
   *
   * When absent, the default depends on stdout (see {@link resolveVerbosity}):
   * an interactive terminal gets `"normal"`; a non-TTY stdout (server, pipe,
   * CI, an app embedding the library) resolves to `"minimal"` for narration
   * while warning and error log entries still print, so an embedded agent
   * stays quiet unless something goes wrong.
   *
   * @default "normal" on a TTY, warnings/errors only otherwise
   */
  readonly verbosity?: VerbosityLevel;

  /**
   * Stream logs in real-time to exporters during execution.
   * When `false`, logs are buffered and exported on `flush()`.
   *
   * @default false
   */
  readonly live?: boolean;

  /**
   * OTLP exporter configuration for sending spans/metrics to OTel-compatible backends.
   * When provided, registers a global TracerProvider with OTLP HTTP exporters.
   *
   * @example
   * ```typescript
   * { otlp: { endpoint: "http://localhost:4318" } }
   * ```
   */
  readonly otlp?: OTLPExporterConfig;

  /**
   * Custom secret redactors appended to the default OWASP-aligned set
   * (anthropic / openai / github / jwt / aws / google API keys). Defaults
   * always run first, then user-supplied patterns. Set to an empty array
   * to *replace* — not extend — defaults; that is discouraged.
   *
   * Applied to every log message and string-valued metadata field before
   * the entry is persisted or sent to the live writer. Phase 0 S0.3.
   *
   * @default `defaultRedactors` (always-on, 8 default patterns)
   */
  readonly redactors?: readonly Redactor[];
};

// ─── Service Tag ───

/** Runtime status of the optional OTLP exporter configured on this service. */
export type OTLPStatus = {
  readonly active: boolean;
  readonly error?: string;
};

/**
 * Observability service for tracing, logging, metrics collection, and state snapshots.
 *
 * Provides a unified interface for monitoring agent execution with support for:
 * - Distributed tracing (trace IDs, spans, parent-child relationships)
 * - Structured logging at multiple verbosity levels
 * - Metrics collection (counters, histograms, gauges)
 * - Real-time log streaming and post-execution export
 * - Agent state snapshots for debugging
 *
 * @remarks
 * The service is auto-subscribed to EventBus events and automatically tracks
 * phase timing, tool execution, and LLM requests without manual instrumentation.
 *
 * @see {@link ExporterConfig} for exporter options
 * @see {@link VerbosityLevel} for log output detail levels
 */
export class ObservabilityService extends Context.Tag("ObservabilityService")<
  ObservabilityService,
  {
    /**
     * Wrap an Effect with distributed tracing.
     *
     * Creates a new span under the current trace context, executes the effect,
     * and automatically records span completion/failure. Increments span counters.
     *
     * @param name - Span name (e.g., "guardrail-check", "llm-request")
     * @param effect - Effect to wrap with tracing
     * @param attributes - Optional span attributes for correlation and debugging
     * @returns Effect with the same success/error type, wrapped in a span
     *
     * @example
     * ```typescript
     * obs.withSpan("my-operation", Effect.promise(() => fetch(url)), {
     *   url,
     *   method: "GET",
     * })
     * ```
     */
    readonly withSpan: <A, E>(
      name: string,
      effect: Effect.Effect<A, E>,
      attributes?: Record<string, unknown>,
    ) => Effect.Effect<A, E>;

    /**
     * Get the current distributed trace context (trace ID, span ID, parent).
     *
     * @returns Object with `traceId` (string), `spanId` (string), and optional `parentSpanId`
     *
     * @example
     * ```typescript
     * const { traceId, spanId } = yield* obs.getTraceContext();
     * ```
     */
    readonly getTraceContext: () => Effect.Effect<
      { traceId: string; spanId: string; parentSpanId?: string },
      never
    >;

    /**
     * Log a message at a specific level.
     *
     * @param level - Log level: "debug" | "info" | "warn" | "error"
     * @param message - Log message text
     * @param metadata - Optional metadata object for structured logging
     *
     * @example
     * ```typescript
     * yield* obs.log("info", "Agent started", { agentId, provider: "anthropic" });
     * ```
     */
    readonly log: (
      level: LogLevel,
      message: string,
      metadata?: Record<string, unknown>,
    ) => Effect.Effect<void, never>;

    /**
     * Log a debug-level message.
     *
     * Only shown when verbosity is "debug".
     *
     * @param message - Debug message
     * @param metadata - Optional metadata
     */
    readonly debug: (
      message: string,
      metadata?: Record<string, unknown>,
    ) => Effect.Effect<void, never>;

    /**
     * Log an info-level message.
     *
     * Shown when verbosity is "normal", "verbose", or "debug".
     *
     * @param message - Info message
     * @param metadata - Optional metadata
     */
    readonly info: (
      message: string,
      metadata?: Record<string, unknown>,
    ) => Effect.Effect<void, never>;

    /**
     * Log a warning-level message.
     *
     * Shown at all verbosity levels except "minimal".
     *
     * @param message - Warning message
     * @param metadata - Optional metadata
     */
    readonly warn: (
      message: string,
      metadata?: Record<string, unknown>,
    ) => Effect.Effect<void, never>;

    /**
     * Log an error-level message.
     *
     * Shown at all verbosity levels except "minimal".
     *
     * @param message - Error message
     * @param error - Optional error object to log
     * @param metadata - Optional metadata
     *
     * @example
     * ```typescript
     * yield* obs.error("Tool execution failed", err, { toolName, args });
     * ```
     */
    readonly error: (
      message: string,
      error?: unknown,
      metadata?: Record<string, unknown>,
    ) => Effect.Effect<void, never>;

    /**
     * Increment a counter metric.
     *
     * @param name - Metric name (e.g., "tool.calls", "llm.requests")
     * @param value - Amount to increment by. Default: 1
     * @param labels - Optional dimension labels (e.g., { provider: "anthropic" })
     *
     * @example
     * ```typescript
     * yield* obs.incrementCounter("tool.calls", 1, { toolName: "web-search" });
     * ```
     */
    readonly incrementCounter: (
      name: string,
      value?: number,
      labels?: Record<string, string>,
    ) => Effect.Effect<void, never>;

    /**
     * Record a histogram value (for latency, size distributions).
     *
     * @param name - Metric name (e.g., "llm.latency.ms", "tool.execution.time")
     * @param value - Value to record
     * @param labels - Optional dimension labels
     *
     * @example
     * ```typescript
     * const latencyMs = Date.now() - startTime;
     * yield* obs.recordHistogram("llm.latency.ms", latencyMs, { model: "claude-3" });
     * ```
     */
    readonly recordHistogram: (
      name: string,
      value: number,
      labels?: Record<string, string>,
    ) => Effect.Effect<void, never>;

    /**
     * Set a gauge metric (point-in-time value).
     *
     * @param name - Metric name (e.g., "agent.tokens.used", "queue.depth")
     * @param value - Gauge value
     * @param labels - Optional dimension labels
     *
     * @example
     * ```typescript
     * yield* obs.setGauge("agent.tokens.used", totalTokens, { agentId });
     * ```
     */
    readonly setGauge: (
      name: string,
      value: number,
      labels?: Record<string, string>,
    ) => Effect.Effect<void, never>;

    /**
     * Retrieve metrics filtered by name, time range, or labels.
     *
     * @param filter - Optional filter object with `name`, `startTime`, `endTime`
     * @returns Array of Metric objects matching the filter
     *
     * @example
     * ```typescript
     * const metrics = yield* obs.getMetrics({
     *   name: "llm.latency.ms",
     *   startTime: new Date(Date.now() - 60000),
     * });
     * ```
     */
    readonly getMetrics: (filter?: {
      name?: string;
      startTime?: Date;
      endTime?: Date;
    }) => Effect.Effect<readonly Metric[], never>;

    /**
     * Retrieve logs filtered by level, agent ID, or limit.
     *
     * @param filter - Optional filter with `level`, `agentId`, `limit` (max entries)
     * @returns Array of LogEntry objects matching the filter
     *
     * @example
     * ```typescript
     * const errors = yield* obs.getLogs({
     *   level: "error",
     *   agentId: "my-agent",
     *   limit: 100,
     * });
     * ```
     */
    readonly getLogs: (filter?: {
      level?: LogLevel;
      agentId?: string;
      limit?: number;
    }) => Effect.Effect<readonly LogEntry[], never>;

    /**
     * Retrieve spans filtered by name or status.
     *
     * @param filter - Optional filter with `name` or `status` ("success" | "error" | "cancelled")
     * @returns Array of Span objects matching the filter
     *
     * @example
     * ```typescript
     * const errorSpans = yield* obs.getSpans({ status: "error" });
     * ```
     */
    readonly getSpans: (filter?: {
      name?: string;
      status?: SpanStatus;
    }) => Effect.Effect<readonly Span[], never>;

    /**
     * Capture a snapshot of agent state for debugging.
     *
     * Records the provided state along with timestamp and trace context.
     * Can be used to capture decision points, context windows, or intermediate results.
     *
     * @param agentId - ID of the agent
     * @param state - Partial agent state to capture (merged with defaults)
     * @returns Complete AgentStateSnapshot with metadata
     *
     * @example
     * ```typescript
     * const snapshot = yield* obs.captureSnapshot("agent-1", {
     *   phase: "think",
     *   contextTokens: 2048,
     *   thoughtChain: ["step1", "step2"],
     * });
     * ```
     */
    readonly captureSnapshot: (
      agentId: string,
      state: Partial<AgentStateSnapshot>,
    ) => Effect.Effect<AgentStateSnapshot, never>;

    /**
     * Retrieve snapshots for a specific agent.
     *
     * @param agentId - Agent ID to query
     * @param limit - Maximum number of snapshots to return. @default 100
     * @returns Array of AgentStateSnapshot objects, most recent first
     *
     * @example
     * ```typescript
     * const snapshots = yield* obs.getSnapshots("agent-1", 50);
     * ```
     */
    readonly getSnapshots: (
      agentId: string,
      limit?: number,
    ) => Effect.Effect<readonly AgentStateSnapshot[], never>;

    /**
     * Export all buffered logs, spans, and metrics to configured exporters.
     *
     * Called automatically at agent completion when exporters are enabled.
     * When `live: true` in ExporterConfig, logs stream during execution;
     * `flush()` finalizes remaining data and metrics dashboard.
     *
     * @throws {@link ExporterError} if file I/O or exporter fails
     *
     * @example
     * ```typescript
     * yield* obs.flush(); // Write all data to console and/or file
     * ```
     */
    readonly flush: () => Effect.Effect<void, ExporterError>;

    /**
     * Get the configured verbosity level.
     *
     * @returns Current verbosity level from ExporterConfig
     *
     * @example
     * ```typescript
     * const level = obs.verbosity(); // "normal"
     * if (level === "debug") { ... }
     * ```
     */
    readonly verbosity: () => VerbosityLevel;

    /**
     * Build the current DashboardData snapshot from buffered metrics without
     * printing anything. Used by a sub-agent's caller to roll its dashboard
     * up into the parent's single end-of-run print, instead of the child
     * printing its own.
     *
     * @returns DashboardData built from whatever metrics have been recorded so far
     */
    readonly getDashboardData: () => Effect.Effect<DashboardData, never>;

    /**
     * Attach sub-agent dashboard entries drained from the run's
     * `ChildDashboardRegistry` so the NEXT `flush()` call prints them as
     * nested "Sub-agent: <name>" sections underneath this service's own
     * dashboard — instead of each sub-agent printing its own. Called once by
     * the ROOT's `execution-engine.ts`, right before its own `flush()`.
     *
     * @param children - `{name, data, parentName?}` entries; `data` is the
     * opaque `DashboardData` a sub-agent captured via its own
     * `getDashboardData()`. `parentName` (present for a grandchild or deeper)
     * is the immediate parent sub-agent's name, so the console exporter can
     * render lineage instead of a misleading flat sibling list.
     */
    readonly attachChildren: (
      children: readonly {
        readonly name: string;
        readonly data: unknown;
        readonly parentName?: string;
      }[],
    ) => Effect.Effect<void, never>;

    /**
     * Report the initialization status of the optional OTLP exporter.
     * Returns `undefined` when OTLP was not configured.
     */
    readonly getOTLPStatus?: () => Effect.Effect<OTLPStatus | undefined, never>;
  }
>() {}

// ─── Live Implementation ───

/**
 * Host facts the service reads at construction. Injectable so tests can pin
 * both TTY states; production callers omit it.
 */
export type ObservabilityEnvironment = {
  /**
   * Whether stdout is an interactive terminal. Absent: reads
   * `process.stdout.isTTY` (works on Bun and Node).
   */
  readonly stdoutIsTTY?: () => boolean;
};

/** `true` when stdout is an interactive terminal (Bun and Node). */
export const stdoutIsTTY = (): boolean => Boolean(process.stdout?.isTTY);

/**
 * Resolve the effective verbosity. An explicit level always wins. When unset,
 * an interactive terminal gets `"normal"` and a non-TTY stdout (server, pipe,
 * CI, embedding app) gets `"minimal"`, so a library embedded in an app does not
 * narrate phases to its host's stdout. Exported so every default-verbosity site
 * applies one policy.
 *
 * @param explicit - The configured level, or `undefined` when none was set.
 * @param isTTY - Whether stdout is an interactive terminal.
 */
export const resolveVerbosity = (
  explicit: VerbosityLevel | undefined,
  isTTY: boolean,
): VerbosityLevel => explicit ?? (isTTY ? "normal" : "minimal");

const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;

/** Raise a console exporter's `minLevel` to at least `"warn"`, keeping a stricter user setting. */
const warningsOnlyConsoleOptions = (
  options: ConsoleExporterOptions | undefined,
): ConsoleExporterOptions => {
  const userLevel = options?.minLevel ?? "debug";
  return {
    ...options,
    minLevel: LEVEL_RANK[userLevel] >= LEVEL_RANK.warn ? userLevel : "warn",
  };
};

/**
 * Live implementation of ObservabilityService.
 *
 * Creates a fully wired observability layer with tracing, logging, metrics,
 * and exporters. Automatically subscribes to EventBus for phase timing,
 * tool execution, and LLM requests.
 *
 * @param exporterConfig - Optional configuration for console, file, verbosity, and live mode
 * @returns Effect that yields an ObservabilityService instance
 *
 * @example
 * ```typescript
 * const layer = ObservabilityServiceLive({
 *   verbosity: "verbose",
 *   live: true,
 *   console: { colorize: true },
 *   file: { filePath: "./logs/agent.jsonl" },
 * });
 * ```
 */
const makeObservabilityService = <E extends ExporterError | never>(
  exporterConfig: ExporterConfig,
  environment: ObservabilityEnvironment,
  strictOtlp: boolean,
): Effect.Effect<Context.Tag.Service<ObservabilityService>, E> =>
  Effect.gen(function* () {
    const isTTY = (environment.stdoutIsTTY ?? stdoutIsTTY)();
    const verbosityLevel: VerbosityLevel = resolveVerbosity(exporterConfig.verbosity, isTTY);
    // Unset verbosity on a non-TTY stdout: narration is off ("minimal") but
    // warn/error entries still print. Explicit "minimal" stays fully silent.
    const warningsOnly = exporterConfig.verbosity === undefined && !isTTY;
    const consoleOptions =
      typeof exporterConfig.console === "object" ? exporterConfig.console : undefined;

    // Setup OTLP exporter before tracer so global OTel provider is registered.
    // Non-strict mode degrades gracefully with a structured warning and records
    // `otlpStatus` so missing optional peers never crash the fiber with a defect.
    let otlpShutdown: (() => Promise<void>) | undefined;
    let otlpStatus: OTLPStatus | undefined;

    if (exporterConfig.otlp) {
      if (strictOtlp) {
        otlpShutdown = yield* setupOTLPExporterEffect(exporterConfig.otlp);
        otlpStatus = { active: true };
      } else {
        const initResult = yield* setupOTLPExporterEffect(exporterConfig.otlp).pipe(
          Effect.map((shutdown) => ({ ok: true as const, shutdown })),
          Effect.catchAll((err) =>
            Effect.gen(function* () {
              const hintSuffix = err.message.includes(OTLP_INSTALL_HINT)
                ? ""
                : ` ${OTLP_INSTALL_HINT}`;
              yield* Effect.logWarning(
                `[observability] OTLP exporter disabled — continuing with local exporters. ` +
                  `${err.message}${hintSuffix}`,
              );
              return { ok: false as const, error: err.message };
            }),
          ),
        );
        if (initResult.ok) {
          otlpShutdown = initResult.shutdown;
          otlpStatus = { active: true };
        } else {
          otlpStatus = { active: false, error: initResult.error };
        }
      }
    }

      // Build live writer when live mode is enabled — but never at "minimal",
      // which promises no output except the final result. Without this gate,
      // every obs.info/debug/warn/error call still prints live regardless of
      // verbosity, since makeStructuredLogger's liveWriter has no verbosity
      // concept of its own (it fires unconditionally per log entry).
      // The warnings-only default is the exception: it streams warn/error live.
      const liveWriter = !exporterConfig.live
        ? undefined
        : warningsOnly
          ? makeLiveLogWriter(warningsOnlyConsoleOptions(consoleOptions))
          : verbosityLevel !== "minimal"
            ? makeLiveLogWriter(consoleOptions)
            : undefined;

      const tracer = yield* makeTracer;
      const redactors: readonly Redactor[] = [
        ...defaultRedactors,
        ...(exporterConfig.redactors ?? []),
      ];
      // Resolved on every log call, so an entry written inside a span carries
      // the span that was actually active at write time.
      const logContext = tracer.getTraceContext().pipe(
        Effect.map((tc) => ({
          traceId: tc.traceId,
          spanId: tc.spanId,
          ...(exporterConfig.agentId !== undefined ? { agentId: exporterConfig.agentId } : {}),
          ...(exporterConfig.sessionId !== undefined ? { sessionId: exporterConfig.sessionId } : {}),
        })),
      );

      const logger = yield* makeStructuredLogger({
        ...(liveWriter ? { liveWriter } : {}),
        redactors,
        context: logContext,
      });
      // Use provided MetricsCollectorTag if available, otherwise create a new one.
      // Sharing the collector across ExecutionEngine and ObservabilityService
      // is the supported configuration; the runtime layer wires it that way.
      //
      // FIX-31 / W13 — when the Tag is missing, this used to silently fall
      // back to a fresh collector, producing undetectable divergence: the
      // engine writes to its own collector, the service reads from another,
      // metrics never agree, no error surfaces. We still tolerate the
      // missing-Tag case (tests and bare wirings can omit it), but emit a
      // structured Effect.logWarning so the divergence is visible in logs
      // and operators can spot a misconfigured layer.
      const metrics = yield* Effect.serviceOption(MetricsCollectorTag).pipe(
        Effect.flatMap((opt) => {
          if (opt._tag === "Some") return Effect.succeed(opt.value);
          return Effect.gen(function* () {
            yield* Effect.logWarning(
              "[observability] MetricsCollectorTag not provided in Layer — creating a fresh collector. " +
                "ExecutionEngine writes and ObservabilityService reads will diverge. " +
                "Wire MetricsCollectorTag in the shared Layer to suppress this warning.",
            );
            return yield* makeMetricsCollector;
          });
        }),
      );
      const inspector = yield* makeStateInspector;
      // Holds sub-agent dashboard entries attached via `attachChildren()` so
      // the NEXT `flush()` can pass them through to `exportMetrics` →
      // `buildDashboardData` → `DashboardData.children`. Only the ROOT ever
      // populates this (execution-engine.ts, gated `!lp`); a plain/sub-agent
      // service just carries an always-empty ref.
      const childrenRef = yield* Ref.make<
        readonly { readonly name: string; readonly data: unknown; readonly parentName?: string }[]
      >([]);

      // Build exporters from config
      const consoleExp =
        exporterConfig.console !== false
          ? makeConsoleExporter(
              warningsOnly ? warningsOnlyConsoleOptions(consoleOptions) : (consoleOptions ?? {}),
            )
          : null;
      const fileExp =
        exporterConfig.file
          ? makeFileExporter(exporterConfig.file as FileExporterOptions)
          : null;

      return {
        withSpan: (name, effect, attributes) =>
          tracer.withSpan(name, effect, attributes).pipe(
            Effect.tap(() => metrics.incrementCounter(`span.${name}.completed`)),
            Effect.tapError(() => metrics.incrementCounter(`span.${name}.errors`)),
          ),
        getTraceContext: () => tracer.getTraceContext(),
        log: (level, message, metadata) => logger.log(level, message, metadata),
        debug: (msg, meta) => logger.debug(msg, meta),
        info: (msg, meta) => logger.info(msg, meta),
        warn: (msg, meta) => logger.warn(msg, meta),
        error: (msg, err, meta) => logger.error(msg, err, meta),
        incrementCounter: (name, value, labels) => metrics.incrementCounter(name, value, labels),
        recordHistogram: (name, value, labels) => metrics.recordHistogram(name, value, labels),
        setGauge: (name, value, labels) => metrics.setGauge(name, value, labels),
        getMetrics: (filter) => metrics.getMetrics(filter),
        getLogs: (filter) => logger.getLogs(filter),
        getSpans: (filter) => tracer.getSpans(filter),
        captureSnapshot: (agentId, state) => inspector.capture(agentId, state),
        getSnapshots: (agentId, limit) => inspector.getSnapshots(agentId, limit),

        verbosity: () => verbosityLevel,

        getDashboardData: () =>
          Effect.gen(function* () {
            const allMetrics = yield* metrics.getMetrics();
            return buildDashboardData(allMetrics, metrics);
          }),

        attachChildren: (children) => Ref.set(childrenRef, children),

        getOTLPStatus: () => Effect.succeed(otlpStatus),

        flush: () =>
          Effect.gen(function* () {
            const [logs, spans, allMetrics, children] = yield* Effect.all([
              logger.getLogs(),
              tracer.getSpans(),
              metrics.getMetrics(),
              Ref.get(childrenRef),
            ]);

            if (consoleExp && warningsOnly) {
              // Warnings-only default: no spans, no dashboard. Logs print here
              // unless the live writer already streamed them.
              if (!liveWriter) consoleExp.exportLogs(logs);
            } else if (consoleExp && verbosityLevel !== "minimal") {
              // Kept in live mode too: the live writer prints only a subset of
              // entries (e.g. the sub-agent `[obs]` completion line is not live).
              consoleExp.exportLogs(logs);
              consoleExp.exportSpans(spans);
              consoleExp.exportMetrics(allMetrics, metrics, children);
            }
            if (fileExp) {
              yield* Effect.promise(() =>
                Promise.all([
                  fileExp.exportLogs(logs),
                  fileExp.exportSpans(spans),
                  fileExp.exportMetrics(allMetrics),
                ]),
              );
            }
            if (otlpShutdown) {
              yield* Effect.tryPromise({
                try: () => otlpShutdown(),
                catch: (err) => new ExporterError({ message: `OTLP shutdown failed: ${err}`, exporter: "otlp" }),
              });
            }
          }) as Effect.Effect<void, ExporterError>,
      };
    }) as Effect.Effect<Context.Tag.Service<ObservabilityService>, E>;

export const ObservabilityServiceLive = (
  exporterConfig: ExporterConfig = {},
  environment: ObservabilityEnvironment = {},
): Layer.Layer<ObservabilityService, never> =>
  Layer.effect(
    ObservabilityService,
    makeObservabilityService<never>(exporterConfig, environment, false),
  );

/**
 * Strict variant of {@link ObservabilityServiceLive} that surfaces OTLP
 * initialization failures on the typed {@link ExporterError} channel instead
 * of degrading gracefully or throwing a fiber defect.
 */
export const ObservabilityServiceLiveStrict = (
  exporterConfig: ExporterConfig = {},
  environment: ObservabilityEnvironment = {},
): Layer.Layer<ObservabilityService, ExporterError> =>
  Layer.effect(
    ObservabilityService,
    makeObservabilityService<ExporterError>(exporterConfig, environment, true),
  );

// ─── Backwards-compat default export (no exporters) ───
// Previously ObservabilityServiceLive was a Layer directly; now it's a function.
// The runtime.ts creates it via createObservabilityLayer() which stays the factory.
