// ─── Types ───
export type {
  LogEntry,
  Span,
  SpanStatus,
  Metric,
  AgentStateSnapshot,
  ToolMetric,
  ToolMetricStatus,
  LogEvent,
  RunSummary,
} from "./types.js";
export {
  LogLevel,
  LogEntrySchema,
  SpanStatusSchema,
  SpanSchema,
  MetricType,
  MetricSchema,
  AgentStateSnapshotSchema,
  ToolMetricSchema,
  ToolMetricStatusSchema,
  LogEventSchema,
  RunSummarySchema,
} from "./types.js";

// ─── Errors ───
export { TracingError, MetricsError, ExporterError } from "./errors.js";

// ─── Tracing ───
export { makeTracer } from "./tracing/tracer.js";
export type { Tracer } from "./tracing/tracer.js";

// ─── Logging ───
export { makeStructuredLogger } from "./logging/structured-logger.js";
export type { StructuredLogger, LiveLogWriter, LogContext } from "./logging/structured-logger.js";
export { makeEffectLoggerBridge, effectLoggerBridgeLayer } from "./logging/effect-logger-bridge.js";
export { createProgressLogger, ProgressLogger } from "./logging/progress-logger.js";
export type { IterationProgress } from "./logging/progress-logger.js";
export { makeLoggerService } from "./logging/logger-service.js";
export type { LoggerService, LoggingConfig } from "./logging/logger-service.js";
export { makeObservableLogger, ObservableLogger } from "./logging/observable-logger.js";
export type { ObservableLoggerService } from "./logging/observable-logger.js";
export { makeStatusRenderer } from "./logging/status-renderer.js";
export type { StatusRenderer, StatusRendererOptions } from "./logging/status-renderer.js";
export { formatEvent } from "./logging/event-formatter.js";
export { makeNoticesManager, noticesSuppressedByEnv, NOTICE_IDS } from "./logging/notices-manager.js";
export type { NoticesManager } from "./logging/notices-manager.js";

// ─── Metrics ───
export { makeMetricsCollector, MetricsCollectorTag, MetricsCollectorLive } from "./metrics/metrics-collector.js";
export type { MetricsCollector, ToolSummary } from "./metrics/metrics-collector.js";

// ─── Debugging ───
export { makeStateInspector } from "./debugging/state-inspector.js";
export type { StateInspector } from "./debugging/state-inspector.js";

export {
  makeThoughtTracer,
  ThoughtTracerService,
  ThoughtTracerLive,
} from "./debugging/thought-tracer.js";
export type { ThoughtTracer, ThoughtNode } from "./debugging/thought-tracer.js";

// ─── Exporters ───
export {
  makeConsoleExporter,
  makeFileExporter,
  formatLogEntryLive,
  makeLiveLogWriter,
  OBSERVABILITY_PACKAGE_VERSION,
  OTLP_INSTALL_HINT,
  setupOTLPExporter,
  setupOTLPExporterEffect,
  buildDashboardData,
  formatMetricsDashboard,
} from "./exporters/index.js";
export type {
  ConsoleExporter,
  ConsoleExporterOptions,
  DashboardData,
  DashboardPhase,
  DashboardTool,
  DashboardAlert,
  DashboardEntropyPoint,
  FileExporter,
  FileExporterOptions,
  OTLPExporterConfig,
} from "./exporters/index.js";

// ─── Service ───
export {
  ObservabilityService,
  ObservabilityServiceLive,
  ObservabilityServiceLiveStrict,
  resolveVerbosity,
  stdoutIsTTY,
} from "./observability-service.js";
export type {
  ExporterConfig,
  ObservabilityEnvironment,
  OTLPStatus,
  VerbosityLevel,
} from "./observability-service.js";

// ─── Runtime ───
export { createObservabilityLayer } from "./runtime.js";

// ─── Run Registry (sub-agent dashboard rollup) ───
export { ChildDashboardRegistry, makeChildDashboardRegistry } from "./run-registry.js";
export type { ChildDashboardEntry } from "./run-registry.js";

export {
  CortexReporter,
  CortexReporterLive,
  CortexReporterError,
} from "./cortex/cortex-reporter.js";
export type { CortexReporterOptions } from "./cortex/cortex-reporter.js";

// ─── Renderers ───
export { renderCalibrationProvenance } from "./renderers/calibration-provenance.js";
export type { CalibrationProvenance } from "./renderers/calibration-provenance.js";

// ─── Telemetry ───
export {
  TelemetryRecordSchema,
  TelemetryAggregateSchema,
  ModelTier,
  SAFE_TOOL_NAMES,
  preservePrivacy,
  classifyModelTier,
  bucketToHour,
  sanitizeToolNames,
  TelemetryAggregatorTag,
  TelemetryAggregatorLive,
  TelemetryCollectorTag,
  TelemetryCollectorLive,
} from "./telemetry/index.js";
export type {
  TelemetryRecord,
  TelemetryAggregate,
  RawRunData,
  PrivacyConfig,
  TelemetryAggregator,
  TelemetryCollector,
  TelemetryMode,
  TelemetryConfig,
} from "./telemetry/index.js";

// ─── Redaction (P0 S0.3) ───
export { applyRedactors, redactSecrets, defaultRedactors } from "./redaction/index.js";
export type { Redactor } from "./redaction/index.js";
