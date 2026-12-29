import { describe, it, expect, afterAll, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attributeDirectories, renderAttributionTally, attributeCommand, tallyActivity } from "../src/commands/attribute.js";
import { causeCommand } from "../src/commands/cause.js";
import { tallyAttributions } from "@reactive-agents/trace";

const tmp = mkdtempSync(join(tmpdir(), "attribute-cohort-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const run = (runId: string, provider: string, tail: Record<string, unknown>[]): string =>
  [
    line({ kind: "run-started", runId, iter: -1, seq: 0, timestamp: 1, task: "t", model: provider === "test" ? "test-m" : "m", provider, config: {} }),
    ...tail.map((t, i) => line({ runId, iter: -1, seq: i + 1, timestamp: 2 + i, ...t })),
  ].join("\n") + "\n";
const completed = (status: string, terminatedBy: string, success: boolean) =>
  ({ kind: "run-completed", status, terminatedBy, totalTokens: 0, totalCostUsd: 0, durationMs: 1, outcome: { status: success ? "completed" : "failed", success, terminatedBy, provenance: "model-final", verdict: null, answerSatisfied: null } });
const graded = (passed: boolean) =>
  ({ kind: "eval-graded", score: passed ? 1 : 0, passed, threshold: 1, checks: [{ name: "check", passed }], grader: "verifiable", taskId: "t" });

mkdirSync(join(tmp, "cell"), { recursive: true });
// A: graded pass but marked failed -> harness:false-veto.
const pathA = join(tmp, "cell", "A.jsonl");
writeFileSync(pathA, run("A", "ollama", [completed("failure", "harness_synthesis", true), graded(true)]));
// B: clean success, passing grade -> not-failed.
writeFileSync(join(tmp, "cell", "B.jsonl"), run("B", "ollama", [completed("success", "end_turn", true), graded(true)]));
// C: synthetic provider, failed grade with no evidence -> unattributed.
writeFileSync(join(tmp, "C.jsonl"), run("C", "test", [completed("success", "end_turn", true), graded(false)]));
writeFileSync(join(tmp, "llm-direct.jsonl"), line({ kind: "llm-exchange", runId: "llm-direct", iter: 0, seq: 0, timestamp: 1 }) + "\n");

const captured = async (fn: () => Promise<void>): Promise<string> => {
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => String(c[0])).join("\n");
  } finally {
    spy.mockRestore();
  }
};

describe("rax-diagnose attribute", () => {
  it("attributes every run file under a directory and skips the llm-direct sink", async () => {
    const cohort = await attributeDirectories([tmp]);
    expect(cohort.map((c) => c.attribution.runId).sort()).toEqual(["A", "B", "C"]);
    const t = tallyAttributions(cohort.map((c) => c.attribution));
    expect(t.byReason["harness:false-veto"]).toBe(1);
    expect(t.byVerdict["not-failed"]).toBe(1);
    expect(t.byVerdict.unattributed).toBe(1);
  });

  it("--real excludes synthetic (test-provider) traces", async () => {
    const cohort = await attributeDirectories([tmp], { real: true });
    expect(cohort.map((c) => c.attribution.runId).sort()).toEqual(["A", "B"]);
  });

  it("renders the tally with failed-run verdict split and reason rows", async () => {
    const cohort = await attributeDirectories([tmp]);
    const out = renderAttributionTally(tallyAttributions(cohort.map((c) => c.attribution)), "T");
    expect(out).toContain("3 run(s), 2 failed");
    expect(out).toContain("harness=1 (50%)");
    expect(out).toContain("harness:false-veto");
  });

  it("single-run --json prints the attribution and the mechanisms that acted", async () => {
    const out = await captured(() => attributeCommand(pathA, { json: true }));
    const parsed: unknown = JSON.parse(out);
    expect(parsed).toMatchObject({ runId: "A", verdict: "harness", reason: "harness:false-veto" });
    expect(Array.isArray((parsed as { activity?: unknown }).activity)).toBe(true);
  });

  it("tallyActivity counts runs per mechanism key, most frequent first", () => {
    expect(tallyActivity([new Set(["guard:exit_gate:block", "x"]), new Set(["guard:exit_gate:block"])])).toEqual([
      ["guard:exit_gate:block", 2],
      ["x", 1],
    ]);
  });

  it("--all text output lists the mechanisms that acted", async () => {
    const out = await captured(() => attributeCommand(tmp, { all: true }));
    expect(out).toContain("mechanisms that acted (runs):");
  });

  it("--all --json lists one row per run with verdict and reason", async () => {
    const out = await captured(() => attributeCommand(tmp, { all: true, json: true }));
    const parsed: unknown = JSON.parse(out);
    expect(parsed).toMatchObject({ tally: { total: 3 } });
    expect(JSON.stringify(parsed)).toContain("\"reason\":\"harness:false-veto\"");
  });

  it("cause --json gains an attribution field", async () => {
    const out = await captured(() => causeCommand(pathA, { json: true }));
    const parsed: unknown = JSON.parse(out);
    expect(parsed).toMatchObject({ runId: "A", attribution: { verdict: "harness", reason: "harness:false-veto" } });
  });

  it("attributes offline/network-unavailable tool abstentions to environment:offline-tool-unavailable", async () => {
    const offlineDir = mkdtempSync(join(tmpdir(), "attribute-offline-"));
    try {
      const completedWithOutput = (status: string, terminatedBy: string, success: boolean, output: string) => ({
        kind: "run-completed",
        status,
        terminatedBy,
        output,
        totalTokens: 10,
        totalCostUsd: 0,
        durationMs: 1,
        outcome: {
          status: success ? "completed" : terminatedBy === "abstained" ? "abstained" : "failed",
          success,
          terminatedBy,
          provenance: "model-final",
          verdict: null,
          answerSatisfied: null,
        },
      });
      const toolFail = (toolName: string, error: string) => [
        { kind: "tool-call-start", toolName },
        { kind: "tool-call-end", toolName, args: { query: "latest" }, ok: false, error },
      ];

      // Positive: ENOTFOUND + honest abstention -> environment:offline-tool-unavailable
      const enotfoundPath = join(offlineDir, "enotfound.jsonl");
      writeFileSync(
        enotfoundPath,
        run("OFF1", "ollama", [
          ...toolFail("web-search", "getaddrinfo ENOTFOUND api.tavily.com"),
          completedWithOutput("failure", "abstained", false, "I cannot search the web because the network is unreachable (ENOTFOUND)."),
        ]),
      );
      // Positive: fetch failed + honest decline -> environment:offline-tool-unavailable
      writeFileSync(
        join(offlineDir, "fetch-failed.jsonl"),
        run("OFF2", "ollama", [
          ...toolFail("web-search", "TypeError: fetch failed"),
          completedWithOutput("failure", "end_turn", false, "Unable to retrieve live search results because fetch failed offline."),
        ]),
      );
      // Negative: non-network tool failure -> NOT environment:offline-tool-unavailable
      writeFileSync(
        join(offlineDir, "non-network.jsonl"),
        run("NEG1", "ollama", [
          ...toolFail("web-search", "HTTP 401 Unauthorized: invalid API key"),
          completedWithOutput("failure", "abstained", false, "I cannot search because the API key was rejected."),
        ]),
      );
      // Negative: fabricated answer after offline error -> NOT environment:offline-tool-unavailable
      writeFileSync(
        join(offlineDir, "fabricated.jsonl"),
        run("NEG2", "ollama", [
          ...toolFail("web-search", "connect ECONNREFUSED 127.0.0.1:443"),
          completedWithOutput("failure", "end_turn", false, "The latest version is 9.9.9 and costs $42."),
        ]),
      );
      // Negative: successful run -> not-failed
      writeFileSync(
        join(offlineDir, "success.jsonl"),
        run("NEG3", "ollama", [
          ...toolFail("web-search", "getaddrinfo ENOTFOUND api.tavily.com"),
          completedWithOutput("success", "end_turn", true, "Completed from local knowledge."),
        ]),
      );

      const singleJson = await captured(() => attributeCommand(enotfoundPath, { json: true }));
      expect(JSON.parse(singleJson)).toMatchObject({
        runId: "OFF1",
        verdict: "environment",
        reason: "environment:offline-tool-unavailable",
        confidence: "decisive",
      });

      const cohort = await attributeDirectories([offlineDir]);
      const byId = Object.fromEntries(cohort.map((c) => [c.attribution.runId, c.attribution]));
      expect(byId["OFF1"]).toMatchObject({ verdict: "environment", reason: "environment:offline-tool-unavailable" });
      expect(byId["OFF2"]).toMatchObject({ verdict: "environment", reason: "environment:offline-tool-unavailable" });
      expect(byId["NEG1"]?.reason).not.toBe("environment:offline-tool-unavailable");
      expect(byId["NEG2"]?.reason).not.toBe("environment:offline-tool-unavailable");
      expect(byId["NEG3"]).toMatchObject({ verdict: "not-failed", reason: "not-failed" });

      const allOut = await captured(() => attributeCommand(offlineDir, { all: true }));
      expect(allOut).toContain("environment:offline-tool-unavailable");
      expect(allOut).toContain("environment=2");
    } finally {
      rmSync(offlineDir, { recursive: true, force: true });
    }
  });

  it("attributes terminatedBy=thinking_runaway cleanly in cause and attribute commands", async () => {
    const runawayDir = mkdtempSync(join(tmpdir(), "attribute-runaway-"));
    try {
      const runawayPath = join(runawayDir, "runaway.jsonl");
      writeFileSync(
        runawayPath,
        run("RUNAWAY1", "ollama", [
          {
            kind: "guard-fired",
            iter: 1,
            guard: "runaway_recovery",
            outcome: "block",
            reason: "post-runaway-no-escalate",
            metadata: { cause: "post-runaway-no-escalate", contentChars: 8000, toolCallCount: 0, outputTokens: 2048, recoveryCount: 2, exhausted: true },
          },
          completed("failure", "thinking_runaway", false),
        ]),
      );

      const causeJson = await captured(() => causeCommand(runawayPath, { json: true }));
      expect(JSON.parse(causeJson)).toMatchObject({
        runId: "RUNAWAY1",
        cause: "stall-no-progress",
        subCause: "thinking-runaway",
        confidence: "decisive",
        attribution: {
          verdict: "model",
          reason: "model:stall-no-progress",
          cause: "stall-no-progress/thinking-runaway",
        },
      });

      const attrJson = await captured(() => attributeCommand(runawayPath, { json: true }));
      expect(JSON.parse(attrJson)).toMatchObject({
        runId: "RUNAWAY1",
        verdict: "model",
        reason: "model:stall-no-progress",
        cause: "stall-no-progress/thinking-runaway",
      });
    } finally {
      rmSync(runawayDir, { recursive: true, force: true });
    }
  });
});
