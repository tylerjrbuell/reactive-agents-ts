// Run: bun run repo test packages/observability/tests/optional-otel-peer.test.ts
import { describe, it, expect, afterEach } from "bun:test";
import { Cause, Effect } from "effect";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeTracer, _setOtelApiLoaderForTesting } from "../src/tracing/tracer.js";
import {
  setupOTLPExporterEffect,
  _setOtelExporterLoaderForTesting,
} from "../src/exporters/otlp-exporter.js";
import { ObservabilityService } from "../src/observability-service.js";
import { makeObservabilityTestLayer } from "./_observability-test-layer.js";

const makeMissingPkgError = (pkgName: string): Error => {
  const err = new Error(`Cannot find package '${pkgName}'`);
  (err as Error & { code?: string }).code = "ERR_MODULE_NOT_FOUND";
  return err;
};

describe("optional @opentelemetry/* peer dependencies in @reactive-agents/observability", () => {
  afterEach(() => {
    _setOtelApiLoaderForTesting(null);
    _setOtelExporterLoaderForTesting(null);
  });

  it("makeTracer works cleanly without @opentelemetry/api installed", async () => {
    _setOtelApiLoaderForTesting(() => Promise.reject(makeMissingPkgError("@opentelemetry/api")));

    const result = await Effect.gen(function* () {
      const tracer = yield* makeTracer;
      const value = yield* tracer.withSpan("local.op", Effect.succeed("ok"), { attr: 1 });
      const spans = yield* tracer.getSpans();
      return { value, spans };
    }).pipe(Effect.runPromise);

    expect(result.value).toBe("ok");
    expect(result.spans).toHaveLength(1);
    expect(result.spans[0]!.name).toBe("local.op");
    expect(result.spans[0]!.status).toBe("ok");
    expect(result.spans[0]!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(result.spans[0]!.spanId).toMatch(/^[0-9a-f]{16}$/);
  }, 15000);

  it("ObservabilityServiceLive without otlp works cleanly when @opentelemetry/api is absent", async () => {
    _setOtelApiLoaderForTesting(() => Promise.reject(makeMissingPkgError("@opentelemetry/api")));

    const spans = await Effect.gen(function* () {
      const obs = yield* ObservabilityService;
      yield* obs.withSpan("agent.step", Effect.succeed(42));
      return yield* obs.getSpans();
    }).pipe(
      Effect.provide(makeObservabilityTestLayer({ verbosity: "minimal", console: false })),
      Effect.runPromise,
    );

    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("agent.step");
  }, 15000);

  it("setupOTLPExporterEffect fails with actionable ExporterError when OTel peers are missing", async () => {
    _setOtelExporterLoaderForTesting(() =>
      Promise.reject(makeMissingPkgError("@opentelemetry/exporter-trace-otlp-http")),
    );

    const err = await setupOTLPExporterEffect({
      endpoint: "http://127.0.0.1:4318",
      serviceName: "test-agent",
    }).pipe(Effect.flip, Effect.runPromise);

    expect(err._tag).toBe("ExporterError");
    expect(err.exporter).toBe("otlp");
    expect(err.message).toContain("@reactive-agents/observe");
    expect(err.message).toContain("@opentelemetry/");
  }, 15000);

  it("ObservabilityServiceLive({ otlp }) surfaces actionable ExporterError when OTel peers are missing", async () => {
    _setOtelExporterLoaderForTesting(() =>
      Promise.reject(makeMissingPkgError("@opentelemetry/sdk-trace-base")),
    );

    const exit = await Effect.gen(function* () {
      return yield* ObservabilityService;
    }).pipe(
      Effect.provide(
        makeObservabilityTestLayer({
          verbosity: "minimal",
          console: false,
          otlp: { endpoint: "http://127.0.0.1:4318" },
        }),
      ),
      Effect.runPromiseExit,
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const err = Cause.squash(exit.cause) as { _tag?: string; exporter?: string; message?: string };
      expect(err._tag).toBe("ExporterError");
      expect(err.exporter).toBe("otlp");
      expect(err.message).toContain("@reactive-agents/observe");
    }
  }, 15000);

  it("packages/observability/package.json moves all @opentelemetry/* to optional peerDependencies", () => {
    const pkgPath = resolve(import.meta.dir, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      devDependencies?: Record<string, string>;
    };

    const otelDeps = [
      "@opentelemetry/api",
      "@opentelemetry/exporter-metrics-otlp-http",
      "@opentelemetry/exporter-trace-otlp-http",
      "@opentelemetry/resources",
      "@opentelemetry/sdk-metrics",
      "@opentelemetry/sdk-trace-base",
    ];

    for (const dep of otelDeps) {
      expect(pkg.dependencies?.[dep]).toBeUndefined();
      expect(pkg.optionalDependencies?.[dep]).toBeUndefined();
      expect(pkg.peerDependencies?.[dep]).toBeDefined();
      expect(pkg.peerDependenciesMeta?.[dep]?.optional).toBe(true);
      expect(pkg.devDependencies?.[dep]).toBeDefined();
    }
  }, 15000);
});
