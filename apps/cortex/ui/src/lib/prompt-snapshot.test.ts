import { describe, expect, test } from "bun:test";
import type { GoalWire, ScheduleWire } from "./goal-view.js";
import { buildSnapshot, captureRunAs, changeWords, configSummary, normalizeSnapshot, planConfigApply, runAsStart, runAsSummary, snapshotBadge } from "./prompt-snapshot.js";

const CFG = { provider: "ollama", model: "qwen3:4b", tools: ["git"], workspace: "/w", additionalRoots: ["/a", "/b"], maxIterations: 5, boundAgent: { agentId: "x", name: "X" }, runId: "r" };

const goal = (over: Partial<GoalWire> = {}): GoalWire => ({
  id: "g",
  objective: "o",
  criteria: [{ id: "c1", text: "says done", check: { kind: "rubric" } }, { id: "c2", text: "has ok", check: { kind: "regex" } }],
  budget: { maxSegments: 4, maxCostUsd: 1 },
  status: "active",
  segments: 1,
  spent: { costUsd: 0, tokens: 0, wallClockMs: 0 },
  verdictHistory: [],
  ...over,
});
const sched = (over: Partial<ScheduleWire> = {}): ScheduleWire => ({ id: "s", kind: "loop", spec: "5m", prompt: "p", expiresAt: Date.now() + 1e6, runs: 0, lastStatus: null, ...over });

describe("save: buildSnapshot", () => {
  test("includes the config without session keys; off or empty gives no snapshot", () => {
    const s = buildSnapshot(CFG, { includeConfig: true, runAs: "message" }, {});
    expect(s?.config).toEqual({ provider: "ollama", model: "qwen3:4b", tools: ["git"], workspace: "/w", additionalRoots: ["/a", "/b"], maxIterations: 5 });
    expect(buildSnapshot(CFG, { includeConfig: false, runAs: "message" }, {})).toBeNull();
  });

  test("loop and goal are captured only when chosen and present; message keeps today's behavior", () => {
    const cap = captureRunAs(goal(), [sched()]);
    expect(buildSnapshot({}, { includeConfig: false, runAs: "loop" }, cap)?.runAs).toEqual({ kind: "loop", scheduleKind: "loop", spec: "5m" });
    const g = buildSnapshot({}, { includeConfig: false, runAs: "goal" }, cap)?.runAs;
    expect(g).toEqual({ kind: "goal", criteria: [{ id: "c1", text: "says done", check: { kind: "rubric" } }], budget: { maxSegments: 4, maxCostUsd: 1 } });
    expect(buildSnapshot({}, { includeConfig: false, runAs: "loop" }, {})).toBeNull();
  });

  test("a loop keeps its lifetime and per-fire cost cap; a goal keeps regex and must-include criteria in full", () => {
    const loop = captureRunAs(null, [sched({ createdAt: 1_000, expiresAt: Date.now() + 1e6, maxCostUsd: 0.25 })]).loop;
    expect(loop).toMatchObject({ kind: "loop", scheduleKind: "loop", spec: "5m", maxCostUsd: 0.25 });
    expect((loop as { ttlMs?: number }).ttlMs).toBeGreaterThan(0);
    const g = goal({
      criteria: [
        { id: "c1", text: "says done", check: { kind: "rubric" } },
        { id: "c2", text: "has ok", check: { kind: "regex", pattern: "^ok\\b" } },
        { id: "c3", text: "names the file", check: { kind: "must-include", value: "report.md" } },
        { id: "c4", text: "pattern not on the wire", check: { kind: "regex" } },
      ],
    });
    expect(captureRunAs(g, []).goal).toMatchObject({
      criteria: [
        { id: "c1", text: "says done", check: { kind: "rubric" } },
        { id: "c2", text: "has ok", check: { kind: "regex", pattern: "^ok\\b" } },
        { id: "c3", text: "names the file", check: { kind: "must-include", value: "report.md" } },
      ],
    });
  });

  test("a saved loop and goal start through the existing paths with the caps and full criteria", () => {
    const now = Date.now();
    const loop = captureRunAs(null, [sched({ createdAt: now, expiresAt: now + 3_600_000, maxCostUsd: 0.5 })], now).loop;
    expect(runAsStart(loop, "p")).toMatchObject({ kind: "loop", ttlMs: 3_600_000, maxCostUsd: 0.5 });
    const crit = [{ id: "c2", text: "has ok", check: { kind: "regex" as const, pattern: "ok" } }];
    expect(runAsStart({ kind: "goal", criteria: crit }, "o")).toMatchObject({ kind: "goal", criteria: crit });
  });

  test("a finished goal and an expired loop are not offered", () => {
    expect(captureRunAs(goal({ status: "achieved" }), [sched({ expiresAt: 1 })])).toEqual({});
  });
});

describe("use: planConfigApply", () => {
  const snap = normalizeSnapshot({ config: { provider: "anthropic", model: "m", tools: ["git"] } })!;

  test("restores exactly: the target equals the snapshot config", () => {
    const plan = planConfigApply(snap, CFG);
    expect(plan.action).toBe("apply");
    expect(plan.target).toEqual(snap.config!);
  });

  test("replacing or removing settings, or a model change, asks first; applying the same config does nothing", () => {
    expect(planConfigApply(snap, CFG).needsConfirm).toBe(true);
    expect(planConfigApply(snap, snap.config!).action).toBe("none");
    const add = normalizeSnapshot({ config: { provider: "ollama", model: "m", maxIterations: 3 } })!;
    expect(planConfigApply(add, { provider: "ollama", model: "m" }).needsConfirm).toBe(false);
  });

  test("a bound chat refuses the config and names the agent", () => {
    const plan = planConfigApply(snap, CFG, "Reviewer");
    expect(plan).toMatchObject({ action: "refuse-bound", boundTo: "Reviewer" });
  });

  test("keys the server swept keep their current value instead of being wiped", () => {
    const s = normalizeSnapshot({ config: { model: "m", rawConfig: { a: 1 } }, omitted: ["rawConfig", "apiKey"] })!;
    const plan = planConfigApply(s, { model: "m", rawConfig: { a: 1, authToken: "kept" }, apiKey: "kept-too" });
    expect(plan.target).toEqual({ model: "m", rawConfig: { a: 1, authToken: "kept" }, apiKey: "kept-too" });
    expect(plan.action).toBe("none");
  });

  test("words and summary read plainly and never print values of credentials", () => {
    expect(changeWords(planConfigApply(snap, CFG).changes)).toContain("changed");
    const lines = configSummary({ ...CFG, rawConfig: { x: 1 } });
    expect(lines).toContain("Model: ollama / qwen3:4b");
    expect(lines).toContain("Workspace: /w + 2 extra folders");
    expect(lines.at(-1)).toBe("1 other setting");
  });
});

describe("runAs mapping", () => {
  test("loop maps to the schedule start with the prompt text; goal to a proposal; message to none", () => {
    expect(runAsStart({ kind: "loop", scheduleKind: "cron", spec: "0 9 * * 1", maxCostUsd: 0.5 }, "check")).toEqual({ kind: "loop", scheduleKind: "cron", spec: "0 9 * * 1", prompt: "check", maxCostUsd: 0.5 });
    expect(runAsStart({ kind: "goal", budget: { maxSegments: 2 } }, "ship it")).toEqual({ kind: "goal", objective: "ship it", budget: { maxSegments: 2 } });
    expect(runAsStart({ kind: "message" }, "x")).toBeNull();
    expect(runAsStart(undefined, "x")).toBeNull();
  });

  test("summaries say what will run", () => {
    expect(runAsSummary({ kind: "loop", scheduleKind: "loop", spec: "5m" }, "poll")).toBe("Re-runs every 5m: poll");
    expect(runAsSummary({ kind: "goal", budget: { maxSegments: 3 } }, "ship")).toContain("3 segments");
  });

  test("badge names config, run-as or both", () => {
    expect(snapshotBadge(null)).toBeNull();
    expect(snapshotBadge({ config: { a: 1 } })).toBe("config");
    expect(snapshotBadge({ runAs: { kind: "goal" } })).toBe("goal");
    expect(snapshotBadge({ config: { a: 1 }, runAs: { kind: "loop", scheduleKind: "loop", spec: "1h" } })).toBe("config + loop");
  });
});
