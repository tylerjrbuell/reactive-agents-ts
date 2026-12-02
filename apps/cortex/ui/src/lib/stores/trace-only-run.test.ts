import { describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { createRunStore } from "./run-store.js";

/** A run that exists only as a trace file: one 200 request, no events replay, no socket. */
describe("run view for a trace-only run", () => {
  const traceBody = { source: "trace", runId: "T1", startedAt: 5, status: "failed", provider: "test", model: "m", errorMessage: "tool kept failing" };

  it("settles from the trace summary with one request and no failed fetch", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(traceBody), { status: 200 });
    }) as unknown as typeof fetch;
    const store = createRunStore("T1", { fetchImpl });
    await new Promise((r) => setTimeout(r, 20));
    const s = get(store);
    expect(s.status).toBe("failed");
    expect(s.errorMessage).toBe("tool kept failing");
    expect(urls).toHaveLength(1); // no /events replay, no live socket
    expect(urls[0]).toEndWith("/api/runs/T1");
  });

  it("shows the iteration and token totals the trace carries", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ ...traceBody, iterationCount: 4, tokensUsed: 900 }), { status: 200 })) as unknown as typeof fetch;
    const store = createRunStore("T1", { fetchImpl });
    await new Promise((r) => setTimeout(r, 20));
    const v = get(store).vitals;
    expect(v.loopIteration).toBe(4);
    expect(v.reasoningSteps).toBe(4);
    expect(v.tokensUsed).toBe(900);
  });

  it("keeps the provider, model and strategy the trace summary carries, and marks the run trace-only", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ ...traceBody, provider: "anthropic", model: "claude-x", strategy: "reactive" }), { status: 200 })) as unknown as typeof fetch;
    const store = createRunStore("T1", { fetchImpl });
    await new Promise((r) => setTimeout(r, 20));
    const s = get(store);
    expect(s.vitals.provider).toBe("anthropic");
    expect(s.vitals.model).toBe("claude-x");
    expect(s.vitals.strategy).toBe("reactive");
    expect(s.traceOnly).toBe(true);
  });

  it("a stored run is not marked trace-only", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ runId: "R1", agentId: "a", status: "completed", startedAt: 1 }), { status: 200 })) as unknown as typeof fetch;
    const store = createRunStore("R1", { fetchImpl });
    await new Promise((r) => setTimeout(r, 20));
    expect(get(store).traceOnly).toBeUndefined();
  });

  it("a completed trace reads completed with no error", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ ...traceBody, status: "completed", errorMessage: undefined }), { status: 200 })) as unknown as typeof fetch;
    const store = createRunStore("T1", { fetchImpl });
    await new Promise((r) => setTimeout(r, 20));
    expect(get(store).status).toBe("completed");
    expect(get(store).errorMessage).toBeNull();
  });
});
