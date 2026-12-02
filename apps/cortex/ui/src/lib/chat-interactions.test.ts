import { describe, expect, test } from "bun:test";
import { replyToChatInteraction } from "./chat-interactions.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("replyToChatInteraction", () => {
  test("posts the value to the session-scoped respond route and reads the outcome", async () => {
    const seen: { url: string; body: string }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body) });
      return json(url.includes("r2") ? { ok: true, status: "awaiting-interaction" } : { ok: true, status: "completed", reply: "done" });
    };
    expect(await replyToChatInteraction("s 1", "r1", { value: false }, f)).toEqual({ ok: true, status: "completed" });
    expect(await replyToChatInteraction("s1", "r2", { value: "blue" }, f)).toEqual({ ok: true, status: "awaiting-interaction" });
    expect(seen[0]!.url).toContain("/api/chat/sessions/s%201/interactions/r1/respond");
    expect(seen[0]!.body).toBe(JSON.stringify({ value: false }));
  });

  test("dismiss posts to the dismiss route (the durable question's Dismiss goes to the server)", async () => {
    let url = "";
    const out = await replyToChatInteraction("s", "r", "dismiss", async (u) => {
      url = u;
      return json({ ok: true });
    });
    expect(out).toEqual({ ok: true, status: "dismissed" });
    expect(url).toContain("/interactions/r/dismiss");
  });

  test("server and network failures come back as values, not throws", async () => {
    expect(await replyToChatInteraction("s", "r", { value: 1 }, async () => json({ error: "config changed" }, 422))).toEqual({ ok: false, status: 422, error: "config changed" });
    const down = await replyToChatInteraction("s", "r", { value: 1 }, async () => {
      throw new Error("offline");
    });
    expect(down).toEqual({ ok: false, status: 0, error: "offline" });
  });
});
