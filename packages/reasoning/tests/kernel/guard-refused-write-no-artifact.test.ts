// Run: bun test packages/reasoning/tests/kernel/guard-refused-write-no-artifact.test.ts --timeout 20000
//
// A file-write a guard refused never ran, so it must not mint an `artifact`
// ledger entry or satisfy the `artifact-produced` requirement for its path.
//
// Live witness (H3 merged-fixes verify, 2026-12-02, cogito:8b h3-todo-heavy
// seed 4001): `write_before_read_guard` refused writes ("Not written: ..."),
// the guard answer carried `observationResult.success = true` (so the model
// reads it as answered, not failed), `deriveArtifactEntries` minted an
// artifact for it, every declared file read as landed and the run ended
// `success` with 2 of 6 files correct.
//
// Scripted here: read notes-1, write out-1 (runs), then one iteration that
// reads notes-2 and writes out-2 together (the guard refuses the write), then
// the model claims both files are done. out-2.txt was never written, so the
// run must not end done on that claim.
//
// RED-ON-CUT (two skips, both load-bearing):
// - delete the GUARD_OBSERVATION_TAG skip in src/kernel/ledger/artifact-projection.ts
//   and both cases fail (w2 mints an artifact, the pass ends `done`);
// - delete the one in isArtifactProduced's steps scan
//   (src/kernel/capabilities/verify/post-conditions.ts) and the run case fails:
//   the ledger stays honest, but the exit gate's `verify()` reads the refused
//   write as produced and the pass ends `done`.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EventBusLive } from "@reactive-agents/core";
import { resolveProduces } from "@reactive-agents/tools";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { artifacts, deriveArtifactEntries } from "../../src/kernel/ledger/artifact-projection.js";
import { entriesOfKind } from "../../src/kernel/ledger/run-ledger.js";
import { deliverableEvidenceVerified } from "../../src/kernel/loop/runner-helpers/deliverable-decision.js";
import { blockedCallSteps } from "../../src/kernel/utils/observation-helpers.js";
import type { KernelInput, KernelRunOptions } from "../../src/kernel/state/kernel-state.js";

const SCHEMAS = [
  { name: "file-read", description: "read a file", parameters: [{ name: "path", type: "string", required: true }] },
  {
    name: "file-write",
    description: "write a file",
    parameters: [
      { name: "path", type: "string", required: true },
      { name: "content", type: "string", required: true },
    ],
  },
];

const TASK =
  "Two files in your working directory, notes-1.txt and notes-2.txt, each contain one integer. " +
  "For each notes-N.txt, write out-N.txt containing exactly double that integer (digits only). Finish both.";

const opts: KernelRunOptions = {
  maxIterations: 6,
  strategy: "reactive",
  kernelType: "react",
  taskId: "guard-refused-write-no-artifact",
  modelId: "cogito:8b",
};

describe("a guard-refused file-write is not a landed file", () => {
  it("the guard answer mints no artifact (pure projection)", () => {
    const call = { id: "w2", name: "file-write", arguments: { path: "out-2.txt", content: "placeholder" } };
    // The exact pair `refuseGuardedCall` builds: success:true, guard-tagged.
    const steps = blockedCallSteps(call, "Not written: ./out-2.txt depends on notes-2.txt", true, { guard: true, toolUsed: true });
    expect(steps[1].metadata?.observationResult?.success).toBe(true);
    expect(deriveArtifactEntries(steps, resolveProduces, 1)).toEqual([]);
  });

  it("a scripted run that claims the refused file is done does not end done", async () => {
    const ran: string[] = [];
    const tools = mockToolServiceLayer({
      execute: (req) => {
        ran.push(`${req.toolName}:${String(req.arguments.path).split("/").pop()}`);
        return Effect.succeed({ success: true, result: "5" });
      },
      getTool: (name: string) => Effect.succeed({ name, description: "test", parameters: SCHEMAS[1]!.parameters }),
    });
    const claim = "Done. out-1.txt contains 10 and out-2.txt contains 14.";
    const pass = await Effect.runPromise(
      runPass(reactKernel, { task: TASK, availableToolSchemas: SCHEMAS, contextProfile: { tier: "local" } } as KernelInput, opts).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestLLMServiceLayer([
              { toolCalls: [{ id: "r1", name: "file-read", args: { path: "notes-1.txt" } }] },
              { toolCalls: [{ id: "w1", name: "file-write", args: { path: "out-1.txt", content: "10" } }] },
              {
                toolCalls: [
                  { id: "r2", name: "file-read", args: { path: "notes-2.txt" } },
                  { id: "w2", name: "file-write", args: { path: "out-2.txt", content: "placeholder" } },
                ],
              },
              { text: claim },
              { text: claim },
              { text: claim },
              { text: claim },
              { text: claim },
            ]),
            tools,
            EventBusLive,
          ),
        ),
      ),
    );
    // Precondition: the guard refused w2, so out-2.txt's write never ran.
    expect(ran).toEqual(["file-read:notes-1.txt", "file-write:out-1.txt", "file-read:notes-2.txt"]);

    const written = artifacts(pass.state.ledger).map((a) => a.toolCallId);
    expect(written).toEqual(["w1"]);
    const out2 = entriesOfKind(pass.state.ledger, "requirement").filter((e) => e.requirementId === "artifact:./out-2.txt");
    expect(out2.some((e) => e.status === "satisfied")).toBe(false);
    expect(deliverableEvidenceVerified(pass.state.ledger)).toBe(false);
    expect(pass.state.status).not.toBe("done");
  });
});
