// packages/svelte/tests/interactions.test.ts
import { describe, expect, test } from "bun:test";
import type { FetchLike } from "@reactive-agents/ui-core";
import { createInteractions } from "../src/interactions.js";

describe("createInteractions", () => {
  test("respond posts {runId,interactionId,value} and returns success", async () => {
    let body: unknown;
    const fetchImpl: FetchLike = async (_i, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ success: true, output: "done" }), { status: 200 });
    };
    const store = createInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    const res = await store.respond("r1", "i1", "blue");
    expect(res.success).toBe(true);
    expect(body).toEqual({ runId: "r1", interactionId: "i1", value: "blue" });
  });

  test("a refused answer resolves { success: false } and sets the store's error", async () => {
    const fetchImpl: FetchLike = async () => new Response("no", { status: 500 });
    const store = createInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    const seen: { pending: boolean; error: string | null }[] = [];
    store.subscribe((s) => seen.push(s));
    expect(await store.respond("r1", "i1", "blue")).toEqual({ success: false, output: "" });
    expect(seen.at(-1)).toEqual({ pending: false, error: "HTTP 500" });
    expect(seen.some((s) => s.pending)).toBe(true);
  });

  test("the result is ui-core's: only success and output, whatever else the server sent", async () => {
    const fetchImpl: FetchLike = async () => new Response(JSON.stringify({ success: true, output: "done", extra: 1 }), { status: 200 });
    const store = createInteractions({ interactionEndpoint: "/api/interaction", fetchImpl });
    expect(await store.respond("r1", "i1", "blue")).toEqual({ success: true, output: "done" });
  });
});
