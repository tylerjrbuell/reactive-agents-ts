import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { get } from "svelte/store";
import {
  approvalToastMessage,
  clearApproval,
  clearSessionApprovals,
  dismissSessionApprovalToasts,
  pendingApprovals,
  setApprovalView,
  startApprovalWatcher,
  upsertPendingApproval,
} from "./approval-watcher.js";
import { toast } from "./toast-store.js";
import { APPROVAL_SUMMARY_KEY, approvalToastPlan } from "../approval-surface.js";
import type { PendingApprovalWire } from "../waiting-on-you.js";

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

describe("approvalToastPlan (collapse a stack of approval toasts)", () => {
  const a = (runId: string, chat?: string): PendingApprovalWire => ({
    runId,
    agentId: "ag",
    gateId: `g-${runId}`,
    toolName: "file-write",
    args: {},
    ...(chat ? { chatSessionId: chat } : {}),
  });

  test("none and one approval keep per-approval toasts", () => {
    expect(approvalToastPlan([])).toEqual({ kind: "each", approvals: [] });
    expect(approvalToastPlan([a("r1")])).toEqual({ kind: "each", approvals: [a("r1")] });
  });

  test("two or more collapse into one summary linking the first", () => {
    expect(approvalToastPlan([a("r1"), a("r2")])).toEqual({ kind: "summary", count: 2, href: "/run/r1" });
    expect(approvalToastPlan([a("r1", "s 1"), a("r2"), a("r3")])).toEqual({ kind: "summary", count: 3, href: "/chat?session=s%201" });
  });

  test("the watcher raises one summary toast for two approvals, then individual ones when one is left", () => {
    // Other tests in this process leave unrelated toasts in the shared queue.
    const keys = () => toast.get().flatMap((t) => (t.key?.startsWith("approval:") ? [t.key] : []));
    globalThis.fetch = (async (_input: RequestInfo | URL) => new Response("{}", { status: 200 })) as typeof fetch;
    const stop = startApprovalWatcher({ subscribe: () => () => {} });
    pendingApprovals.set([a("r1"), a("r2")]);
    expect(keys()).toEqual([APPROVAL_SUMMARY_KEY]);
    expect(toast.get().find((t) => t.key === APPROVAL_SUMMARY_KEY)?.title).toBe("2 approvals need you");
    pendingApprovals.set([a("r1")]);
    expect(keys()).toEqual(["approval:r1|g-r1"]);
    pendingApprovals.set([]);
    expect(keys()).toEqual([]);
    stop();
  });

  test("P1-4: upsertPendingApproval inserts and deduplicates live subagent approvals immediately", () => {
    upsertPendingApproval({
      runId: "root-1",
      agentId: "sess-1",
      chatSessionId: "sess-1",
      gateId: "g-child-1",
      toolName: "file-write",
      args: { path: "notes.md" },
      subAgent: "writer",
    });
    expect(get(pendingApprovals)).toHaveLength(1);
    expect(get(pendingApprovals)[0]?.subAgent).toBe("writer");

    // Upserting the same runId|gateId deduplicates instead of duplicating
    upsertPendingApproval({
      runId: "root-1",
      agentId: "sess-1",
      chatSessionId: "sess-1",
      gateId: "g-child-1",
      toolName: "file-write",
      args: { path: "notes.md" },
      subAgent: "writer",
      reason: "Needs approval",
    });
    expect(get(pendingApprovals)).toHaveLength(1);
    expect(get(pendingApprovals)[0]?.reason).toBe("Needs approval");

    clearApproval("root-1", "g-child-1");
    expect(get(pendingApprovals)).toHaveLength(0);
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

  test("P1-4: upsertPendingApproval inserts and deduplicates live subagent approvals immediately", () => {
    upsertPendingApproval({
      runId: "root-1",
      agentId: "sess-1",
      chatSessionId: "sess-1",
      gateId: "g-child-1",
      toolName: "file-write",
      args: { path: "notes.md" },
      subAgent: "writer",
    });
    expect(get(pendingApprovals)).toHaveLength(1);
    expect(get(pendingApprovals)[0]?.subAgent).toBe("writer");

    // Upserting the same runId|gateId deduplicates instead of duplicating
    upsertPendingApproval({
      runId: "root-1",
      agentId: "sess-1",
      chatSessionId: "sess-1",
      gateId: "g-child-1",
      toolName: "file-write",
      args: { path: "notes.md" },
      subAgent: "writer",
      reason: "Needs approval",
    });
    expect(get(pendingApprovals)).toHaveLength(1);
    expect(get(pendingApprovals)[0]?.reason).toBe("Needs approval");

    clearApproval("root-1", "g-child-1");
    expect(get(pendingApprovals)).toHaveLength(0);
  });

  test("auto-dismisses session-scoped Approval needed toasts when switching away from or deleting a paused session", () => {
    const approvalKeys = () => toast.get().flatMap((t) => (t.key?.startsWith("approval:") ? [t.key] : []));
    globalThis.fetch = (async (_input: RequestInfo | URL) => new Response("{}", { status: 200 })) as typeof fetch;
    const stop = startApprovalWatcher({ subscribe: () => () => {} });

    const pausedS1: PendingApprovalWire = {
      runId: "r-s1",
      agentId: "a-s1",
      gateId: "g-s1",
      toolName: "shell-execute",
      args: { command: "rm -rf tmp" },
      chatSessionId: "s1",
    };

    // 1. User is viewing paused session s1 (inline card on screen -> no toast).
    const releaseS1 = setApprovalView({ kind: "chat", sessionId: "s1" });
    pendingApprovals.set([pausedS1]);
    expect(approvalKeys()).toEqual([]);

    // Switching away from paused session s1 to s2 must NOT pop up a stale Approval needed toast for s1.
    const releaseS2 = setApprovalView({ kind: "chat", sessionId: "s2" });
    releaseS1();
    expect(approvalKeys()).toEqual([]);

    // A brand-new gateId on s1 later still surfaces when s2 is open.
    const newGateS1: PendingApprovalWire = { ...pausedS1, gateId: "g-s1-new" };
    pendingApprovals.set([newGateS1]);
    expect(approvalKeys()).toEqual(["approval:r-s1|g-s1-new"]);

    // Explicit dismissSessionApprovalToasts("s1") dismisses it immediately.
    dismissSessionApprovalToasts("s1");
    expect(approvalKeys()).toEqual([]);

    // 2. Deleting a paused session clears both its pendingApprovals and any active toast immediately.
    const pausedS3: PendingApprovalWire = {
      runId: "r-s3",
      agentId: "a-s3",
      gateId: "g-s3",
      toolName: "file-write",
      args: { path: "x.txt" },
      chatSessionId: "s3",
    };
    pendingApprovals.set([pausedS3]);
    expect(approvalKeys()).toEqual(["approval:r-s3|g-s3"]);

    clearSessionApprovals("s3");
    expect(get(pendingApprovals)).toEqual([]);
    expect(approvalKeys()).toEqual([]);

    releaseS2();
    stop();
  });

  test("Svelte 5 $effect cleanup-first navigation from Session A to B/C/D dismisses Session A toast while keeping pendingApprovals intact", () => {
    const approvalKeys = () => toast.get().flatMap((t) => (t.key?.startsWith("approval:") ? [t.key] : []));
    globalThis.fetch = (async (_input: RequestInfo | URL) => new Response("{}", { status: 200 })) as typeof fetch;
    const stop = startApprovalWatcher({ subscribe: () => () => {} });

    const pausedA: PendingApprovalWire = {
      runId: "r-session-a",
      agentId: "a-session-a",
      gateId: "g-session-a",
      toolName: "shell-execute",
      args: { command: "echo hi" },
      chatSessionId: "session-a",
    };

    // 1. User is viewing Session A with a pending approval (inline card shown, no toast).
    const releaseA = setApprovalView({ kind: "chat", sessionId: "session-a" });
    pendingApprovals.set([pausedA]);
    expect(approvalKeys()).toEqual([]);

    // 2. Svelte 5 $effect runs cleanup releaseA() FIRST before mounting Session B.
    releaseA();
    expect(approvalKeys()).toEqual([]);
    const releaseB = setApprovalView({ kind: "chat", sessionId: "session-b" });
    expect(approvalKeys()).toEqual([]);
    // Pending approval stays in pendingApprovals so Inbox and Session A inline card stay intact.
    expect(get(pendingApprovals)).toEqual([pausedA]);

    // 3. Even if a Session A toast was already showing (e.g. arrived while on B), navigating to C and D dismisses it.
    const pausedA2: PendingApprovalWire = { ...pausedA, gateId: "g-session-a-2" };
    pendingApprovals.set([pausedA2]);
    expect(approvalKeys()).toEqual(["approval:r-session-a|g-session-a-2"]);

    releaseB();
    const releaseC = setApprovalView({ kind: "chat", sessionId: "session-c" });
    expect(approvalKeys()).toEqual([]);
    expect(get(pendingApprovals)).toEqual([pausedA2]);

    releaseC();
    const releaseD = setApprovalView({ kind: "chat", sessionId: "session-d" });
    expect(approvalKeys()).toEqual([]);
    expect(get(pendingApprovals)).toEqual([pausedA2]);

    releaseD();
    stop();
  });
});
