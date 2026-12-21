// Run: bun run repo test packages/observability/tests/otlp-e2e.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { metrics, trace } from "@opentelemetry/api";
import {
  OBSERVABILITY_PACKAGE_VERSION,
  setupOTLPExporterEffect,
} from "../src/exporters/otlp-exporter.js";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly contentType: string;
  readonly rawBody: string;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });

const startReceiver = async (): Promise<{
  readonly server: Server;
  readonly endpoint: string;
  readonly requests: CapturedRequest[];
  readonly stop: () => Promise<void>;
}> => {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawBody = await readBody(req);
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      contentType: String(req.headers["content-type"] ?? ""),
      rawBody,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind ephemeral OTLP receiver port");
  }

  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  };

  return {
    server,
    endpoint: `http://127.0.0.1:${addr.port}`,
    requests,
    stop,
  };
};

describe("OTLP HTTP exporter E2E", () => {
  let stopReceiver: (() => Promise<void>) | null = null;
  let shutdownOtlp: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (shutdownOtlp) {
      await shutdownOtlp();
      shutdownOtlp = null;
    }
    trace.disable();
    metrics.disable();
    if (stopReceiver) {
      await stopReceiver();
      stopReceiver = null;
    }
  });

  it("POSTs real spans and metrics to /v1/traces and /v1/metrics with dynamic service.version", async () => {
    const pkgPath = resolve(import.meta.dir, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    const receiver = await startReceiver();
    stopReceiver = receiver.stop;

    const shutdown = await setupOTLPExporterEffect({
      endpoint: receiver.endpoint,
      serviceName: "obs-e2e-test",
      batch: false,
      metricIntervalMs: 60_000,
    }).pipe(Effect.runPromise);
    shutdownOtlp = shutdown;

    const tracer = trace.getTracer("obs-e2e-tracer");
    const span = tracer.startSpan("agent.e2e.step", {
      attributes: {
        "agent.task_id": "task-otlp-e2e-1",
        "test.marker": "wave1-2-verified",
      },
    });
    span.end();

    const meter = metrics.getMeter("obs-e2e-meter");
    const counter = meter.createCounter("agent.e2e.requests");
    counter.add(3, { "agent.provider": "test-provider" });

    // Shutdown flushes both SimpleSpanProcessor / trace exporter and PeriodicExportingMetricReader.
    await shutdown();
    shutdownOtlp = null;

    // Brief yield so any in-flight HTTP response handlers finish recording.
    await new Promise((r) => setTimeout(r, 50));

    const traceRequests = receiver.requests.filter(
      (r) => r.method === "POST" && r.url === "/v1/traces",
    );
    const metricRequests = receiver.requests.filter(
      (r) => r.method === "POST" && r.url === "/v1/metrics",
    );

    expect(traceRequests.length).toBeGreaterThanOrEqual(1);
    expect(metricRequests.length).toBeGreaterThanOrEqual(1);

    const traceBody = traceRequests.map((r) => r.rawBody).join("\n");
    expect(traceBody).toContain("agent.e2e.step");
    expect(traceBody).toContain("task-otlp-e2e-1");
    expect(traceBody).toContain("wave1-2-verified");
    expect(traceBody).toContain("obs-e2e-test");
    expect(traceBody).toContain(pkg.version);
    expect(traceBody).not.toContain('"0.6.3"');
    expect(OBSERVABILITY_PACKAGE_VERSION).toBe(pkg.version);
    expect(OBSERVABILITY_PACKAGE_VERSION).not.toBe("0.6.3");

    const metricBody = metricRequests.map((r) => r.rawBody).join("\n");
    expect(metricBody).toContain("agent.e2e.requests");
    expect(metricBody).toContain("test-provider");
    expect(metricBody).toContain("obs-e2e-test");
    expect(metricBody).toContain(pkg.version);
  }, 15000);
});
