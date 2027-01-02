// Run: bun test packages/reasoning/src/kernel/loop/terminal-deliverable-boundary.test.ts --timeout 15000
//
// H3 pin — ONE terminal/deliverable boundary. Every terminate()-carried
// deliverable (stall_deliverable, loop_graceful, oracle_forced, harness_*)
// reaches the terminal verify gate, which CONSUMES the verdict: `answer` is
// satisfied only on an accepted deliverable (R14), a rejected one is never
// success, and provenance + rejected candidates ride meta + terminal_decision.
// CUT: removing finalizeDeliverableDecision in runner-terminal-verify-gate.ts
// (or the commitDeliverable provenance stamp) turns these red.

import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { evaluateCheck, modelSynthesisDeliverable, sentinelDeliverable } from "@reactive-agents/core";
import { initialKernelState, type KernelState } from "../state/kernel-state.js";
import { terminate } from "./terminate.js";
import type { TerminateReason } from "./terminate-reason.js";
import { runTerminalVerifierGate } from "./runner-terminal-verify-gate.js";
import { terminalDecisionMetadata } from "./runner-helpers/deliverable.js";
import { recordRequirementsDeclared, recordRequirementTransitions } from "../ledger/emit.js";
import { resolveCompletionStatus } from "../state/completion-status.js";
import { deriveTerminalOutcome } from "../state/terminal-outcome.js";
import { entriesOfKind } from "../ledger/run-ledger.js";
import type { Verifier, VerificationResult } from "../capabilities/verify/verifier.js";
import type { LogEvent } from "@reactive-agents/observability";

const ok: Verifier = {
  verify: (c) => ({ verified: true, checks: [], summary: `${c.action}: all checks passed`, action: c.action, softFail: false }),
};
const reject: Verifier = {
  verify: (c): VerificationResult => ({
    verified: false,
    checks: [{ name: "required-tools-satisfied", passed: false, reason: "tool never called", severity: "reject" }],
    summary: "final-answer: failed at required-tools-satisfied",
    action: c.action,
    softFail: false,
    severity: "reject",
  }),
};

const declaredState = (): KernelState => {
  const base = initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 10 });
  return {
    ...base,
    ledger: recordRequirementsDeclared(undefined, [{ id: "answer", description: "answer", kind: "question-answered" }], 0),
  };
};

const answerStatuses = (s: KernelState) =>
  entriesOfKind(s.ledger, "requirement").filter((e) => e.requirementId === "answer").map((e) => e.status);

const gate = (state: KernelState, verifier: Verifier) =>
  Effect.runPromise(
    runTerminalVerifierGate({
      state,
      verifier,
      effectiveInput: { task: "t" },
      taskIntent: { format: undefined } as never,
      currentOptions: { taskId: "tdb" } as never,
      emitLog: () => Effect.void,
      isAwaitingApproval: false,
      isAwaitingInteraction: false,
      isAbstained: false,
      isBudgetTerminal: false,
      isUserStop: false,
    }).pipe(Effect.provide(TestLLMServiceLayer([]))),
  );

const SITES: TerminateReason[] = ["harness_synthesis", "harness_deliverable", "loop_graceful", "oracle_forced"];

describe("terminal boundary — verdict consumed, answer written (every terminate() site class)", () => {
  for (const reason of SITES) {
    it(`${reason}: accepted verdict satisfies answer + stamps provenance`, async () => {
      const done = terminate(declaredState(), {
        reason,
        deliverable: modelSynthesisDeliverable({ type: "thought", content: "The answer is 42.", iteration: 1 }),
      });
      expect(answerStatuses(done)).toEqual(["declared"]); // terminate() alone leaves it outstanding
      const out = await gate(done, ok);
      expect(out.status).toBe("done");
      expect(answerStatuses(out)).toEqual(["declared", "satisfied"]);
      expect(out.meta.deliverableProvenance).toBe("model-final");
      expect(out.meta.deliverableDecision).toMatchObject({ accepted: true, chosen: "model-final", rejected: [] });
      expect(terminalDecisionMetadata(out)).toMatchObject({ intent: "deliver", chosen: "model-final", alternatives: [] });
    });

    it(`${reason}: rejected verdict is never success; answer stays outstanding; candidate recorded`, async () => {
      const done = terminate(declaredState(), {
        reason,
        deliverable: modelSynthesisDeliverable({ type: "thought", content: "Next I will fetch the data.", iteration: 1 }),
      });
      const out = await gate(done, reject);
      expect(out.status).toBe("failed");
      expect(answerStatuses(out)).toEqual(["declared"]);
      const d = out.meta.deliverableDecision!;
      expect(d.accepted).toBe(false);
      expect(d.chosen).toBe("none");
      expect(d.rejected[0]).toMatchObject({ provenance: "model-final", excerpt: "Next I will fetch the data." });
      expect(d.rejected[0]!.reason).toContain("required-tools-satisfied");
      const md = terminalDecisionMetadata(out);
      expect(md.intent).toBe("fail");
      expect((md.alternatives as unknown[]).length).toBe(1);
      expect(md.verdictSummary).toContain("required-tools-satisfied");
    });
  }

  // v0.25 Cut 2: the soft-fail accept branch is gone. A warn-only verdict is
  // read from `severity` (never `softFail`), accepted at every site, and its
  // failed checks are recorded; it never fails the run and never reads verified.
  it("a warn-only verdict is accepted with its checks recorded, never failed, never verified", async () => {
    const warn: Verifier = {
      verify: (c): VerificationResult => ({
        verified: false,
        checks: [{ name: "output-not-fabricated-measurement", passed: false, reason: "projection", severity: "warn" }],
        summary: "final-answer: failed at output-not-fabricated-measurement (projection)",
        action: c.action,
        softFail: false,
        severity: "warn",
      }),
    };
    for (const reason of SITES) {
      const done = terminate(declaredState(), {
        reason,
        deliverable: modelSynthesisDeliverable({ type: "thought", content: "Latency fell to 90 ms.", iteration: 1 }),
      });
      const out = await gate(done, warn);
      expect(out.status).toBe("done");
      const d = out.meta.deliverableDecision!;
      expect(d.accepted).toBe(true);
      expect(d.why).not.toBe("verified");
      expect(d.why).toContain("output-not-fabricated-measurement");
      expect(d.verifier).toEqual({ verified: false, failedChecks: ["output-not-fabricated-measurement"] });
      expect(d.kernelVerdict?.verified).toBe(false);
      expect(out.meta.verificationWarning).toContain("output-not-fabricated-measurement");
    }
  });

  it("harness-authored-only failure transitions state to failed with verifier error and preserves rejected verdict", async () => {
    const authorship: Verifier = {
      verify: (c) => ({
        verified: false,
        checks: [{ name: "output-is-model-authored", passed: false, reason: "harness", severity: "reject" }],
        summary: "x",
        action: c.action,
        softFail: false,
        severity: "reject",
      }),
    };
    const done = terminate(declaredState(), {
      reason: "harness_deliverable",
      deliverable: modelSynthesisDeliverable({ type: "thought", content: "artifact body", iteration: 1 }),
    });
    const out = await gate(done, authorship);
    expect(out.status).toBe("failed");
    expect(out.error).toContain("x");
    expect(out.meta.harnessAuthoredOutput).toBe(true);
    expect(out.meta.deliverableDecision?.accepted).toBe(false);
    expect(out.meta.deliverableDecision?.verifier).toEqual({ verified: false, failedChecks: ["output-is-model-authored"] });
    expect(answerStatuses(out)).toEqual(["declared"]);
    expect(terminalDecisionMetadata(out).intent).toBe("fail");
  });

  it("harness_deliverable with verified:false fails state even when artifact evidence exists or severity is escalate", async () => {
    const authorshipReject: Verifier = {
      verify: (c) => ({
        verified: false,
        checks: [{ name: "output-is-model-authored", passed: false, reason: "harness", severity: "reject" }],
        summary: "harness-authored",
        action: c.action,
        softFail: false,
        severity: "reject",
      }),
    };
    const authorshipEscalate: Verifier = {
      verify: (c) => ({
        verified: false,
        checks: [{ name: "output-is-model-authored", passed: false, reason: "harness", severity: "escalate" }],
        summary: "harness-authored-escalate",
        action: c.action,
        softFail: false,
        severity: "escalate",
      }),
    };
    const artifactReq = { id: "artifact:./x.txt", description: "produce the file ./x.txt", kind: "artifact-produced" as const };
    const withArtifact = (satisfied: boolean): KernelState => {
      const base = declaredState();
      const declared = recordRequirementsDeclared(base.ledger, [artifactReq], 0);
      return { ...base, ledger: satisfied ? recordRequirementTransitions(declared, [artifactReq.id], [], 1) : declared };
    };
    const ship = (s: KernelState) =>
      terminate(s, {
        reason: "harness_deliverable",
        deliverable: modelSynthesisDeliverable({ type: "thought", content: "Wrote x.txt", iteration: 1 }),
      });

    for (const [candidate, verifier] of [
      [withArtifact(true), authorshipReject] as const,
      [withArtifact(true), authorshipEscalate] as const,
      [withArtifact(false), authorshipReject] as const,
      [declaredState(), authorshipReject] as const,
    ]) {
      const failed = await gate(ship(candidate), verifier);
      expect(failed.status).toBe("failed");
      expect(failed.error).toBeDefined();
      expect(failed.meta.harnessAuthoredOutput).toBe(true);
      expect(failed.meta.deliverableDecision?.accepted).toBe(false);
      expect(failed.meta.deliverableDecision?.verifier?.verified).toBe(false);
      expect(answerStatuses(failed)).toEqual(["declared"]);
      expect(resolveCompletionStatus(failed)).toBe("failed");
      expect(deriveTerminalOutcome({ status: "failed", meta: failed.meta, ledger: failed.ledger }).success).toBe(false);
    }
  });

  it("advisory (warn) verdict logs at debug, never as a warning; a hard reject still warns", async () => {
    const advisory: Verifier = {
      verify: (c) => ({
        verified: false,
        checks: [{ name: "evidence-grounded", passed: false, reason: "figure not in observations", severity: "warn" }],
        summary: "final-answer: advisory at evidence-grounded",
        action: c.action,
        softFail: true,
        severity: "warn",
      }),
    };
    const runWith = async (verifier: Verifier) => {
      const logs: LogEvent[] = [];
      const done = terminate(declaredState(), {
        reason: "harness_synthesis",
        deliverable: modelSynthesisDeliverable({ type: "thought", content: "The answer is 42.", iteration: 1 }),
      });
      const out = await Effect.runPromise(
        runTerminalVerifierGate({
          state: done,
          verifier,
          effectiveInput: { task: "t" },
          taskIntent: { format: undefined } as never,
          currentOptions: { taskId: "tdb" } as never,
          emitLog: (e) => Effect.sync(() => { logs.push(e); }),
          isAwaitingApproval: false,
          isAwaitingInteraction: false,
          isAbstained: false,
          isBudgetTerminal: false,
          isUserStop: false,
        }).pipe(Effect.provide(TestLLMServiceLayer([]))),
      );
      return { out, logs };
    };

    const soft = await runWith(advisory);
    expect(soft.out.status).toBe("done");
    expect(soft.out.meta.verificationWarning).toBe("final-answer: advisory at evidence-grounded");
    expect(soft.logs.some((e) => e._tag === "warning")).toBe(false);
    const line = soft.logs.find((e) => e._tag === "log");
    expect(line).toMatchObject({ _tag: "log", level: "debug" });

    const hard = await runWith(reject);
    expect(hard.logs.some((e) => e._tag === "warning")).toBe(true);
  });

  it("stall_deliverable -> harness_synthesis with zero verified evidence is rejected (status=failed, verified=false, accepted=false)", async () => {
    const { defaultVerifier } = await import("../capabilities/verify/verifier.js");
    const done = terminate(declaredState(), {
      reason: "harness_synthesis",
      deliverable: modelSynthesisDeliverable({
        type: "thought",
        content: "Here is my plan: I will inspect the repository files, check the logs, and verify the configuration before concluding.",
        iteration: 1,
      }),
      extraMeta: { terminalSite: "stall-deliverable" },
    });
    const out = await gate(done, defaultVerifier);
    expect(out.status).toBe("failed");
    expect(out.meta.harnessAuthoredOutput).toBe(true);
    expect(out.meta.deliverableDecision?.accepted).toBe(false);
    expect(out.meta.deliverableDecision?.verifier?.verified).toBe(false);
    expect(out.meta.deliverableDecision?.verifier?.failedChecks).toContain("output-is-model-authored");
    expect(resolveCompletionStatus(out)).toBe("failed");
    expect(deriveTerminalOutcome({ status: "failed", meta: out.meta, ledger: out.ledger }).success).toBe(false);
  });

  it("provenance vocabulary: sentinel deliverable stamps `sentinel`", () => {
    const s = terminate(declaredState(), { reason: "harness_deliverable", deliverable: sentinelDeliverable("no_substantive_output") });
    expect(s.meta.deliverableProvenance).toBe("sentinel");
  });

  it("controller_early_stop:dispatcher_early_stop without grounded evidence does not emit a vacuous verified:true verdict", async () => {
    let verifyCalled = false;
    const spyOk: Verifier = {
      verify: (c) => {
        verifyCalled = true;
        return ok.verify(c);
      },
    };
    const base = terminate(declaredState(), {
      reason: "dispatcher-early-stop",
      deliverable: modelSynthesisDeliverable({ type: "thought", content: "I could not finish the request.", iteration: 2 }),
    });
    const done: KernelState = {
      ...base,
      meta: { ...base.meta, terminatedBy: "controller_early_stop:dispatcher_early_stop" },
    };
    const out = await gate(done, spyOk);
    expect(verifyCalled).toBe(false);
    expect(out.meta.deliverableDecision?.verifier?.verified).not.toBe(true);
    expect(out.meta.deliverableDecision?.kernelVerdict).toBeUndefined();
  });

  it("state.meta.abstention skips terminal verifier even if status is done", async () => {
    let verifyCalled = false;
    const spyOk: Verifier = {
      verify: (c) => {
        verifyCalled = true;
        return ok.verify(c);
      },
    };
    const base = terminate(declaredState(), {
      reason: "dispatcher-early-stop",
      deliverable: modelSynthesisDeliverable({ type: "thought", content: "Cannot complete.", iteration: 2 }),
    });
    const abstainedState: KernelState = {
      ...base,
      meta: { ...base.meta, abstention: { reason: "No tool succeeded", missing: [] } },
    };
    const out = await gate(abstainedState, spyOk);
    expect(verifyCalled).toBe(false);
    expect(out.meta.deliverableDecision?.kernelVerdict).toBeUndefined();
  });

  it("Cut 2: tool-backed success without an explicit Check is accepted but not verified; explicit Check pass => verified; explicit Check fail => failed", async () => {
    const done = terminate(declaredState(), {
      reason: "final_answer",
      deliverable: modelSynthesisDeliverable({ type: "thought", content: "Config host is db.local.", iteration: 2 }),
    });
    const out = await gate(done, ok);
    expect(out.status).toBe("done");
    expect(out.meta.deliverableDecision?.accepted).toBe(true);

    // No explicit Check => unverified (acceptance by the deterministic gate alone never proves verification).
    expect(evaluateCheck({ checks: [] }).verdict).toBe("unverified");

    // Explicit strong Check passing => verified.
    expect(
      evaluateCheck({
        checks: [
          {
            id: "config-host",
            strength: "strong",
            claimsCovered: ["host-read"],
            assertions: [{ name: "file-read-ok", passed: true }],
          },
        ],
        contractClaims: ["host-read"],
      }).verdict,
    ).toBe("verified");

    // Explicit strong Check failing => failed.
    expect(
      evaluateCheck({
        checks: [
          {
            id: "config-host",
            strength: "strong",
            claimsCovered: ["host-read"],
            assertions: [{ name: "file-read-ok", passed: false, detail: "mismatch" }],
          },
        ],
        contractClaims: ["host-read"],
      }).verdict,
    ).toBe("failed");
  });
});
