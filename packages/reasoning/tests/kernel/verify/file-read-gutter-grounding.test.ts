// Run: bun run repo test packages/reasoning/tests/kernel/verify/file-read-gutter-grounding.test.ts
//
// GH #641: detectFabricatedMeasurement must NOT ground an invented duration
// against line numbers in the `file-read` cat -n gutter ("     1\t...", "     5\t...")
// or range-read JSON metadata (startLine/endLine/totalLines).
// GH #656: resolveFabricationGuardMode accepts an injectable env object so
// run-started config and in-loop checks share one canonical resolver.
import { describe, expect, it } from "bun:test";
import {
  buildEvidenceCorpusFromSteps,
  classifyMeasurementClaims,
  detectFabricatedMeasurement,
  resolveFabricationGuardMode,
} from "../../../src/kernel/capabilities/verify/evidence-grounding.js";
import type { ReasoningStep } from "../../../src/types/index.js";

const NUMBERED_DEPLOY_LOG = [
  "     1\tdeploy started at 2026-12-25T10:00:00Z",
  "     2\tbuilding container image",
  "     3\tpushing image to registry",
  "     4\tupdating service task definition",
  "     5\tdeploy finished",
].join("\n");

function fileReadStep(content: string): ReasoningStep {
  return {
    id: "step-1" as ReasoningStep["id"],
    type: "observation",
    content,
    timestamp: new Date(),
    metadata: {
      observationResult: { toolName: "file-read", success: true },
    },
  };
}

describe("GH #641: measurement guard excludes file-read line-number gutter", () => {
  it("flags an invented duration matching only a cat -n line number in direct evidence", () => {
    const res = detectFabricatedMeasurement(
      "The deploy took 4 seconds and finished in 5 ms.",
      NUMBERED_DEPLOY_LOG,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.hard).toBe(true);
      expect(res.violations.length).toBe(2);
    }
  });

  it("buildEvidenceCorpusFromSteps strips cat -n gutter from plain file-read observations", () => {
    const corpus = buildEvidenceCorpusFromSteps([fileReadStep(NUMBERED_DEPLOY_LOG)]);
    expect(corpus).toContain("deploy started");
    expect(corpus).not.toMatch(/^\s*1\t/m);
    const res = detectFabricatedMeasurement("The deploy took 5 seconds.", corpus);
    expect(res.ok).toBe(false);
  });

  it("buildEvidenceCorpusFromSteps strips gutter and line metadata from JSON range file-read observations", () => {
    const rangePayload = JSON.stringify({
      content: NUMBERED_DEPLOY_LOG,
      startLine: 1,
      endLine: 5,
      totalLines: 40,
      continues: true,
      nextOffset: 6,
      path: "/app/deploy.log",
    });
    const corpus = buildEvidenceCorpusFromSteps([fileReadStep(rangePayload)]);
    expect(corpus).toContain("deploy finished");
    // Neither line number 5 nor totalLines 40 may ground a fabricated duration.
    const res = detectFabricatedMeasurement(
      "The deploy took 5 seconds (previously 40 seconds).",
      corpus,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.violations.length).toBe(2);
    }
  });

  it("still grounds genuine measurements present in the file body after stripping the gutter", () => {
    const logWithRealDuration = [
      "     1\tdeploy started",
      "     2\tbuild latency: 142 ms",
      "     3\tdeploy finished",
    ].join("\n");
    const corpus = buildEvidenceCorpusFromSteps([fileReadStep(logWithRealDuration)]);
    expect(detectFabricatedMeasurement("Build latency was 142 ms.", corpus)).toEqual({ ok: true });
    // Line 3 must NOT ground "3 ms"
    expect(detectFabricatedMeasurement("Build latency was 3 ms.", corpus).ok).toBe(false);
  });

  it("classifyMeasurementClaims also excludes line-number gutter digits", () => {
    const claims = classifyMeasurementClaims("The deploy took 4 seconds.", NUMBERED_DEPLOY_LOG);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.grounded).toBe(false);
  });
});

describe("GH #656: resolveFabricationGuardMode injectable env", () => {
  it("resolves explicit > injected env > default block without mutating process.env", () => {
    expect(resolveFabricationGuardMode(undefined, {})).toBe("block");
    expect(resolveFabricationGuardMode(undefined, { RA_FABRICATION_GUARD: "off" })).toBe("off");
    expect(resolveFabricationGuardMode(undefined, { RA_FABRICATION_GUARD: "warn" })).toBe("warn");
    expect(resolveFabricationGuardMode("warn", { RA_FABRICATION_GUARD: "off" })).toBe("warn");
    expect(resolveFabricationGuardMode("off", { RA_FABRICATION_GUARD: "block" })).toBe("off");
  });
});
