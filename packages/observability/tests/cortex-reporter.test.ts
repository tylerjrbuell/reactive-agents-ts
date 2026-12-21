import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus } from "@reactive-agents/core";
import { CortexReporter, CortexReporterLive } from "../src/cortex/cortex-reporter.js";

/** Install a minimal WebSocket double as the global; the one cast for every test below. */
const installWebSocket = (ctor: new (url: string) => object): void => {
  globalThis.WebSocket = ctor as unknown as typeof WebSocket; // boundary: minimal WebSocket double
};

describe("CortexReporter", () => {
  const originalWebSocket = globalThis.WebSocket;
  const prevCortexLog = process.env.CORTEX_LOG;

  beforeAll(() => {
    process.env.CORTEX_LOG = "error";
  });

  afterAll(() => {
    if (prevCortexLog === undefined) delete process.env.CORTEX_LOG;
    else process.env.CORTEX_LOG = prevCortexLog;
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  it("forwards EventBus events to cortex websocket ingest endpoint", async () => {
    const sentPayloads: string[] = [];
    const openedUrls: string[] = [];

    class FakeWebSocket {
      static OPEN = 1;
      readyState = FakeWebSocket.OPEN;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;

      constructor(url: string) {
        openedUrls.push(url);
        queueMicrotask(() => this.onopen?.({}));
      }

      send(payload: string) {
        sentPayloads.push(payload);
      }

      close() {
        this.readyState = 3;
        this.onclose?.({});
      }
    }

    installWebSocket(FakeWebSocket);

    const listeners: Array<(event: unknown) => Effect.Effect<void, never>> = [];
    const mockEventBus = Layer.succeed(EventBus, {
      publish: (event: unknown) =>
        Effect.forEach(listeners, (listener) => listener(event)).pipe(Effect.asVoid),
      subscribe: (listener: (event: unknown) => Effect.Effect<void, never>) =>
        Effect.sync(() => {
          listeners.push(listener);
          return () => {
            const idx = listeners.indexOf(listener);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        }),
      on: () => Effect.succeed(() => {}),
    } as any);

    const layer = CortexReporterLive("http://localhost:4321").pipe(Layer.provide(mockEventBus));

    const program = Effect.gen(function* () {
      const reporter = yield* CortexReporter;
      yield* Effect.sleep("10 millis");
      expect(yield* reporter.isConnected()).toBe(true);
      const event = {
        _tag: "AgentStarted",
        taskId: "task-forward-1",
        agentId: "agent-forward-1",
        timestamp: Date.now(),
      } as const;
      yield* Effect.forEach(listeners, (listener) => listener(event));
      yield* Effect.sleep("10 millis");
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(openedUrls[0]).toBe("ws://localhost:4321/ws/ingest");
    // Shared global WebSocket: a reporter leaked by another test file can also write here, so assert on this run's frames only.
    const mine = sentPayloads.filter((p) => p.includes('"taskId":"task-forward-1"'));
    expect(mine.length).toBe(1);
  });

  it("stops reconnecting once its scope closes, so it cannot hijack a later global WebSocket", async () => {
    // CI flake (ddccb2d37): a reporter leaked by an earlier test kept its reconnect loop alive and
    // called the global `WebSocket` constructor after a later test had replaced it, so the leaked
    // reporter's events landed on the later test's socket (47 frames instead of 1).
    let constructed = 0;
    class DroppedSocket {
      static OPEN = 1;
      readyState = 3;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(url: string) {
        // Count only this test's own reporter (unique port). Reporters leaked by other test files in
        // the same bun process also hit the global WebSocket and must not inflate the count.
        if (String(url).includes(":4391")) constructed += 1;
        queueMicrotask(() => this.onclose?.({}));
      }
      send(_payload: string) {}
      close() {}
    }
    installWebSocket(DroppedSocket);
    const bus = Layer.succeed(EventBus, {
      publish: () => Effect.void,
      subscribe: () => Effect.succeed(() => {}),
      on: () => Effect.succeed(() => {}),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* CortexReporter;
        yield* Effect.sleep("20 millis");
      }).pipe(Effect.provide(CortexReporterLive("http://localhost:4391").pipe(Layer.provide(bus)))),
    );
    const afterScope = constructed;
    // First backoff is 100ms; wait past it.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(constructed).toBe(afterScope);
  });

  const runWithSocket = async (
    send: (payload: string) => void,
    events: ReadonlyArray<unknown>,
    options?: { readonly redactEvents?: boolean },
  ): Promise<void> => {
    class Sock {
      static OPEN = 1;
      readyState = Sock.OPEN;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.({}));
      }
      send(payload: string) {
        send(payload);
      }
      close() {}
    }
    installWebSocket(Sock);
    const listeners: Array<(event: unknown) => Effect.Effect<void, never>> = [];
    const bus = Layer.succeed(EventBus, {
      publish: () => Effect.void,
      subscribe: (listener: (event: unknown) => Effect.Effect<void, never>) =>
        Effect.sync(() => {
          listeners.push(listener);
          return () => {};
        }),
      on: () => Effect.succeed(() => {}),
    } as any);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* CortexReporter;
        yield* Effect.sleep("10 millis");
        for (const e of events) yield* Effect.forEach(listeners, (l) => l(e));
        yield* Effect.sleep("10 millis");
      }).pipe(
        Effect.provide(CortexReporterLive("http://localhost:4321", options).pipe(Layer.provide(bus))),
      ),
    );
  };

  const receiptEvent = (receipt: Record<string, unknown>) => ({
    _tag: "RunReceiptRecorded",
    taskId: "task-receipt-1",
    agentId: "agent-receipt-1",
    receipt,
    timestamp: 1,
  });

  it("forwards RunReceiptRecorded unchanged when the receipt holds no secret", async () => {
    const sent: string[] = [];
    await runWithSocket((p) => sent.push(p), [receiptEvent({ verdict: "grounded", tool: "web-search" })]);
    // Shared global WebSocket: a leaked reporter from another test can write here, so filter to this run.
    const mine = sent.filter((p) => p.includes('"runId":"task-receipt-1"'));
    expect(mine.length).toBe(1);
    const msg = JSON.parse(mine[0]!);
    expect(msg.runId).toBe("task-receipt-1");
    expect(msg.agentId).toBe("agent-receipt-1");
    expect(msg.event._tag).toBe("RunReceiptRecorded");
    expect(msg.event.receipt).toEqual({ verdict: "grounded", tool: "web-search" });
    expect(msg.event.redacted).toBeUndefined();
  });

  it("redacts a secret in the receipt before it leaves the process and marks the event redacted", async () => {
    const sent: string[] = [];
    const secret = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2";
    await runWithSocket((p) => sent.push(p), [receiptEvent({ verdict: "grounded", tool: `lookup ${secret}` })]);
    // The global WebSocket is shared by the whole bun process; a reporter leaked by another test
    // can write frames to this socket, so assert on this run's frames only.
    const mine = sent.filter((p) => p.includes('"runId":"task-receipt-1"'));
    expect(mine.length).toBe(1);
    expect(sent.join("")).not.toContain(secret);
    const msg = JSON.parse(mine[0]!);
    expect(msg.event.redacted).toBe(true);
    expect(msg.event.receipt.tool).toContain("[redacted-openai-key]");
  });

  it("redacts secrets across all outbound AgentEvent payloads by default (redactEvents=true)", async () => {
    const sent: string[] = [];
    const openaiKey = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2";
    const githubPat = "ghp_" + "1234567890abcdef1234567890abcdef1234";
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const bearer = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature12345";

    await runWithSocket(
      (p) => sent.push(p),
      [
        {
          _tag: "ToolCallCompleted",
          taskId: "task-redact-all-1",
          agentId: "agent-redact-1",
          toolName: "http-get",
          result: `key ${openaiKey} header=${bearer}`,
          timestamp: 1,
        },
        {
          _tag: "ReasoningStepCompleted",
          taskId: "task-redact-all-1",
          agentId: "agent-redact-1",
          thought: `Found GitHub PAT ${githubPat}`,
          timestamp: 2,
        },
        {
          _tag: "LLMRequestCompleted",
          taskId: "task-redact-all-1",
          agentId: "agent-redact-1",
          prompt: `Use AWS key ${awsKey}`,
          timestamp: 3,
        },
      ],
    );

    const mine = sent.filter((p) => p.includes('"runId":"task-redact-all-1"'));
    expect(mine.length).toBe(3);
    const joined = mine.join("\n");
    expect(joined).not.toContain(openaiKey);
    expect(joined).not.toContain(githubPat);
    expect(joined).not.toContain(awsKey);
    expect(joined).not.toContain("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature12345");
    expect(joined).toContain("[redacted-openai-key]");
    expect(joined).toContain("[redacted-github-token]");
    expect(joined).toContain("[redacted-aws-access-key]");
  });

  it("allows opting out of full-event redaction with redactEvents: false while keeping receipt scrubbing", async () => {
    const sent: string[] = [];
    const openaiKey = "sk-proj-" + "z9Y8x7W6v5U4t3S2r1Q0p9O8";
    await runWithSocket(
      (p) => sent.push(p),
      [
        {
          _tag: "ToolCallCompleted",
          taskId: "task-redact-off-1",
          agentId: "agent-redact-off-1",
          toolName: "echo",
          result: openaiKey,
          timestamp: 1,
        },
        receiptEvent({ verdict: "grounded", tool: `echo ${openaiKey}` }),
      ],
      { redactEvents: false },
    );

    const toolFrames = sent.filter((p) => p.includes('"runId":"task-redact-off-1"'));
    expect(toolFrames.length).toBe(1);
    expect(toolFrames[0]).toContain(openaiKey);

    const receiptFrames = sent.filter((p) => p.includes('"runId":"task-receipt-1"'));
    expect(receiptFrames.length).toBe(1);
    expect(receiptFrames[0]).not.toContain(openaiKey);
    expect(JSON.parse(receiptFrames[0]!).event.redacted).toBe(true);
  });

  it("meets Safety-Guard Rule: >=95% secret catch rate and <=5ms p95 per event", async () => {
    const corpus = [
      "sk-ant-api03-" + "A".repeat(85),
      "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2",
      "sk-or-v1-" + "a1b2c3d4e5f6g7h8i9j0",
      "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0",
      "github_pat_" + "a1B2c3D4e5F6g7H8i9J0k1L2",
      "ghp_" + "1234567890abcdef1234567890abcdef1234",
      "xoxb-" + "123456789012-123456789012",
      "sk_live_" + "1234567890abcdef",
      "gsk_" + "a1B2c3D4e5F6g7H8i9J0k1L2",
      "xai-" + "a1B2c3D4e5F6g7H8i9J0k1L2",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "AKIAIOSFODNN7EXAMPLE",
      "AIza" + "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
      "Bearer abcdef1234567890",
      "password=SuperSecretValue123",
    ];
    const events = corpus.map((secret, i) => ({
      _tag: "ToolCallCompleted",
      taskId: `task-perf-${i}`,
      agentId: "agent-perf",
      result: `output contains ${secret} inline`,
      timestamp: i,
    }));

    const sent: string[] = [];
    const latenciesMs: number[] = [];
    await runWithSocket((p) => {
      if (p.includes('"runId":"task-perf-')) sent.push(p);
    }, events);

    // Measure pure per-event send/redaction latency (excluding the 10ms WS connect sleep).
    const burst = events.slice(0, 15);
    let last: number | null = null;
    await runWithSocket((p) => {
      if (p.includes('"runId":"task-perf-')) {
        const now = performance.now();
        if (last !== null) latenciesMs.push(now - last);
        last = now;
      }
    }, burst);

    expect(sent.length).toBe(corpus.length);
    let caught = 0;
    for (let i = 0; i < corpus.length; i++) {
      const secretValue = corpus[i]!.startsWith("Bearer ")
        ? corpus[i]!.slice("Bearer ".length)
        : corpus[i]!.startsWith("password=")
          ? corpus[i]!.slice("password=".length)
          : corpus[i]!;
      const frame = sent.find((p) => p.includes(`"runId":"task-perf-${i}"`));
      if (frame && !frame.includes(secretValue)) caught += 1;
    }
    expect(caught / corpus.length).toBeGreaterThanOrEqual(0.95);

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? sorted[sorted.length - 1] ?? 0;
    expect(p95).toBeLessThanOrEqual(5);
  });

  it("a send that throws does not fail the run", async () => {
    let calls = 0;
    await runWithSocket(
      (p) => {
        // Shared global WebSocket: a reporter leaked by another test can also call this send, so count this run's frames only.
        if (p.includes('"runId":"task-receipt-1"')) calls += 1;
        throw new Error("socket closed");
      },
      [receiptEvent({ verdict: "grounded" })],
    );
    expect(calls).toBe(1);
  });

  it("stays non-fatal and disconnected when websocket is offline", async () => {
    class FailingWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => this.onerror?.({}));
        queueMicrotask(() => this.onclose?.({}));
      }
      send(_payload: string) {}
      close() {}
    }

    installWebSocket(FailingWebSocket);

    const listeners: Array<(event: unknown) => Effect.Effect<void, never>> = [];
    const mockEventBus = Layer.succeed(EventBus, {
      publish: (event: unknown) =>
        Effect.forEach(listeners, (listener) => listener(event)).pipe(Effect.asVoid),
      subscribe: () => {
        return Effect.sync(() => {
          listeners.push(() => Effect.void);
          return () => {};
        });
      },
      on: () => Effect.succeed(() => {}),
    } as any);

    const layer = CortexReporterLive("http://localhost:4321").pipe(Layer.provide(mockEventBus));

    await Effect.runPromise(
      Effect.gen(function* () {
        const reporter = yield* CortexReporter;
        yield* Effect.sleep("20 millis");
        expect(yield* reporter.isConnected()).toBe(false);
        const event = {
          _tag: "AgentStarted",
          taskId: "task-offline-1",
          agentId: "agent-offline-1",
          timestamp: Date.now(),
        } as const;
        yield* Effect.forEach(listeners, (listener) => listener(event));
      }).pipe(Effect.provide(layer)),
    );
  });

  it("retries with backoff and supports endpoint construction from trailing slash URLs", async () => {
    const openedUrls: string[] = [];
    let attempts = 0;

    class RetrySocket {
      static OPEN = 1;
      readyState = 0;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;

      constructor(url: string) {
        attempts += 1;
        openedUrls.push(url);
        if (attempts < 3) {
          queueMicrotask(() => this.onerror?.({}));
          queueMicrotask(() => this.onclose?.({}));
          return;
        }
        this.readyState = RetrySocket.OPEN;
        queueMicrotask(() => this.onopen?.({}));
      }

      send(_payload: string) {}
      close() {}
    }

    installWebSocket(RetrySocket);

    const mockEventBus = Layer.succeed(EventBus, {
      publish: () => Effect.void,
      subscribe: () => Effect.succeed(() => {}),
      on: () => Effect.succeed(() => {}),
    } as any);

    const layer = CortexReporterLive("http://localhost:4321/").pipe(Layer.provide(mockEventBus));

    await Effect.runPromise(
      Effect.gen(function* () {
        const reporter = yield* CortexReporter;
        yield* Effect.sleep("350 millis");
        expect(yield* reporter.isConnected()).toBe(true);
      }).pipe(Effect.provide(layer)),
    );

    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(openedUrls[0]).toBe("ws://localhost:4321/ws/ingest");
  });
});
