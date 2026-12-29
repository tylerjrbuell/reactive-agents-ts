import { describe, expect, it } from "bun:test";
import {
  formatRunCost,
  formatRunDuration,
  resolveBotWorkspaceTab,
  runStatusLabel,
  runStatusTone,
  truncateRunSummary,
  fetchBotHomeChat,
} from "./bot-home-chat.js";

describe("bot-home-chat UI helpers", () => {
  it("resolves Bot Workspace tab with home-chat as default", () => {
    expect(resolveBotWorkspaceTab(null)).toBe("home-chat");
    expect(resolveBotWorkspaceTab("")).toBe("home-chat");
    expect(resolveBotWorkspaceTab("unknown")).toBe("home-chat");
    expect(resolveBotWorkspaceTab("home-chat")).toBe("home-chat");
    expect(resolveBotWorkspaceTab("team")).toBe("team");
    expect(resolveBotWorkspaceTab("config")).toBe("config");
    expect(resolveBotWorkspaceTab("triggers")).toBe("config");
  });

  it("formats autonomous run durations cleanly", () => {
    expect(formatRunDuration(null)).toBe("Running");
    expect(formatRunDuration(450)).toBe("450ms");
    expect(formatRunDuration(2350)).toBe("2.4s");
    expect(formatRunDuration(125_000)).toBe("2m 5s");
  });

  it("formats autonomous run cost with partial marker when incomplete", () => {
    expect(formatRunCost(0, true)).toBe("$0.00");
    expect(formatRunCost(0.0042, true)).toBe("$0.0042");
    expect(formatRunCost(0.128, true)).toBe("$0.13");
    expect(formatRunCost(0.02, false)).toBe("$0.02+");
  });

  it("maps run status to tone and human label", () => {
    expect(runStatusTone("completed")).toBe("ok");
    expect(runStatusLabel("completed")).toBe("Completed");
    expect(runStatusTone("failed")).toBe("bad");
    expect(runStatusLabel("failed")).toBe("Failed");
    expect(runStatusTone("stopped")).toBe("neutral");
    expect(runStatusLabel("stopped")).toBe("Stopped");
    expect(runStatusLabel("cancelled")).toBe("Stopped");
    expect(runStatusTone("live")).toBe("accent");
    expect(runStatusLabel("live")).toBe("Running");
    expect(runStatusTone("paused")).toBe("warn");
    expect(runStatusLabel("paused")).toBe("Paused");
  });

  it("truncates long summaries without breaking short text", () => {
    expect(truncateRunSummary("Short summary", 40)).toBe("Short summary");
    const long = "A".repeat(180);
    const out = truncateRunSummary(long, 60);
    expect(out.length).toBeLessThanOrEqual(61);
    expect(out.endsWith("…")).toBe(true);
  });

  it("fetchBotHomeChat handles ok and error responses", async () => {
    const okRes = await fetchBotHomeChat("ops-bot", "http://localhost:4321", async () =>
      new Response(
        JSON.stringify({
          botId: "ops-bot",
          homeSessionId: "sess-123",
          created: false,
          autonomousRuns: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.data.homeSessionId).toBe("sess-123");
    }

    const errRes = await fetchBotHomeChat("missing", "http://localhost:4321", async () =>
      new Response(JSON.stringify({ error: "Autonomic not found." }), { status: 404 }),
    );
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.status).toBe(404);
      expect(errRes.error).toBe("Autonomic not found.");
    }
  });
});
