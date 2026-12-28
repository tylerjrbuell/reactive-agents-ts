import { describe, expect, test } from "bun:test";
import { approvalArgRows, approvalFullArgs } from "@reactive-agents/ui-core";
import { decideChatApproval, denyAndStopChatApproval, startChatApproval } from "./chat-approvals.js";
import { decideLiveApproval } from "./chat-live-approval.js";
import { redactSecrets } from "./run-error.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("approval parameters in Cortex are masked with redactSecrets", () => {
  test("the rows and the full text of a gated call never show a credential-shaped token", () => {
    const args = { header: "Authorization: Bearer sk-abcdefghijklmnop12345" };
    expect(approvalArgRows(args, redactSecrets)[0]!.value).not.toContain("sk-abcdefghijklmnop12345");
    expect(approvalFullArgs(args, redactSecrets)).not.toContain("sk-abcdefghijklmnop12345");
  });
});

describe("decideChatApproval", () => {
  test("posts to the session-scoped route and reads completed vs re-paused", async () => {
    const seen: { url: string; body: string }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body) });
      return json(url.includes("r2") ? { ok: true, status: "awaiting-approval" } : { ok: true, status: "completed", reply: "done" });
    };
    expect(await decideChatApproval("s 1", "r1", "approve", undefined, f)).toEqual({ ok: true, status: "completed" });
    expect(await decideChatApproval("s1", "r2", "approve", undefined, f)).toEqual({ ok: true, status: "awaiting-approval" });
    expect(seen[0]!.url).toContain("/api/chat/sessions/s%201/approvals/r1/approve");
    expect(seen[0]!.body).toBe("{}");
  });

  test("deny forwards a trimmed reason; dismiss reports dismissed", async () => {
    const bodies: string[] = [];
    const f = async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return json({ ok: true });
    };
    expect(await decideChatApproval("s", "r", "deny", "  not that file ", f)).toEqual({ ok: true, status: "completed" });
    expect(bodies[0]).toBe(JSON.stringify({ reason: "not that file" }));
    expect(await decideChatApproval("s", "r", "dismiss", undefined, f)).toEqual({ ok: true, status: "dismissed" });
  });

  test("server and network failures come back as values, not throws", async () => {
    expect(await decideChatApproval("s", "r", "approve", undefined, async () => json({ error: "config changed" }, 422))).toEqual({
      ok: false,
      status: 422,
      error: "config changed",
    });
    const down = await decideChatApproval("s", "r", "approve", undefined, async () => {
      throw new Error("offline");
    });
    expect(down).toEqual({ ok: false, status: 0, error: "offline" });
  });
});

describe("denyAndStopChatApproval", () => {
  test("posts to the deny-stop route with a trimmed reason and answers stopped", async () => {
    const seen: { url: string; body: string }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body) });
      return json({ ok: true, status: "stopped" });
    };
    expect(await denyAndStopChatApproval("s 1", "r1", "  wrong file ", f)).toEqual({ ok: true });
    expect(seen[0]!.url).toContain("/api/chat/sessions/s%201/approvals/r1/deny-stop");
    expect(seen[0]!.body).toBe(JSON.stringify({ reason: "wrong file" }));
    expect(await denyAndStopChatApproval("s", "r", undefined, async () => json({ error: "gone" }, 404))).toEqual({ ok: false, status: 404, error: "gone" });
  });
});

describe("decideLiveApproval stop", () => {
  test("deny with stop sends stop: true to the shared desk route, by gate", async () => {
    const bodies: string[] = [];
    const f = (async (_u: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return json({ ok: true });
    }) as typeof fetch;
    expect(await decideLiveApproval("r", "deny", "no", f, "g1", true)).toEqual({ ok: true });
    expect(JSON.parse(bodies[0]!)).toEqual({ reason: "no", gateId: "g1", stop: true });
    await decideLiveApproval("r", "deny", "no", f, "g1");
    expect(JSON.parse(bodies[1]!)).toEqual({ reason: "no", gateId: "g1" });
  });
});

describe("startChatApproval", () => {
  test("posts to the /start route and answers on the immediate reply", async () => {
    const seen: { url: string; body: string }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body) });
      return json({ started: true, message: "m" });
    };
    expect(await startChatApproval("s 1", "r1", "approve", undefined, f)).toEqual({ ok: true });
    expect(await startChatApproval("s", "r", "deny", "  no ", f)).toEqual({ ok: true });
    expect(seen[0]!.url).toContain("/api/chat/sessions/s%201/approvals/r1/approve/start");
    expect(seen[1]!.url).toContain("/approvals/r/deny/start");
    expect(seen[1]!.body).toBe(JSON.stringify({ reason: "no" }));
  });

  test("a refusal or a network failure comes back as a value", async () => {
    expect(await startChatApproval("s", "r", "approve", undefined, async () => json({ error: "A turn is running" }, 409))).toEqual({ ok: false, status: 409, error: "A turn is running" });
    expect(await startChatApproval("s", "r", "approve", undefined, async () => { throw new Error("offline"); })).toEqual({ ok: false, status: 0, error: "offline" });
  });

  test("forwards multi-grant bundles (grants[]) in startChatApproval, decideChatApproval, and decideLiveApproval", async () => {
    const bodies: unknown[] = [];
    const f = (async (_u: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json({ ok: true, started: true, status: "completed", message: "m" });
    }) as typeof fetch;
    const grants = [
      { scope: "workspace" as const, workspaceRoot: "/repo", target: "shell:bun run repo" },
      { scope: "workspace" as const, workspaceRoot: "/repo", target: "shell:cargo check" },
    ];
    await startChatApproval("s1", "r1", "approve", undefined, f, { grants });
    await decideChatApproval("s1", "r1", "approve", undefined, f, { grants });
    await decideLiveApproval("r1", "approve", undefined, f, "g1", false, { grants });
    expect(bodies[0]).toEqual({ grants });
    expect(bodies[1]).toEqual({ grants });
    expect(bodies[2]).toEqual({ gateId: "g1", grants });
  });
});
