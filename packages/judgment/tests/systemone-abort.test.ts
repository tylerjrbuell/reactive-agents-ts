import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Effect, Exit, Fiber } from "effect";
import { JudgmentTimeout, type QuestionSpecs } from "../src/types.js";
import {
  makeSystemOneHttpBackend,
  type SystemOneProviderDescriptor,
} from "../src/backends/systemone/engine.js";

// Decision rule: after an in-flight evaluate is interrupted against a
// never-responding server, the server sees the connection close within 200ms.
// Without interruption, timeoutMs elapsing still yields JudgmentTimeout.

const descriptor: SystemOneProviderDescriptor = {
  name: "abort-test",
  defaultModel: "m",
  defaultTimeoutMs: 5_000,
  resolveEndpoint: (explicit) => explicit ?? "http://unused.test",
  limits: { minQuestions: 1, maxQuestions: 4, minCriteria: 2, maxCriteria: 5, maxBodyBytes: 4_096 },
};

const questions: QuestionSpecs = { q: { type: "noul" } };

interface Stub {
  readonly baseUrl: string;
  readonly open: () => number;
  readonly received: () => number;
  readonly close: () => void;
}

let stubs: Stub[] = [];

// A raw TCP stub, not node:http: under Bun the node:http server never emits
// `close` on the response or socket when the client aborts, but node:net does.
const startStub = async (jsonBody?: string): Promise<Stub> => {
  let open = 0;
  let received = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((sock) => {
    open++;
    sockets.add(sock);
    let seen = false;
    sock.on("error", () => {});
    sock.on("close", () => {
      open--;
      sockets.delete(sock);
    });
    sock.on("data", () => {
      if (seen) return;
      seen = true;
      received++;
      if (jsonBody !== undefined) {
        sock.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(jsonBody)}\r\nConnection: close\r\n\r\n${jsonBody}`,
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const stub: Stub = {
    baseUrl: `http://127.0.0.1:${port}`,
    open: () => open,
    received: () => received,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
  stubs.push(stub);
  return stub;
};

const waitFor = async (pred: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
};

afterEach(() => {
  for (const s of stubs) s.close();
  stubs = [];
});

describe("system-one engine request abort", () => {
  test("interrupting evaluate aborts the in-flight HTTP request within 200ms", async () => {
    const stub = await startStub();
    const backend = makeSystemOneHttpBackend(descriptor, { baseUrl: stub.baseUrl, timeoutMs: 30_000 });
    const fiber = Effect.runFork(backend.evaluate({ state: "s", questions }));
    expect(await waitFor(() => stub.received() === 1, 2_000)).toBe(true);
    expect(stub.open()).toBe(1);

    const exit = await Effect.runPromise(Fiber.interrupt(fiber));
    expect(Exit.isInterrupted(exit)).toBe(true);
    expect(await waitFor(() => stub.open() === 0, 200)).toBe(true);
  });

  test("Effect.timeoutTo deadline aborts the request", async () => {
    const stub = await startStub();
    const backend = makeSystemOneHttpBackend(descriptor, { baseUrl: stub.baseUrl, timeoutMs: 30_000 });
    const result = await Effect.runPromise(
      backend.evaluate({ state: "s", questions }).pipe(
        Effect.timeoutTo({ duration: "500 millis", onSuccess: () => "ok" as const, onTimeout: () => "deadline" as const }),
      ),
    );
    expect(result).toBe("deadline");
    expect(stub.received()).toBe(1);
    expect(await waitFor(() => stub.open() === 0, 200)).toBe(true);
  });

  test("without interruption, timeoutMs elapsing yields JudgmentTimeout and closes the request", async () => {
    const stub = await startStub();
    const backend = makeSystemOneHttpBackend(descriptor, { baseUrl: stub.baseUrl, timeoutMs: 150 });
    const exit = await Effect.runPromiseExit(backend.evaluate({ state: "s", questions }));
    expect(Exit.isFailure(exit)).toBe(true);
    const failure = Exit.isFailure(exit) && exit.cause._tag === "Fail" ? exit.cause.error : undefined;
    expect(failure).toBeInstanceOf(JudgmentTimeout);
    expect(await waitFor(() => stub.open() === 0, 300)).toBe(true);
  });

  test("normal success is unchanged", async () => {
    const stub = await startStub(JSON.stringify({ answers: { q: { type: "noul", noul: 0.5 } } }));
    const backend = makeSystemOneHttpBackend(descriptor, { baseUrl: stub.baseUrl });
    const answers = await Effect.runPromise(backend.evaluate({ state: "s", questions }));
    expect(stub.received()).toBe(1);
    expect(answers.q).toBeDefined();
  });

  test("caller-provided config.fetch receives an abortable signal", async () => {
    let seen: AbortSignal | undefined;
    const fakeFetch = ((_url: unknown, init?: RequestInit) => {
      seen = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        seen?.addEventListener("abort", () => rej(seen?.reason));
      });
    }) as typeof globalThis.fetch;
    const backend = makeSystemOneHttpBackend(descriptor, { fetch: fakeFetch, timeoutMs: 30_000 });
    const fiber = Effect.runFork(backend.evaluate({ state: "s", questions }));
    expect(await waitFor(() => seen !== undefined, 1_000)).toBe(true);
    expect(seen?.aborted).toBe(false);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(seen?.aborted).toBe(true);
  });
});
