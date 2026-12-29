/**
 * Pins the single post-run handler: truthful classification of a finished gateway result, one
 * self-contained report turn per run (no passive stub), bounded output/error, the `runs.get` hint,
 * live WS `chat` + `notifications` events, the durable queue when Home Chat is busy or paused, and
 * the awaiting-approval skip.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { createGatewayAgent, updateGatewayAgent } from "../db/queries.js";
import { listQueuedWakes } from "../db/queued-wake-queries.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { ChatSessionBusyError } from "../services/chat-session-service.js";
import { classifyGatewayRunResult } from "../services/gateway-run-outcome.js";
import { addResourceChangeListener } from "../services/resource-events.js";
import {
  deliverAutonomousRun,
  formatAutonomousRunReport,
  MAX_RUN_REPORT_TEXT_CHARS,
  type AutonomousRunReport,
} from "../services/autonomous-run-delivery.js";
import { GatewayLiveRuns, settleGatewayRun } from "../services/gateway-live-runs.js";

describe("classifyGatewayRunResult", () => {
  test("max_iterations is failed with the exact reason, never completed", () => {
    const v = classifyGatewayRunResult({ output: "partial", success: false, terminatedBy: "max_iterations", metadata: { tokensUsed: 42 } });
    expect(v.status).toBe("failed");
    expect(v.error).toContain("max_iterations");
    expect(v.output).toBe("partial");
    expect(v.tokensUsed).toBe(42);
    expect(v.terminatedBy).toBe("max_iterations");
  });
  test("success:false with an explicit error surfaces that error", () => {
    expect(classifyGatewayRunResult({ output: "", success: false, error: "tool exploded" })).toMatchObject({
      status: "failed",
      error: "tool exploded",
    });
  });
  test("a final answer is completed; awaiting-approval is paused (skipped)", () => {
    expect(classifyGatewayRunResult({ output: "done", success: true, terminatedBy: "final_answer" })).toMatchObject({
      status: "completed",
      output: "done",
    });
    expect(classifyGatewayRunResult({ status: "awaiting-approval", output: "" }).status).toBe("paused");
    expect(classifyGatewayRunResult({ status: "awaiting-interaction" }).status).toBe("paused");
  });
  test("P2-1: user-stop classifies truthfully as stopped, never failed or completed", () => {
    const byTerminated = classifyGatewayRunResult({
      output: "partial work",
      success: false,
      terminatedBy: "user-stop",
      metadata: { tokensUsed: 18 },
    });
    expect(byTerminated.status).toBe("stopped");
    expect(byTerminated.error).toBeUndefined();
    expect(byTerminated.output).toBe("partial work");
    expect(byTerminated.terminatedBy).toBe("user-stop");

    const byStopRecord = classifyGatewayRunResult({
      output: "",
      success: false,
      stop: { kind: "user-stopped" },
    });
    expect(byStopRecord.status).toBe("stopped");
    expect(byStopRecord.error).toBeUndefined();

    const byStatus = classifyGatewayRunResult({ status: "stopped", output: "" });
    expect(byStatus.status).toBe("stopped");

    const reportText = formatAutonomousRunReport({
      runId: "run-stop-1",
      botId: "bot-a",
      name: "Nightly scan",
      source: "manual",
      status: "stopped",
      output: "partial work",
      terminatedBy: "user-stop",
    });
    expect(reportText).toContain("was stopped");
    expect(reportText).not.toContain("FAILED");
    expect(reportText).not.toContain("Alert:");
    expect(reportText).not.toContain("completed");
  });
});

describe("settleGatewayRun", () => {
  const outcome = { runId: "r", agentId: "a", status: "completed" as const };
  test("the caller's own onRunCompleted wins; the shared sink is not called twice", async () => {
    const calls: string[] = [];
    settleGatewayRun(() => { calls.push("own"); }, () => { calls.push("sink"); }, { agentName: "n", source: "reflex" }, outcome);
    await Promise.resolve();
    expect(calls).toEqual(["own"]);
  });
  test("without a caller callback the sink gets the outcome and context", async () => {
    const seen: unknown[] = [];
    settleGatewayRun(undefined, (o, ctx) => { seen.push([o.runId, ctx.source]); }, { agentName: "n", source: "cron" }, outcome);
    await Promise.resolve();
    expect(seen).toEqual([["r", "cron"]]);
  });
});

describe("GatewayLiveRuns", () => {
  test("steer/stop reach a registered run and are gone after remove", async () => {
    const live = new GatewayLiveRuns();
    const steered: string[] = [];
    let stopped = "";
    live.add("run-1", {
      steer: (id, text) => { steered.push(`${id}:${text}`); return { accepted: true, id: "m1" }; },
      stop: async (reason) => { stopped = reason ?? ""; },
    });
    expect(live.steer("run-1", "hi")).toEqual({ live: true, receipt: { accepted: true, id: "m1" } });
    expect(steered).toEqual(["run-1:hi"]);
    expect(await live.stop("run-1", "bye")).toBe(true);
    expect(stopped).toBe("bye");
    live.remove("run-1");
    expect(live.steer("run-1", "x")).toEqual({ live: false });
    expect(await live.stop("run-1", "x")).toBe(false);
  });
});

describe("deliverAutonomousRun", () => {
  let db: Database;
  let homeId: string;
  const events: Array<{ resource: string; action?: string; id?: string; detail?: Readonly<Record<string, unknown>> }> = [];
  let unsub: () => void;
  let seq = 0;

  const report = (over: Partial<AutonomousRunReport> = {}): AutonomousRunReport => ({
    runId: `run-${++seq}`,
    botId: "bot-a",
    name: "Nightly scan",
    source: "cron",
    status: "completed",
    output: "All good.",
    durationMs: 2500,
    tokensUsed: 120,
    ...over,
  });

  beforeEach(() => {
    db = openDatabase(":memory:");
    createGatewayAgent(
      db,
      "bot-a",
      "bot-a",
      JSON.stringify({
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        autonomic: { manifest: { schemaVersion: "1", id: "bot-a", name: "bot-a", autonomy: { defaultAction: "deny" } } },
      }),
      null,
      "gateway",
    );
    const home = ensureBotHomeSession(db, "bot-a");
    homeId = home.ok ? home.homeSessionId : "";
    events.length = 0;
    unsub = addResourceChangeListener((resource, action, id, detail) => {
      events.push({ resource, ...(action ? { action } : {}), ...(id ? { id } : {}), ...(detail ? { detail } : {}) });
    });
  });
  afterEach(() => {
    unsub();
    db.close();
  });

  test("success: ONE self-contained report turn with status, name, duration, tokens, output, runId and runs.get hint", async () => {
    const r = report({ runId: "run-ok" });
    const res = await deliverAutonomousRun({ db, report: r });
    expect(res).toEqual({ mode: "persisted", sessionId: homeId });
    const turns = getChatTurns(db, homeId);
    expect(turns).toHaveLength(1);
    const text = turns[0]!.content;
    expect(text).toContain("Scheduled run \"Nightly scan\" completed");
    expect(text).toContain("run run-ok");
    expect(text).toContain("2.5s");
    expect(text).toContain("120 tokens");
    expect(text).toContain("All good.");
    expect(text).toContain('cortex({ op: "runs.get", input: { runId: "run-ok" } })');
    expect(turns[0]!.runId).toBe("run-ok");
  });

  test("failure: Alert with the exact reason and terminatedBy; never says completed", async () => {
    const r = report({ runId: "run-bad", status: "failed", error: "Run ended without finishing: it hit the iteration limit (max_iterations).", terminatedBy: "max_iterations", output: "half an answer" });
    await deliverAutonomousRun({ db, report: r });
    const turns = getChatTurns(db, homeId);
    expect(turns).toHaveLength(1);
    const text = turns[0]!.content;
    expect(text.startsWith("Alert:")).toBe(true);
    expect(text).toContain("FAILED [max_iterations]");
    expect(text).toContain("iteration limit");
    expect(text).toContain("Partial output:");
    expect(text).not.toContain("completed");
    expect(text).toContain("runs.get");
  });

  test("output and error are bounded to 1500 chars", () => {
    const long = "x".repeat(5000);
    const longest = (s: string): number => Math.max(...(s.match(/x+/g) ?? [""]).map((m) => m.length));
    const ok = formatAutonomousRunReport(report({ output: long }));
    expect(longest(ok)).toBe(MAX_RUN_REPORT_TEXT_CHARS);
    const bad = formatAutonomousRunReport(report({ status: "failed", error: long }));
    expect(longest(bad)).toBe(MAX_RUN_REPORT_TEXT_CHARS);
  });

  test("emits a chat turn event and a notifications unread event with the run's facts", async () => {
    await deliverAutonomousRun({ db, report: report({ runId: "run-ws", source: "manual", status: "failed", error: "boom" }) });
    expect(events.some((e) => e.resource === "chat" && e.action === "turn" && e.id === homeId)).toBe(true);
    const note = events.find((e) => e.resource === "notifications");
    expect(note?.action).toBe("bot-run-report");
    expect(note?.id).toBe("bot-a");
    expect(note?.detail).toMatchObject({
      kind: "bot-run-report", botId: "bot-a", sessionId: homeId, runId: "run-ws", status: "failed", source: "manual", delivery: "persisted",
    });
  });

  test("silent-unless-alert skips success but delivers failure", async () => {
    const delivery = { target: "silent-unless-alert" as const, letAutonomicReact: false };
    expect((await deliverAutonomousRun({ db, report: report(), delivery })).mode).toBe("skipped");
    expect(getChatTurns(db, homeId)).toHaveLength(0);
    await deliverAutonomousRun({ db, report: report({ status: "failed", error: "x" }), delivery });
    expect(getChatTurns(db, homeId)).toHaveLength(1);
  });

  test("the same run is never delivered twice", async () => {
    const r = report({ runId: "run-dup" });
    await deliverAutonomousRun({ db, report: r });
    expect(await deliverAutonomousRun({ db, report: r })).toEqual({ mode: "skipped", reason: "duplicate" });
    expect(getChatTurns(db, homeId)).toHaveLength(1);
  });

  test("react: one wake turn carrying the fenced report + never-re-run guidance, and no extra stub", async () => {
    const wakes: string[] = [];
    const res = await deliverAutonomousRun({
      db,
      report: report({ runId: "run-react", status: "failed", error: "hit max_iterations" }),
      delivery: { target: "home-chat", letAutonomicReact: true },
      runSessionTurn: async (_s, m) => { wakes.push(m); },
    });
    expect(res.mode).toBe("woke");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("<agent_message");
    expect(wakes[0]).toContain("hit max_iterations");
    expect(wakes[0]).toContain("Do NOT re-run");
    expect(getChatTurns(db, homeId)).toHaveLength(0);
  });

  test("busy Home Chat: report persisted once + a durable pointer wake queued (no second stub)", async () => {
    const res = await deliverAutonomousRun({
      db,
      report: report({ runId: "run-busy", output: "Important payload" }),
      delivery: { target: "home-chat", letAutonomicReact: true },
      runSessionTurn: async () => { throw new ChatSessionBusyError(homeId); },
    });
    expect(res.mode).toBe("queued");
    expect(getChatTurns(db, homeId)).toHaveLength(1);
    expect(getChatTurns(db, homeId)[0]!.content).toContain("Important payload");
    const queued = listQueuedWakes(db, "bot-a", "reflex");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.meta.reason).toBe("busy");
    expect(queued[0]!.content).toContain("already in this chat");
    expect(queued[0]!.content).not.toContain("Important payload");
  });

  test("paused Bot: runSessionTurn is skipped, report persisted once, wake queued", async () => {
    updateGatewayAgent(db, "bot-a", { status: "paused" });
    let calls = 0;
    const res = await deliverAutonomousRun({
      db,
      report: report({ runId: "run-paused" }),
      delivery: { target: "home-chat", letAutonomicReact: true },
      runSessionTurn: async () => { calls += 1; },
    });
    expect(res.mode).toBe("queued");
    expect(calls).toBe(0);
    expect(getChatTurns(db, homeId)).toHaveLength(1);
    expect(listQueuedWakes(db, "bot-a", "reflex")[0]!.meta.reason).toBe("paused");
  });
});
