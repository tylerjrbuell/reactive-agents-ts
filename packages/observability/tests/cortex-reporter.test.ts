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
    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0]).toContain('"taskId":"task-forward-1"');
  });

  it("forwards an event dispatched in the same tick as the socket's onopen", async () => {
    const sent: string[] = [];
    let opened: (() => void) | null = null;

    class ManualSocket {
      static OPEN = 1;
      readyState = ManualSocket.OPEN;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_url: string) {
        // The test fires onopen by hand, so the connect state is observed with no scheduler gap.
        opened = () => this.onopen?.({});
      }
      send(payload: string) {
        sent.push(payload);
      }
      close() {}
    }
    installWebSocket(ManualSocket);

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
        // Open and dispatch back to back with no yield between them.
        opened!();
        yield* Effect.sync(() => {
          for (const l of listeners) {
            Effect.runSync(
              l({ _tag: "AgentStarted", taskId: "t-race", agentId: "a-race", timestamp: 1 }),
            );
          }
        });
      }).pipe(Effect.provide(CortexReporterLive("http://localhost:4321").pipe(Layer.provide(bus)))),
    );
    expect(sent.length).toBe(1);
  });

  const runWithSocket = async (
    send: (payload: string) => void,
    events: ReadonlyArray<unknown>,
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
      }).pipe(Effect.provide(CortexReporterLive("http://localhost:4321").pipe(Layer.provide(bus)))),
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
    expect(sent.length).toBe(1);
    const msg = JSON.parse(sent[0]!);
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
    expect(sent.length).toBe(1);
    expect(sent[0]).not.toContain(secret);
    const msg = JSON.parse(sent[0]!);
    expect(msg.event.redacted).toBe(true);
    expect(msg.event.receipt.tool).toContain("[redacted-openai-key]");
  });

  it("a send that throws does not fail the run", async () => {
    let calls = 0;
    await runWithSocket(
      () => {
        calls += 1;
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
