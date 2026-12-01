import { afterEach, describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { promptStore } from "./prompt-store.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const row = (id: number, extra: Record<string, unknown> = {}) => ({ id, name: `p${id}`, body: "b", type: "task", tags: "[]", attachments: {}, createdAt: id, updatedAt: id, ...extra });

describe("promptStore.recordUse", () => {
  it("updates the local row at once and posts the use", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return url.endsWith("/api/prompts") ? json([row(1, { useCount: 2, lastUsedAt: 5 }), row(2, { useCount: 0, lastUsedAt: null })]) : json({ ok: true });
    }) as typeof fetch;
    await promptStore.load();
    const done = promptStore.recordUse(1);
    // Optimistic: visible before the request settles.
    const during = get(promptStore).find((p) => p.id === 1);
    expect(during?.useCount).toBe(3);
    expect(during?.lastUsedAt).toBeGreaterThan(5);
    await done;
    expect(get(promptStore).find((p) => p.id === 2)?.useCount).toBe(0);
    expect(calls.some((c) => c.startsWith("POST ") && c.endsWith("/api/prompts/1/use"))).toBe(true);
  });

  it("a failing request is swallowed and the optimistic update stays", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/use")) throw new Error("offline");
      return json([row(1)]);
    }) as typeof fetch;
    await promptStore.load();
    await expect(promptStore.recordUse(1)).resolves.toBeUndefined();
    expect(get(promptStore)[0]?.useCount).toBe(1);
  });
});
