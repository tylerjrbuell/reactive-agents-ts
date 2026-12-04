import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "../src/index.js";

type VerdictEvent = Extract<AgentEvent, { readonly _tag: "VerifierVerdictEmitted" }>;

describe("VerifierVerdictEmitted severity fields", () => {
  it("compiles without severity (additive)", () => {
    const e: VerdictEvent = {
      _tag: "VerifierVerdictEmitted",
      taskId: "t1",
      iteration: 1,
      action: "final-answer",
      terminal: true,
      verified: true,
      summary: "ok",
      checks: [{ name: "c", passed: true }],
      timestamp: 1,
    };
    expect(e.severity).toBeUndefined();
    expect(e.checks[0]?.severity).toBeUndefined();
  });

  it("severity survives a JSON round trip", () => {
    const e: VerdictEvent = {
      _tag: "VerifierVerdictEmitted",
      taskId: "t1",
      iteration: 1,
      action: "final-answer",
      terminal: true,
      verified: false,
      summary: "failed at output-not-fabricated-listed-entities",
      severity: "warn",
      checks: [{ name: "output-not-fabricated-listed-entities", passed: false, severity: "warn" }],
      timestamp: 1,
    };
    const back = JSON.parse(JSON.stringify(e)) as VerdictEvent;
    expect(back.severity).toBe("warn");
    expect(back.checks[0]?.severity).toBe("warn");
  });
});
