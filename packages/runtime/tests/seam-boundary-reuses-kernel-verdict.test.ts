// Run: bun test packages/runtime/tests/seam-boundary-reuses-kernel-verdict.test.ts --timeout 20000
//
// The result boundary reuses the kernel's stamped terminal verdict instead of
// recomputing it with a lossy evidence corpus.
//
// Defect (live Cortex chat run): the kernel verified an answer (verified:true,
// 12 checks) with its scratchpad in hand. The runtime boundary re-verified the
// same answer from the step ledger, where stored tool results are only
// compressed previews, got verified:false on the advisory
// `output-not-fabricated-listed-entities` warn and published it, while the run
// was success:true.
//
// Contract read: `metadata.extensions.kernelVerdict`
//   { verified, severity, summary, checks[{name,passed,severity?,reason?}], outputHash }
// where outputHash = lowercase hex sha256 of the exact verified output.
//
// Pins:
//   R1 matching hash -> defaultVerifier.verify NOT called; event == stamped verdict.
//   R2 hash mismatch -> recompute (verify called; warn flagged).
//   R3 absent verdict -> recompute; the event carries severity "warn".
//   R4 a stamped reject is not reused (recompute); R6 a failed run is recomputed.
//   R5 boundaryRunArgs reads extensions.kernelVerdict; malformed shape ignored.
//
// Red-on-cut: drop the `reuse` branch in engine/finalize/result-verification.ts
// -> R1 red; drop the hash compare -> R2 red; drop `kernelVerdictArg` from
// boundaryRunArgs -> R5 red.
import { describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { defaultVerifier, StepId, type ReasoningStep } from "@reactive-agents/reasoning";
import { EventBus, type AgentEvent } from "@reactive-agents/core";
import { verifyResultBoundary } from "../src/engine/finalize/result-verification.js";
import { boundaryRunArgs } from "../src/engine/finalize/run-finalize.js";

const OUTPUT = `| Episode | Description |
|---|---|
| Mike and the Forgotten Path | A hiker survives a fall in the Rockies. |
| The River's Embrace | A rafting trip goes wrong on a remote river. |
| Silent Ridge | A climber is stranded overnight in a storm. |`;

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

const stamped = (outputHash: string, severity: "pass" | "reject" = "pass") => ({
  verified: severity === "pass",
  severity,
  summary: severity === "pass" ? "12/12 checks passed" : "1 check failed",
  checks:
    severity === "pass"
      ? [{ name: "output-not-fabricated-listed-entities", passed: true, severity: "pass" as const }]
      : [{ name: "scaffold-leak", passed: false, severity: "reject" as const, reason: "leak" }],
  outputHash,
});

// Compressed preview in the step ledger — the full search result (with episode
// titles) lived in the kernel's scratchpad, which the runtime boundary lacks.
const LOSSY_STEPS: readonly ReasoningStep[] = [
  {
    id: StepId.make("obs-1"),
    type: "observation",
    content: "web-search preview: podcast episode guide (3 entries, truncated)",
    timestamp: new Date(0),
    metadata: { toolUsed: "web-search" },
  },
];

const run = async (extra: Record<string, unknown>) => {
  const published: AgentEvent[] = [];
  const outcome = await Effect.runPromise(
    verifyResultBoundary({
      config: {} as never,
      taskId: "t-reuse",
      task: "List the episodes",
      output: OUTPUT,
      success: true,
      steps: LOSSY_STEPS,
      toolsUsed: new Set(["web-search"]),
      iteration: 3,
      ...extra,
    }).pipe(
      Effect.provideService(EventBus, {
        publish: (e: AgentEvent) => Effect.sync(() => void published.push(e)),
      } as never),
    ),
  );
  const event = published.find((e) => e._tag === "VerifierVerdictEmitted");
  return { outcome, event };
};

describe("result boundary reuses the kernel's stamped verdict", () => {
  it("R1: matching hash -> verify not called, event equals the stamped verdict", async () => {
    const spy = spyOn(defaultVerifier, "verify");
    try {
      const kv = stamped(sha(OUTPUT));
      const { outcome, event } = await run({ kernelVerdict: kv });
      expect(spy).not.toHaveBeenCalled();
      expect(outcome?.verdict).toBe("pass");
      expect(event).toBeDefined();
      if (event?._tag === "VerifierVerdictEmitted") {
        expect(event.verified).toBe(true);
        expect(event.severity).toBe("pass");
        expect(event.summary).toBe(kv.summary);
        expect(event.checks.slice(0, kv.checks.length)).toEqual(kv.checks);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("R2: hash mismatch -> recompute (the lossy ledger flags the listed-entities warn)", async () => {
    const spy = spyOn(defaultVerifier, "verify");
    try {
      const { event } = await run({ kernelVerdict: stamped(sha("a different, sanitized answer")) });
      expect(spy).toHaveBeenCalledTimes(1);
      if (event?._tag === "VerifierVerdictEmitted") {
        expect(event.verified).toBe(false);
        expect(event.severity).toBe("warn");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("R3: no stamped verdict -> recompute; event carries severity warn", async () => {
    const spy = spyOn(defaultVerifier, "verify");
    try {
      const { outcome, event } = await run({});
      expect(spy).toHaveBeenCalledTimes(1);
      expect(outcome?.verdict).toBe("warn");
      expect(outcome?.warning).toBeUndefined();
      expect(event?._tag === "VerifierVerdictEmitted" && event.severity).toBe("warn");
      if (event?._tag === "VerifierVerdictEmitted") {
        const listed = event.checks.find((c) => c.name === "output-not-fabricated-listed-entities");
        expect(listed?.passed).toBe(false);
        expect(listed?.severity).toBe("warn");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("R4: a stamped reject is NOT reused (the gate may have accepted the output through a disposition the stamp lacks, e.g. a grounding degrade): the boundary recomputes", async () => {
    const spy = spyOn(defaultVerifier, "verify");
    try {
      const { outcome } = await run({ kernelVerdict: stamped(sha(OUTPUT), "reject") });
      expect(spy).toHaveBeenCalledTimes(1);
      // The recompute judged the bytes itself: the stamped scaffold-leak never surfaces.
      expect(outcome?.warning ?? "").not.toContain("scaffold-leak");
    } finally {
      spy.mockRestore();
    }
  });

  it("R6: a failed run is always recomputed even when the stamp matches (the kernel verified with actionSuccess true)", async () => {
    const spy = spyOn(defaultVerifier, "verify");
    try {
      await run({ kernelVerdict: stamped(sha(OUTPUT)), success: false });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("R5: boundaryRunArgs reads extensions.kernelVerdict; a malformed shape is ignored", () => {
    const kv = stamped(sha(OUTPUT));
    expect(boundaryRunArgs({ extensions: { kernelVerdict: kv } }).kernelVerdict).toEqual(kv);
    expect(boundaryRunArgs({ extensions: { kernelVerdict: { verified: "yes" } } }).kernelVerdict).toBeUndefined();
    expect(boundaryRunArgs({ extensions: {} }).kernelVerdict).toBeUndefined();
  });
});
