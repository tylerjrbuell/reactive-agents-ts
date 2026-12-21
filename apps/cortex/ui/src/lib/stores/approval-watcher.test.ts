import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { get } from "svelte/store";
import { approvalToastMessage, pendingApprovals, startApprovalWatcher } from "./approval-watcher.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  pendingApprovals.set([]);
});

describe("approvalToastMessage", () => {
  // 2026-11-11 QA: the toast ended in "· 01M75CRYN1ZHG17DZ5", a chat agent's bare ULID.
  test("names the call and where it came from, never the agent id", () => {
    expect(approvalToastMessage({ toolName: "crypto-price", args: { coins: ["ethereum"] }, chatSessionId: "s1" })).toBe(
      'crypto-price({"coins":["ethereum"]}) · from a chat',
    );
    expect(approvalToastMessage({ toolName: "file-write", args: { path: "a.md" } })).toBe('file-write({"path":"a.md"}) · from a desk run');
  });

  test("a sub-agent's request names who is asking", () => {
    expect(approvalToastMessage({ toolName: "file-write", args: { path: "a.md" }, subAgent: "researcher", chatSessionId: "s1" })).toBe(
      'researcher wants file-write({"path":"a.md"}) · from a chat',
    );
  });

  test("long arguments are cut", () => {
    const msg = approvalToastMessage({ toolName: "web-search", args: { query: "x".repeat(200) } });
    expect(msg.length).toBeLessThan(120);
    expect(msg).toContain("…");
  });
});

describe("approval-watcher (WS push invalidation, zero setInterval)", () => {
  test("contains zero setInterval polling loops", () => {
    const src = readFileSync(resolve(import.meta.dir, "approval-watcher.ts"), "utf-8");
    expect(src).not.toMatch(/\bsetInterval\s*\(/);
  });

  test("fetches once on start and refreshes on push invalidation without idle polling", async () => {
    let calls = 0;
    let empty = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("pending-approvals")) {
        calls += 1;
        return new Response(
          JSON.stringify({
            approvals: empty
              ? []
              : [{ runId: "r1", agentId: "a1", gateId: "g1", toolName: "shell-execute", args: { cmd: "ls" } }],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const listeners: (() => void)[] = [];
    const stop = startApprovalWatcher({
      subscribe: (onPush) => {
        listeners.push(onPush);
        return () => {
          const idx = listeners.indexOf(onPush);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    expect(get(pendingApprovals).length).toBe(1);

    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1);

    empty = true;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(2);
    expect(get(pendingApprovals).length).toBe(0);

    stop();
  });
});
