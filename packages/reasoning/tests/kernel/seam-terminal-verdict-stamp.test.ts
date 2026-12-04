/**
 * seam-terminal-verdict-stamp — zero tokens.
 *
 * The kernel's terminal verdict carries its worst severity on the
 * VerifierVerdictEmitted event (event and per check), and is stamped on the run
 * result (`extensions.kernelVerdict`, with the sha256 of the verified output) so
 * the runtime boundary can reuse it. Nothing here gates: a warn-only failure
 * stays accepted (softFail).
 */
import { describe, it, expect } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import type { AgentEvent } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { runKernel } from "../../src/kernel/loop/runner.js";
import { transitionState, type ThoughtKernel } from "../../src/kernel/state/kernel-state.js";
import type { Verifier, VerificationResult } from "../../src/kernel/capabilities/verify/verifier.js";
import { kernelVerdictOf } from "../../src/kernel/capabilities/verify/terminal-verdict-stamp.js";
import { kernelTerminalMetadata } from "../../src/strategies/substrate/strategy-run.js";

type VerdictEvent = Extract<AgentEvent, { _tag: "VerifierVerdictEmitted" }>;

const OUTPUT = "The report lists 12 commits, all verified.";

const doneKernel: ThoughtKernel = (state) =>
  Effect.succeed(transitionState(state, { status: "done", output: OUTPUT, iteration: state.iteration + 1 }));

/** Warn-only failure: `verified: false`, softFail, no reject. */
const warnOnlyVerifier: Verifier = {
  verify(): VerificationResult {
    return {
      verified: false,
      softFail: true,
      severity: "warn",
      action: "final-answer",
      summary: "final-answer: advisory at evidence-grounded",
      checks: [
        { name: "action-success", passed: true, severity: "pass" },
        { name: "evidence-grounded", passed: false, severity: "warn", reason: "unverified figure: 12" },
      ],
    };
  },
};

const run = (verifier: Verifier) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const events: VerdictEvent[] = [];
      const bus = yield* EventBus;
      yield* bus.on("VerifierVerdictEmitted", (e) => Effect.sync(() => void events.push(e)));
      const state = yield* runKernel(
        doneKernel,
        { task: "Summarize the commits", verifier },
        { maxIterations: 5, strategy: "react", kernelType: "test" },
      );
      return { state, events };
    }).pipe(Effect.provide(Layer.merge(TestLLMServiceLayer(), EventBusLive))),
  );

describe("terminal verdict severity + stamp", () => {
  it("a warn-only failure emits severity warn on the event and on the failed check", async () => {
    const { events } = await run(warnOnlyVerifier);
    const terminal = events.filter((e) => e.terminal).at(-1);
    expect(terminal?.verified).toBe(false);
    expect(terminal?.severity).toBe("warn");
    expect(terminal?.checks.find((c) => c.name === "evidence-grounded")?.severity).toBe("warn");
    expect(terminal?.checks.find((c) => c.name === "action-success")?.severity).toBe("pass");
  });

  it("stamps the emitted terminal verdict with the sha256 of the verified output; no gating change", async () => {
    const { state, events } = await run(warnOnlyVerifier);
    expect(state.status).toBe("done"); // warn stays warn: still delivered
    const terminal = events.filter((e) => e.terminal).at(-1)!;
    const stamp = state.meta.deliverableDecision?.kernelVerdict;
    expect(stamp?.verified).toBe(terminal.verified);
    expect(stamp?.severity).toBe(terminal.severity);
    expect(stamp?.summary).toBe(terminal.summary);
    expect(stamp?.checks).toEqual(terminal.checks);
    expect(stamp?.outputHash).toBe(createHash("sha256").update(OUTPUT, "utf8").digest("hex"));
  });

  it("relays through kernelTerminalMetadata; kernelVerdictOf reads it, undefined when absent", async () => {
    const { state } = await run(warnOnlyVerifier);
    const meta = kernelTerminalMetadata(state, []);
    const stamp = kernelVerdictOf({ metadata: { extensions: meta.extensions } });
    expect(stamp).toEqual(state.meta.deliverableDecision?.kernelVerdict);
    expect(stamp?.severity).toBe("warn");
    expect(kernelVerdictOf({})).toBeUndefined();
    expect(kernelVerdictOf({ metadata: {} })).toBeUndefined();
    expect(kernelVerdictOf({ metadata: { extensions: { kernelVerdict: { verified: "yes" } } } })).toBeUndefined();
  });
});
