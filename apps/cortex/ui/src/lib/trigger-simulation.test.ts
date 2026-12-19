import { describe, expect, test } from "bun:test";
import {
  formatSimulationSummary,
  formatTriggerCountsPill,
  simulateTriggers,
  stimulusRuleIds,
  suppressedCountOf,
  type SimulateTriggerResponse,
} from "./trigger-simulation.js";

function makeResponse(overrides?: Partial<SimulateTriggerResponse>): SimulateTriggerResponse {
  return {
    eventCount: 0,
    ledgerCount: 1,
    warnings: [],
    readOnly: true,
    simulation: {
      totalEvaluated: 0,
      wouldFire: 0,
      deduped: 0,
      debounced: 0,
      edgeSuppressed: 0,
      precheckSkipped: 0,
      quietHoursDeferred: 0,
      cancelled: 0,
      byRule: [],
      byEntity: [],
      samples: { fired: [], suppressed: [] },
    },
    ...overrides,
  };
}

describe("trigger-simulation helpers", () => {
  test("extracts sorted distinct rule IDs", () => {
    expect(
      stimulusRuleIds([
        { ruleId: "rule-b" },
        { ruleId: "rule-a" },
        { ruleId: "rule-b" },
        { ruleId: "  " },
      ]),
    ).toEqual(["rule-a", "rule-b"]);
  });

  test("formats pill label in plain sentence case", () => {
    expect(formatTriggerCountsPill(3, 5)).toBe("3 fired, 5 suppressed");
  });

  test("formats empty simulation result cleanly", () => {
    const view = formatSimulationSummary(makeResponse({ ruleId: "rule-x" }));
    expect(view.empty).toBe(true);
    expect(view.wouldFire).toBe(0);
    expect(view.suppressed).toBe(0);
    expect(view.headline).toBe("No recorded evaluations for rule-x.");
  });

  test("computes suppressed count and breakdown text", () => {
    const res = makeResponse({
      ruleId: "rule-pr",
      eventCount: 6,
      simulation: {
        totalEvaluated: 6,
        wouldFire: 2,
        deduped: 1,
        debounced: 1,
        edgeSuppressed: 2,
        precheckSkipped: 0,
        quietHoursDeferred: 0,
        cancelled: 0,
        byRule: [],
        byEntity: [],
        samples: { fired: [], suppressed: [] },
      },
    });
    expect(suppressedCountOf(res.simulation)).toBe(4);
    const view = formatSimulationSummary(res);
    expect(view.empty).toBe(false);
    expect(view.wouldFire).toBe(2);
    expect(view.suppressed).toBe(4);
    expect(view.headline).toBe("2 would fire, 4 suppressed (6 evaluated for rule-pr)");
    expect(view.breakdownText).toBe("1 deduped, 1 debounced, 2 edge suppressed");
  });

  test("simulateTriggers posts JSON and handles errors", async () => {
    let seenUrl = "";
    let seenBody = "";
    const ok = await simulateTriggers(
      { ruleId: "rule-a", maxSamples: 3 },
      "http://localhost:4321",
      async (url, init) => {
        seenUrl = url;
        seenBody = String(init?.body ?? "");
        return new Response(JSON.stringify(makeResponse({ ruleId: "rule-a" })), { status: 200 });
      },
    );
    expect(seenUrl).toBe("http://localhost:4321/api/bot-inbox/triggers/simulate");
    expect(JSON.parse(seenBody)).toEqual({ ruleId: "rule-a", maxSamples: 3 });
    expect(ok.ok).toBe(true);

    const err = await simulateTriggers({}, "http://localhost:4321", async () => {
      return new Response(JSON.stringify({ error: "bad ruleId" }), { status: 400 });
    });
    expect(err.ok).toBe(false);
    if (!err.ok) expect(err.error).toBe("bad ruleId");
  });
});
