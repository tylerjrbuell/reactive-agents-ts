/**
 * OTLP Exporter — sends traces and metrics to any OTel-compatible backend.
 *
 * Configures and registers a global TracerProvider with OTLP HTTP exporters
 * so that spans created by our tracer (via `@opentelemetry/api`) are exported
 * to Jaeger, Grafana Tempo, Datadog, or any OTLP endpoint.
 *
 * OpenTelemetry packages are optional peer dependencies and loaded lazily when
 * OTLP export is enabled so apps without OTLP tracing pay zero install weight.
 *
 * @example
 * ```typescript
 * const shutdown = setupOTLPExporter({
 *   endpoint: "http://localhost:4318",
 *   serviceName: "my-agent",
 *   headers: { Authorization: "Bearer ..." },
 * });
 * // ... agent runs, spans are exported automatically ...
 * await shutdown(); // flush and shut down
 * ```
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { errorMessage } from "@reactive-agents/core";
import { ExporterError } from "../errors.js";

const resolvePackageVersion = (): string => {
  try {
    const startDir = dirname(fileURLToPath(import.meta.url));
    for (const rel of ["../../package.json", "../package.json"]) {
      const candidate = resolve(startDir, rel);
      if (!existsSync(candidate)) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as {
        readonly name?: unknown;
        readonly version?: unknown;
      };
      if (parsed.name === "@reactive-agents/observability" && typeof parsed.version === "string") {
        return parsed.version;
      }
    }
  } catch {
    // Bundled or restricted filesystem environment without readable package.json.
  }
  return "0.0.0";
};

/** Package version resolved dynamically from `@reactive-agents/observability/package.json`. */
export const OBSERVABILITY_PACKAGE_VERSION: string = resolvePackageVersion();

/** Configuration for the OTLP exporter. */
export interface OTLPExporterConfig {
  /** OTLP endpoint URL (e.g., "http://localhost:4318"). Uses /v1/traces and /v1/metrics paths. */
  readonly endpoint: string;
  /** Service name reported in OTel resource attributes. @default "reactive-agents" */
  readonly serviceName?: string;
  /** Service version. @default {@link OBSERVABILITY_PACKAGE_VERSION} */
  readonly serviceVersion?: string;
  /** Optional HTTP headers for authentication (e.g., API keys). */
  readonly headers?: Record<string, string>;
  /** Use BatchSpanProcessor (true, default) or SimpleSpanProcessor (false, for testing). */
  readonly batch?: boolean;
  /** Metric export interval in milliseconds. @default 60000 */
  readonly metricIntervalMs?: number;
  /**
   * When `true`, callers such as `ObservabilityServiceLiveStrict` propagate
   * `ExporterError` on the typed error channel instead of degrading gracefully.
   * @default false
   */
  readonly strict?: boolean;
}

interface OtelExporterModules {
  readonly traceExporterMod: typeof import("@opentelemetry/exporter-trace-otlp-http");
  readonly metricExporterMod: typeof import("@opentelemetry/exporter-metrics-otlp-http");
  readonly sdkTraceBaseMod: typeof import("@opentelemetry/sdk-trace-base");
  readonly sdkMetricsMod: typeof import("@opentelemetry/sdk-metrics");
  readonly resourcesMod: typeof import("@opentelemetry/resources");
  readonly otelApi: typeof import("@opentelemetry/api");
}

type OtelExporterLoader = () => Promise<OtelExporterModules>;

let otelExporterLoaderOverride: OtelExporterLoader | null = null;

/**
 * Override the lazy `@opentelemetry/*` dynamic imports in unit tests.
 * Always reset with `null` in `afterEach`.
 *
 * @internal exported for unit testing only
 */
export function _setOtelExporterLoaderForTesting(loader: OtelExporterLoader | null): void {
  otelExporterLoaderOverride = loader;
}

const loadOtelExporterModules = async (): Promise<OtelExporterModules> => {
  if (otelExporterLoaderOverride !== null) {
    return otelExporterLoaderOverride();
  }
  const [
    traceExporterMod,
    metricExporterMod,
    sdkTraceBaseMod,
    sdkMetricsMod,
    resourcesMod,
    otelApi,
  ] = await Promise.all([
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/exporter-metrics-otlp-http"),
    import("@opentelemetry/sdk-trace-base"),
    import("@opentelemetry/sdk-metrics"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/api"),
  ]);
  return {
    traceExporterMod,
    metricExporterMod,
    sdkTraceBaseMod,
    sdkMetricsMod,
    resourcesMod,
    otelApi,
  };
};

export const OTLP_INSTALL_HINT =
  "Install @reactive-agents/observe (or @opentelemetry/api, @opentelemetry/sdk-trace-base, " +
  "@opentelemetry/sdk-metrics, @opentelemetry/resources, " +
  "@opentelemetry/exporter-trace-otlp-http, and @opentelemetry/exporter-metrics-otlp-http) " +
  "to use the OTLP exporter.";

function isMissingOtelError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
  }
  return /cannot find (package|module)|could not resolve|module not found/i.test(errorMessage(error));
}

/**
 * Effect-native OTLP setup that lazily loads optional `@opentelemetry/*` peers
 * and registers the global OTel TracerProvider and MeterProvider.
 *
 * Fails with {@link ExporterError} naming the required packages when OTel peers
 * are not installed.
 *
 * @param config - OTLP exporter endpoint and resource settings
 * @returns Effect yielding an async shutdown function
 */
export const setupOTLPExporterEffect = (
  config: OTLPExporterConfig,
): Effect.Effect<() => Promise<void>, ExporterError> =>
  Effect.tryPromise({
    try: async () => {
      const {
        traceExporterMod: { OTLPTraceExporter },
        metricExporterMod: { OTLPMetricExporter },
        sdkTraceBaseMod: { BasicTracerProvider, BatchSpanProcessor, SimpleSpanProcessor },
        sdkMetricsMod: { MeterProvider, PeriodicExportingMetricReader },
        resourcesMod: { resourceFromAttributes },
        otelApi,
      } = await loadOtelExporterModules();

      const serviceName = config.serviceName ?? "reactive-agents";
      const serviceVersion = config.serviceVersion ?? OBSERVABILITY_PACKAGE_VERSION;
      const useBatch = config.batch !== false;

      const resource = resourceFromAttributes({
        "service.name": serviceName,
        "service.version": serviceVersion,
      });

      // ── Trace exporter ──
      const traceExporter = new OTLPTraceExporter({
        url: `${config.endpoint}/v1/traces`,
        headers: config.headers,
      });

      const spanProcessor = useBatch
        ? new BatchSpanProcessor(traceExporter)
        : new SimpleSpanProcessor(traceExporter);

      const tracerProvider = new BasicTracerProvider({
        resource,
        spanProcessors: [spanProcessor],
      });

      // Register as global provider so our tracer (`otelApi.trace.getTracer(...)`) uses it
      otelApi.trace.setGlobalTracerProvider(tracerProvider);

      // ── Metrics exporter ──
      const metricExporter = new OTLPMetricExporter({
        url: `${config.endpoint}/v1/metrics`,
        headers: config.headers,
      });

      const meterProvider = new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: metricExporter,
            exportIntervalMillis: config.metricIntervalMs ?? 60_000,
          }),
        ],
      });

      otelApi.metrics.setGlobalMeterProvider(meterProvider);

      // ── Shutdown ──
      return async () => {
        await tracerProvider.shutdown();
        await meterProvider.shutdown();
      };
    },
    catch: (error) =>
      new ExporterError({
        exporter: "otlp",
        message: isMissingOtelError(error)
          ? OTLP_INSTALL_HINT
          : `Failed to initialize OTLP exporter: ${errorMessage(error)}`,
        cause: error,
      }),
  });

/**
 * Sets up the global OTel TracerProvider and MeterProvider with OTLP HTTP exporters.
 *
 * Lazily loads optional `@opentelemetry/*` peer dependencies. Prefer
 * {@link setupOTLPExporterEffect} inside Effect pipelines so missing peer
 * dependencies surface on the typed `ExporterError` channel immediately.
 *
 * @param config - OTLP exporter endpoint and resource settings
 * @returns An async shutdown function that flushes pending data and cleans up.
 */
export function setupOTLPExporter(config: OTLPExporterConfig): () => Promise<void> {
  const ready = Effect.runPromise(setupOTLPExporterEffect(config));
  return async () => {
    const shutdown = await ready;
    await shutdown();
  };
}
