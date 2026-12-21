import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { get } from "svelte/store";
import {
  backgroundProcesses,
  fetchProcessOutput,
  refreshProcesses,
  startProcessWatcher,
  stopBackgroundProcess,
  type BackgroundProcessWire,
} from "./process-watcher.js";

const SAMPLE_PROC: BackgroundProcessWire = {
  id: "proc-1",
  label: "Vite server",
  command: "bun run dev",
  isDaemon: true,
  status: "running",
  startedAt: 10_000,
  durationMs: 2_000,
  lastLine: "ready in 120ms",
  tail: "ready in 120ms",
  truncated: false,
  canStop: true,
};

describe("process-watcher", () => {
  test("uses zero setInterval HTTP polling", () => {
    const src = readFileSync(resolve(import.meta.dir, "process-watcher.ts"), "utf8");
    expect(src).not.toMatch(/\bsetInterval\s*\(/);
  });

  test("refreshProcesses loads /api/processes into backgroundProcesses store", async () => {
    backgroundProcesses.set([]);
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ processes: [SAMPLE_PROC], runningCount: 1 }), {
        status: 200,
      })) as unknown as typeof fetch;

    await refreshProcesses(fakeFetch);
    expect(get(backgroundProcesses)).toEqual([SAMPLE_PROC]);
  });

  test("startProcessWatcher refreshes on initial mount and push invalidation", async () => {
    backgroundProcesses.set([]);
    let calls = 0;
    const listeners: Array<() => void> = [];
    const fakeFetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          processes: [{ ...SAMPLE_PROC, label: `Call ${calls}` }],
          runningCount: 1,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const stop = startProcessWatcher({
      fetchImpl: fakeFetch,
      subscribe: (onPush) => {
        listeners.push(onPush);
        return () => {
          listeners.length = 0;
        };
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toBe(1);
    expect(get(backgroundProcesses)[0]?.label).toBe("Call 1");

    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toBe(2);
    expect(get(backgroundProcesses)[0]?.label).toBe("Call 2");
    stop();
  });

  test("fetchProcessOutput and stopBackgroundProcess call the REST endpoints cleanly", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({ url, method });
      if (url.includes("/output")) {
        return new Response(
          JSON.stringify({
            processId: "proc-1",
            status: "running",
            lines: ["line-1", "line-2"],
            tail: "line-1\nline-2",
            truncated: false,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/stop")) {
        return new Response(JSON.stringify({ ok: true, stopped: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ processes: [], runningCount: 0 }), { status: 200 });
    }) as unknown as typeof fetch;

    const out = await fetchProcessOutput("proc-1", 50, fakeFetch);
    expect(out?.lines).toEqual(["line-1", "line-2"]);

    const stopped = await stopBackgroundProcess("proc-1", fakeFetch);
    expect(stopped).toEqual({ ok: true, stopped: true });
    expect(requests.some((r) => r.method === "GET" && r.url.includes("/api/processes/proc-1/output?tailLines=50"))).toBe(true);
    expect(requests.some((r) => r.method === "POST" && r.url.includes("/api/processes/proc-1/stop"))).toBe(true);
  });
});
