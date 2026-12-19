import { describe, expect, test } from "bun:test";
import {
  isDiagnosableRun,
  isSoftFailRun,
  summarizeDiagnoseHint,
  type DiagnosableRunInput,
} from "./run-diagnose-hint.js";

function makeRun(overrides: Partial<DiagnosableRunInput> = {}): DiagnosableRunInput {
  return {
    runId: "run-1",
    agentId: "agent-1",
    status: "completed",
    startedAt: 1_000,
    ...overrides,
  };
}

describe("run-diagnose-hint", () => {
  test("returns null when only completed/live/stopped runs exist", () => {
    expect(
      summarizeDiagnoseHint([
        makeRun({ runId: "r1", status: "completed" }),
        makeRun({ runId: "r2", status: "live" }),
        makeRun({ runId: "r3", status: "stopped" }),
      ]),
    ).toBeNull();
  });

  test("identifies hard failures and soft-fail endings accurately", () => {
    expect(isSoftFailRun({ ending: "abstained" })).toBe(true);
    expect(isSoftFailRun({ ending: "partial" })).toBe(true);
    expect(isSoftFailRun({ ending: undefined })).toBe(false);

    expect(isDiagnosableRun({ status: "completed" })).toBe(false);
    expect(isDiagnosableRun({ status: "failed" })).toBe(true);
    expect(isDiagnosableRun({ status: "failed", ending: "abstained" })).toBe(true);
    expect(isDiagnosableRun({ status: "failed", ending: "partial" })).toBe(true);
  });

  test("summarizes mixed failed and soft-fail runs picking the newest", () => {
    const hint = summarizeDiagnoseHint([
      makeRun({ runId: "run-old-fail", status: "failed", startedAt: 1_000 }),
      makeRun({ runId: "run-ok", status: "completed", startedAt: 5_000 }),
      makeRun({
        runId: "run-new-partial",
        status: "failed",
        ending: "partial",
        displayName: "Deploy checker",
        startedAt: 4_000,
      }),
    ]);

    expect(hint).not.toBeNull();
    expect(hint?.totalCount).toBe(2);
    expect(hint?.failedCount).toBe(1);
    expect(hint?.softFailCount).toBe(1);
    expect(hint?.latestRunId).toBe("run-new-partial");
    expect(hint?.latestLabel).toBe("Deploy checker");
    expect(hint?.latestIsSoftFail).toBe(true);
    expect(hint?.headline).toBe("1 failed, 1 soft-fail runs available to diagnose");
    expect(hint?.command).toBe("rax-diagnose cause run-new-partial");
    expect(hint?.runHref).toBe("/run/run-new-partial");
  });

  test("uses singular 'run' for a single failed run", () => {
    const hint = summarizeDiagnoseHint([
      makeRun({ runId: "run-solo", status: "failed", startedAt: 2_000 }),
    ]);
    expect(hint?.headline).toBe("1 failed run available to diagnose");
    expect(hint?.command).toBe("rax-diagnose cause run-solo");
  });
});
