// Run: bun run repo test apps/cortex/ui/src/lib/stores/bot-report-notifications.test.ts
import { describe, expect, it } from "bun:test";
import { CORTEX_RESOURCE_CHANGED_TYPE } from "../resource-sync.js";
import {
  botRunReportOfFrame,
  clearSession,
  countReport,
  unreadChipLabel,
  unreadForBot,
  type UnreadBotReportsState,
} from "./bot-report-notifications.js";

const frame = (detail: Record<string, unknown>) => ({
  type: CORTEX_RESOURCE_CHANGED_TYPE,
  payload: { resource: "notifications", action: "bot-run-report", id: "bot1", detail, ts: 5 },
});

describe("bot run report notifications", () => {
  it("reads a bot-run-report frame and ignores other frames", () => {
    const r = botRunReportOfFrame(frame({ kind: "reflex", botId: "bot1", sessionId: "s1", runId: "r1", status: "failed", source: "reflex", name: "Check", ts: 9 }));
    expect(r).toMatchObject({ botId: "bot1", sessionId: "s1", runId: "r1", status: "failed", name: "Check", ts: 9 });
    expect(botRunReportOfFrame({ type: CORTEX_RESOURCE_CHANGED_TYPE, payload: { resource: "chat", action: "turn", id: "s1" } })).toBeNull();
    expect(botRunReportOfFrame({ type: "other" })).toBeNull();
  });

  it("counts per session unless that session is open, and clears on open", () => {
    const rep = botRunReportOfFrame(frame({ botId: "bot1", sessionId: "s1", status: "completed" }))!;
    let s: UnreadBotReportsState = {};
    s = countReport(s, rep, "s1");
    expect(s).toEqual({});
    s = countReport(s, rep, "other");
    s = countReport(s, { ...rep, status: "failed" }, null);
    expect(unreadForBot(s, "bot1")?.count).toBe(2);
    expect(unreadChipLabel(unreadForBot(s, "bot1")!)).toBe("2 reports");
    expect(unreadForBot(s, "nope")).toBeNull();
    expect(clearSession(s, "s1")).toEqual({});
  });
});
