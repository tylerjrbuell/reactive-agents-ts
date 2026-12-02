// Run: bun test packages/reasoning/src/kernel/loop/finished-artifacts-terminal.integration.test.ts --timeout 20000
//
// Finished artifact work is never reported as a failure because of the TEXT
// around it (H3 v0.20 HEAD, 2026-12-02, `harness:false-veto`, cogito:8b
// h3-todo-heavy: all six out-N.txt files correct, grader passed, run failed):
//
//   - run 01M8TN0BDKMVEKYX248QACGZTV: the model spent every iteration writing
//     and the loop exited on the iteration cap. The exit gate found nothing
//     outstanding and kept the cap outcome untouched (status "thinking"), so the
//     terminal decision read `failed` and the pass shipped a stale preamble
//     written before any work as its answer.
//   - run 01M8TS27HEM5Q0A6B8EWJP6R7E: an early stop near the cap; the post-loop
//     output fallback picked that same stale preamble ("Would you like me to
//     proceed with reading the first file?") and the terminal verify gate failed
//     the run on `output-not-continuation-intent`.
//
// The rule (deliverable-decision.ts `artifactAnswer`): once every declared
// artifact verifiably landed, the artifacts are the answer. The cap ends the
// run on them (exit-gate.ts `proposeCapExit`), and a failed answer-shape check
// swaps the text for the tool's own write confirmations, re-verified
// (runner-terminal-verify-gate.ts). Missing artifacts still never pass.
//
// RED-ON-CUT (shown during the mission 2026-12-02, then restored):
//   - drop the `artifactAnswer` branch in `proposeCapExit`: (cap) goes red
//     (status partial, the preamble ships, the terminal decision reads failed);
//   - drop the answer-shape branch in runner-terminal-verify-gate.ts: (shape)
//     goes red (status failed on output-not-continuation-intent).

import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { reactKernel } from "./react-kernel.js";
import { runPass } from "./run-pass.js";
import { mockToolServiceLayer } from "../../testing/tool-service-mock.js";
import type { KernelInput } from "../state/kernel-state.js";
import { resolveCompletionStatus } from "../state/completion-status.js";

const FILE_WRITE_SCHEMA = {
  name: "file-write",
  description: "write content to a file",
  parameters: [
    { name: "path", type: "string", required: true },
    { name: "content", type: "string", required: true },
  ],
};

const TASK =
  "Six files in your working directory, notes-1.txt through notes-6.txt, each contain one integer. " +
  "For each notes-N.txt, write out-N.txt containing exactly double that integer (digits only). Finish all six.";

const PREAMBLE =
  "I'll help you process the six files. Here's the plan: read each notes file, double its integer, and write the result to the matching out file. " +
  "Would you like me to proceed with reading the first file?";

const writes = (ns: readonly number[]): TestTurn => ({
  toolCalls: ns.map((n) => ({ name: "file-write", args: { path: `./out-${n}.txt`, content: String(n * 2) } })),
});

/** file-write confirms the way the built-in does; every other call fails. */
const toolLayer = mockToolServiceLayer({
  execute: (req) => {
    // The kernel sends `arguments` (tool-execution.ts); the mock type names it `args`.
    const sent = (req as { readonly arguments?: { readonly path?: string } }).arguments;
    const path = sent?.path ?? "";
    return Effect.succeed({ success: true, result: `✓ Written to ${path}` });
  },
  getTool: (name) => Effect.succeed({ name, description: "test", parameters: FILE_WRITE_SCHEMA.parameters }),
});

const run = (scenario: TestTurn[], maxIterations: number) =>
  Effect.runPromise(
    runPass(reactKernel, { task: TASK, availableToolSchemas: [FILE_WRITE_SCHEMA] } satisfies KernelInput, {
      maxIterations,
      strategy: "reactive",
      kernelType: "react",
      taskId: "finished-artifacts-terminal",
    }).pipe(Effect.provide(Layer.merge(TestLLMServiceLayer(scenario), toolLayer))),
  );

describe("finished artifact work ends as success, whatever the text around it", () => {
  it("(cap) every file written by the iteration cap after a stale preamble → completed on the work, preamble never ships", async () => {
    const pass = await run([{ text: PREAMBLE }, writes([1, 2, 3]), writes([4, 5, 6])], 3);
    expect(pass.state.status).toBe("done");
    expect(resolveCompletionStatus(pass.state)).toBe("completed");
    expect(pass.state.meta.terminalDecision?.finalStatus).toBe("completed");
    expect(pass.state.meta.deliverableDecision?.accepted).toBe(true);
    expect(pass.output ?? "").not.toContain("Would you like me");
    // The tool's own confirmations, one per file, are the answer.
    for (const n of [1, 2, 3, 4, 5, 6]) expect(pass.output ?? "").toContain(`out-${n}.txt`);
  });

  it("(shape) every file written, then a reply that only asks to continue → completed on the work, not failed", async () => {
    const pass = await run(
      [writes([1, 2, 3]), writes([4, 5, 6]), { text: "Would you like me to proceed with reading the first file?" }],
      8,
    );
    expect(pass.state.status).toBe("done");
    expect(resolveCompletionStatus(pass.state)).toBe("completed");
    expect(pass.state.meta.deliverableDecision?.accepted).toBe(true);
    expect(pass.state.meta.deliverableDecision?.rejected.map((r) => r.reason).join(" ")).toContain("output-not-continuation-intent");
    expect(pass.output ?? "").not.toContain("Would you like me");
    expect(pass.output ?? "").toContain("out-6.txt");
  });
});

describe("missing artifacts still never pass", () => {
  it("(cap-control) three of six files written by the cap → not completed", async () => {
    const pass = await run([{ text: PREAMBLE }, writes([1, 2]), writes([3])], 3);
    expect(resolveCompletionStatus(pass.state)).not.toBe("completed");
    expect(pass.state.meta.terminalDecision?.finalStatus).not.toBe("completed");
  });

  it("(shape-control) three of six files, then a reply that only asks to continue → not completed", async () => {
    const pass = await run([writes([1, 2, 3]), { text: "Would you like me to proceed with the remaining files?" }], 3);
    expect(resolveCompletionStatus(pass.state)).not.toBe("completed");
    expect(pass.output ?? "").not.toContain("✓ Written to");
  });
});
