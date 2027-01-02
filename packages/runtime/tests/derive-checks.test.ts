// Run: bun run repo test packages/runtime/tests/derive-checks.test.ts
//
// Deterministic Check producer (packages/runtime/src/engine/finalize/derive-checks.ts)
// wired into deriveTaskOutcome -> computeTrustReceipt.
//
// Pins both halves of the contract:
//   (a) Genuinely verified tool-using runs (disk-verified file-write, verifyCommand
//       exit 0, explicit caller-declared required tools with non-empty ok results,
//       non-refused verification shell-execute exit 0) produce checkVerdict === "verified"
//       and receipt.verdict === "tool-grounded".
//   (b) Hard Rule 5 honesty invariant: fabrications, missing/stale/empty/wrong-content
//       files, failed or policy-refused calls, empty tool results, and 0-tool claims
//       NEVER receive a passing strong check or "tool-grounded" verdict.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { InterventionReceipt, TaskContract, ToolCallFailureKind } from "@reactive-agents/core";
import { ReactiveAgentBuilder } from "../src/builder.js";
import { deriveTaskOutcome } from "../src/engine/finalize/derive-outcome.js";
import type { AgentStreamEvent } from "../src/stream-types.js";
import { makeTaskResult } from "../src/testing/index.js";

const dir = mkdtempSync(join(tmpdir(), "ra-derive-checks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NOW = 1_700_000_000_000;

function makeCompletedResult(opts: {
  readonly output?: string;
  readonly toolCalls?: ReadonlyArray<{
    readonly name: string;
    readonly ok: boolean;
    readonly target?: string;
    readonly empty?: true;
    readonly failureKind?: ToolCallFailureKind;
  }>;
  readonly deliverables?: ReadonlyArray<{ readonly spec: string; readonly produced: boolean }> | null;
  readonly interventions?: readonly InterventionReceipt[];
  readonly runLedger?: ReadonlyArray<Record<string, unknown>>;
  readonly extensions?: Readonly<Record<string, unknown>>;
  readonly cacheHit?: boolean;
  readonly verifierVerdict?: string;
  readonly success?: boolean;
}) {
  return makeTaskResult({
    terminatedBy: "final_answer",
    success: opts.success ?? true,
    output: opts.output ?? "Done.",
    metadata: {
      ...(opts.runLedger !== undefined ? { runLedger: opts.runLedger } : {}),
      ...(opts.cacheHit !== undefined ? { cacheHit: opts.cacheHit } : {}),
      ...(opts.verifierVerdict !== undefined ? { verifierVerdict: opts.verifierVerdict } : {}),
      extensions: {
        ...(opts.extensions ?? {}),
        terminalOutcome: {
          status: "completed",
          terminatedBy: "final_answer",
          provenance: "model-final",
          verdict: null,
          answerSatisfied: true,
          success: opts.success ?? true,
          toolCalls: opts.toolCalls ?? [],
          interventions: opts.interventions ?? [],
          deliverables: opts.deliverables ?? null,
        },
      },
    },
  });
}

describe("derive-checks: genuinely verified runs grade tool-grounded", () => {
  it("file-write produced by this run, exists on disk, non-empty, byte-verified -> verified + tool-grounded", () => {
    const outPath = join(dir, "report.md");
    const content = "# Report\n\nTotal: 42\n";
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) }],
      deliverables: [{ spec: `produce the file ${outPath}`, produced: true }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "Wrote 20 bytes" },
        { kind: "artifact", seq: 3, iteration: 1, path: outPath, op: "write", toolCallId: "c1" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.checkResult?.strength).toBe("strong");
    expect(outcome.receipt.checkResult?.assertionsRun).toBe(2);
    expect(outcome.receipt.checkResult?.failedAssertions).toEqual([]);
    expect(outcome.receipt.verdict).toBe("tool-grounded");
    expect(outcome.receipt.confidence).toBe(0.9);
  });

  it("verifyCommand exit 0 via ctx.verifyCommand -> verified + tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Check a.ts",
      verifyCommand: { command: "bun test", ran: true, exitCode: 0, detail: "3 pass" },
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("verifyCommand exit 0 via metadata.extensions.verifyCommand -> verified + tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
      extensions: { verifyCommand: { command: "bun test", ran: true, exitCode: 0, detail: "ok" } },
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Check a.ts", now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("explicit caller-declared requiredTools ok + non-empty -> verified + tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "order-lookup", ok: true, target: JSON.stringify([["id", "1042"]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "order-lookup", args: { id: "1042" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "order-lookup", success: true, preview: "shipped" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Check order 1042",
      requiredTools: ["order-lookup"],
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("explicit TaskContract required tools ok + non-empty -> verified + tool-grounded", () => {
    const taskContract: TaskContract = {
      prompt: "Read metrics.json",
      tools: [{ kind: "required", name: "file-read" }],
      success: { type: "regex", pattern: "42" },
    };
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "metrics.json"]]) }],
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Read metrics.json",
      taskContract,
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("non-refused verification shell-execute exit 0 -> verified + tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "shell-execute", ok: true, target: JSON.stringify([["command", "bun test"]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "bun test" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "shell-execute", success: true, preview: "5 pass, 0 fail" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Run tests", now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("failed verification shell-execute resolved by a later exit-0 re-run of the same command -> verified + tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "shell-execute", ok: false, target: JSON.stringify([["command", "bun test"]]) },
        { name: "shell-execute", ok: true, target: JSON.stringify([["command", "bun test"]]) },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "bun test" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "shell-execute", success: false, preview: "1 fail\n\n[exit code 1]" },
        { kind: "tool-invocation", seq: 3, iteration: 2, toolCallId: "c2", toolName: "shell-execute", args: { command: "bun test" } },
        { kind: "tool-result", seq: 4, iteration: 2, toolCallId: "c2", toolName: "shell-execute", success: true, preview: "5 pass, 0 fail" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Fix and run tests", now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("end-to-end run() and runStream() parity: explicit required tool -> verified + tool-grounded", async () => {
    const makeBuilder = () =>
      new ReactiveAgentBuilder()
        .withName("check-e2e-required")
        .withProvider("test")
        .withTestScenario([
          { toolCall: { name: "lookup-metric", args: { key: "revenue" } } },
          { text: "Revenue is $1,250." },
        ])
        .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
        .withRequiredTools({ tools: ["lookup-metric"], adaptive: false })
        .withMaxIterations(4)
        .withTools({
          tools: [
            {
              definition: {
                name: "lookup-metric",
                description: "Look up a metric",
                parameters: [],
                riskLevel: "low" as const,
                timeoutMs: 5_000,
                requiresApproval: false,
                source: "function" as const,
              },
              handler: () => Effect.succeed("revenue=$1,250"),
            },
          ],
        });

    const runAgent = await makeBuilder().build();
    const streamAgent = await makeBuilder().build();
    try {
      const runResult = await runAgent.run("What is revenue?");
      let streamDone: Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> | undefined;
      for await (const ev of streamAgent.runStream("What is revenue?")) {
        if (ev._tag === "StreamCompleted") streamDone = ev;
      }

      expect(runResult.receipt?.checkVerdict).toBe("verified");
      expect(runResult.receipt?.verdict).toBe("tool-grounded");
      expect(streamDone?.receipt?.checkVerdict).toBe("verified");
      expect(streamDone?.receipt?.verdict).toBe("tool-grounded");
    } finally {
      await runAgent.dispose();
      await streamAgent.dispose();
    }
  }, 30_000);
});

describe("derive-checks: Rule 5 honesty invariant (never tool-grounded on unverified/fabricated runs)", () => {
  it("0-tool claim with verifierVerdict pass stays ungrounded and never gets verified", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [],
      verifierVerdict: "pass",
      output: "I checked everything and it is 42.",
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "What is the value?", now: NOW });
    expect(outcome.receipt.checkVerdict).toBeUndefined();
    expect(outcome.receipt.verdict).toBe("ungrounded");
  });

  it("0-tool claim when requiredTools declared stays unverified and ungrounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [],
      output: "Order 1042 shipped on Tuesday.",
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Check order 1042",
      requiredTools: ["order-lookup"],
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("unverified");
    expect(outcome.receipt.checkResult?.uncoveredClaims).toEqual(["required-tool:order-lookup"]);
    expect(outcome.receipt.verdict).toBe("ungrounded");
  });

  it("stale pre-existing file on disk NOT written by this run never gets a passing check", () => {
    const stalePath = join(dir, "stale.md");
    writeFileSync(stalePath, "old stale content from yesterday", "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [],
      deliverables: [{ spec: `produce the file ${stalePath}`, produced: false }],
      output: `Wrote ${stalePath}.`,
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${stalePath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("unverified");
    expect(outcome.receipt.verdict).not.toBe("tool-grounded");
  });

  it("missing file on disk after file-write -> checkVerdict failed, never tool-grounded", () => {
    const missingPath = join(dir, "missing.md");
    writeFileSync(missingPath, "temp", "utf8");
    unlinkSync(missingPath);

    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "hello"], ["path", missingPath]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: missingPath, content: "hello" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "ok" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${missingPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("file-exists-non-empty");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("empty 0-byte file on disk after file-write -> checkVerdict failed, never tool-grounded", () => {
    const emptyPath = join(dir, "empty.md");
    writeFileSync(emptyPath, "", "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", ""], ["path", emptyPath]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: emptyPath, content: "" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "Wrote 0 bytes" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${emptyPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("wrong content on disk (byte mismatch against written content) -> checkVerdict failed, never tool-grounded", () => {
    const wrongPath = join(dir, "wrong.md");
    writeFileSync(wrongPath, "STALE_OR_WRONG_VALUE", "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "EXPECTED_VALUE"], ["path", wrongPath]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: wrongPath, content: "EXPECTED_VALUE" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "ok" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${wrongPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("file-content-matches-write");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("verifyCommand non-zero exit -> checkVerdict failed, never tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Check a.ts",
      verifyCommand: { command: "bun test", ran: true, exitCode: 1, detail: "1 failed" },
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("verifyCommand ran: false (refused/unavailable) -> checkVerdict unverified, never tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Check a.ts",
      verifyCommand: { command: "bun test", ran: false, detail: "refused by sandbox" },
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("unverified");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("policy-refused shell-execute -> checkVerdict failed, never tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "shell-execute", ok: true, target: JSON.stringify([["command", "bun test"]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "bun test" } },
        {
          kind: "tool-result",
          seq: 2,
          iteration: 1,
          toolCallId: "c1",
          toolName: "shell-execute",
          success: true,
          refused: true,
          preview: JSON.stringify({ executed: false, error: "Command blocked by policy" }),
        },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Run tests", now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("non-zero exit verification shell-execute overrides a passing file-write -> checkVerdict failed, never tool-grounded", () => {
    const outPath = join(dir, "code.ts");
    const content = "export const x = 1;\n";
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
        { name: "shell-execute", ok: false, target: JSON.stringify([["command", "bun test"]]) },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-write", success: true, preview: "ok" },
        { kind: "tool-invocation", seq: 3, iteration: 2, toolCallId: "c2", toolName: "shell-execute", args: { command: "bun test" } },
        { kind: "tool-result", seq: 4, iteration: 2, toolCallId: "c2", toolName: "shell-execute", success: false, preview: "FAIL\n\n[exit code 1]" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Fix code and run tests", now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("non-verification shell command (echo) without requiredTools does not emit a passing check", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "shell-execute", ok: true, target: JSON.stringify([["command", "echo hello"]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "echo hello" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "shell-execute", success: true, preview: "hello" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Say hello", now: NOW });
    expect(outcome.receipt.checkVerdict).toBeUndefined();
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("required tool that failed, was refused, or returned empty -> checkVerdict failed, never tool-grounded", () => {
    const failedOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "order-lookup", ok: false, target: JSON.stringify([["id", "1042"]]) }],
      }),
      { task: "Check order", requiredTools: ["order-lookup"], now: NOW },
    );
    expect(failedOutcome.receipt.checkVerdict).toBe("failed");
    expect(failedOutcome.receipt.verdict).toBe("partially-grounded");

    const emptyOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "order-lookup", ok: true, empty: true, target: JSON.stringify([["id", "1042"]]) }],
      }),
      { task: "Check order", requiredTools: ["order-lookup"], now: NOW },
    );
    expect(emptyOutcome.receipt.checkVerdict).toBe("failed");
    expect(emptyOutcome.receipt.verdict).toBe("partially-grounded");

    const refusedOutcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "order-lookup", ok: true, target: JSON.stringify([["id", "1042"]]) }],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "order-lookup", args: { id: "1042" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "order-lookup", success: true, refused: true, preview: "denied" },
        ],
      }),
      { task: "Check order", requiredTools: ["order-lookup"], now: NOW },
    );
    expect(refusedOutcome.receipt.checkVerdict).toBe("failed");
    expect(refusedOutcome.receipt.verdict).toBe("partially-grounded");
  });

  it("partial requiredTools coverage (1 of 2 called) -> checkVerdict unverified, never tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "in.txt"]]) }],
    });

    const outcome = deriveTaskOutcome(taskResult, {
      task: "Read in.txt and write out.txt",
      requiredTools: ["file-read", "file-write"],
      now: NOW,
    });
    expect(outcome.receipt.checkVerdict).toBe("unverified");
    expect(outcome.receipt.checkResult?.uncoveredClaims).toEqual(["required-tool:file-write"]);
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("paused run and semantic-cache replay omit checkVerdict and checkResult", () => {
    const paused = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "order-lookup", ok: true }],
      }),
      { task: "Check order", requiredTools: ["order-lookup"], isPausedRun: true, now: NOW },
    );
    expect(paused.receipt.checkVerdict).toBeUndefined();
    expect(paused.receipt.checkResult).toBeUndefined();

    const replayed = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [],
        cacheHit: true,
      }),
      { task: "Check order", requiredTools: ["order-lookup"], now: NOW },
    );
    expect(replayed.receipt.checkVerdict).toBeUndefined();
    expect(replayed.receipt.checkResult).toBeUndefined();
  });

  it("plan posture suppresses file-write passing checks", () => {
    const outPath = join(dir, "plan-only.md");
    const content = "plan text";
    writeFileSync(outPath, content, "utf8");

    const outcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) }],
      }),
      { task: `Plan ${outPath}`, posture: "plan", now: NOW },
    );
    expect(outcome.receipt.checkVerdict).toBeUndefined();
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("unproduced deliverable prevents verified even when another file was written", () => {
    const aPath = join(dir, "a.md");
    const bPath = join(dir, "b.md");
    writeFileSync(aPath, "content A", "utf8");

    const outcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-write", ok: true, target: JSON.stringify([["content", "content A"], ["path", aPath]]) }],
        deliverables: [
          { spec: `produce the file ${aPath}`, produced: true },
          { spec: `produce the file ${bPath}`, produced: false },
        ],
      }),
      { task: `Write ${aPath} and ${bPath}`, now: NOW },
    );
    expect(outcome.receipt.checkVerdict).toBe("unverified");
    expect(outcome.receipt.checkResult?.uncoveredClaims).toContain(`deliverable:produce the file ${bPath}`);
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });
});

describe("derive-checks: policy-refusal propagation onto TrustReceipt", () => {
  it("preserves toolCalls[].failureKind through readTerminalOutcome and derives fallback refused check row", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "shell-execute", ok: false, target: JSON.stringify([["command", "rm -rf /tmp/x"]]), failureKind: "refused" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Delete /tmp/x", now: NOW });
    expect(outcome.toolCalls[0]?.failureKind).toBe("refused");
    expect(outcome.receipt.policyRefused).toBe(true);
    expect(outcome.receipt.failureKind).toBe("refused");
    expect(outcome.receipt.policyRefusalReason).toBe("shell-execute refused by policy");
    expect(outcome.receipt.checks).toEqual([
      {
        id: "policy-refused:shell-execute",
        label: "policyRefused",
        status: "refused",
        evidence: "shell-execute refused by policy",
      },
    ]);
  });

  it("deduplicates ledger refused tool-result with toolCalls[].failureKind='refused' and uses trimmed preview text", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "shell-execute", ok: false, target: JSON.stringify([["command", "echo hi"]]), failureKind: "refused" },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "shell-execute", args: { command: "echo hi" } },
        {
          kind: "tool-result",
          seq: 2,
          iteration: 1,
          toolCallId: "c1",
          toolName: "shell-execute",
          success: false,
          refused: true,
          failureKind: "refused",
          preview: "  Tool 'shell-execute' denied by read-only posture  ",
        },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Run echo hi", now: NOW });
    expect(outcome.toolCalls[0]?.failureKind).toBe("refused");
    expect(outcome.receipt.policyRefused).toBe(true);
    expect(outcome.receipt.failureKind).toBe("refused");
    expect(outcome.receipt.policyRefusalReason).toBe("Tool 'shell-execute' denied by read-only posture");
    expect(outcome.receipt.checks).toEqual([
      {
        id: "policy-refused:shell-execute",
        label: "policyRefused",
        status: "refused",
        evidence: "Tool 'shell-execute' denied by read-only posture",
      },
    ]);
  });

  it("keeps non-refused receipts byte-identical (omits policyRefused, policyRefusalReason, failureKind, checks)", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: false, target: JSON.stringify([["path", "missing.txt"]]), failureKind: "failed" },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "missing.txt" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: false, failureKind: "failed", preview: "ENOENT" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Read missing.txt", now: NOW });
    expect(outcome.toolCalls[0]?.failureKind).toBe("failed");
    expect("policyRefused" in outcome.receipt).toBe(false);
    expect("policyRefusalReason" in outcome.receipt).toBe(false);
    expect("failureKind" in outcome.receipt).toBe(false);
    expect("checks" in outcome.receipt).toBe(false);
  });

  it("ignores sub-agent refused ledger entries when deriving parent receipt refusal", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "a.ts"]]) }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "a.ts" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "ok" },
        { kind: "tool-result", seq: 3, iteration: 1, toolCallId: "sub1", toolName: "shell-execute", success: false, refused: true, failureKind: "refused", preview: "sub-agent denied", pass: "sub-agent:worker" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Read a.ts", now: NOW });
    expect("policyRefused" in outcome.receipt).toBe(false);
    expect("checks" in outcome.receipt).toBe(false);
  });

  it("end-to-end: read-only posture denying shell-execute stamps failureKind='refused', refused check row, and policyRefused=true", async () => {
    const agent = await new ReactiveAgentBuilder()
      .withName("policy-refused-e2e")
      .withProvider("test")
      .withTestScenario([
        { toolCall: { name: "shell-execute", args: { command: "touch /tmp/ra-policy-refused-test.txt" } } },
        { text: "I could not run the shell command because it was blocked by policy." },
      ])
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withTools({ terminal: true })
      .withPolicy({ tools: { posture: "read-only" } })
      .withMaxIterations(4)
      .build();

    try {
      const result = await agent.run("Create /tmp/ra-policy-refused-test.txt in the shell.");
      expect(result.receipt?.policyRefused).toBe(true);
      expect(result.receipt?.failureKind).toBe("refused");
      expect(typeof result.receipt?.policyRefusalReason).toBe("string");
      expect((result.receipt?.policyRefusalReason ?? "").length).toBeGreaterThan(0);
      expect(result.receipt?.checks).toBeDefined();
      const refusedRow = result.receipt?.checks?.find((c) => c.id === "policy-refused:shell-execute");
      expect(refusedRow).toBeDefined();
      expect(refusedRow?.label).toBe("policyRefused");
      expect(refusedRow?.status).toBe("refused");
      expect((refusedRow?.evidence ?? "").length).toBeGreaterThan(0);
    } finally {
      await agent.dispose();
    }
  }, 30_000);
});

describe("derive-checks: uninspected spilled/truncated observation gate", () => {
  it("result-truncated spill + file-write without inspection -> failed ('uninspected-spilled-observation') + partially-grounded", () => {
    const outPath = join(dir, "uninspected-truncated.json");
    const content = JSON.stringify({ total: 100 });
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      deliverables: [{ spec: `produce the file ${outPath}`, produced: true }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "big.csv" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "header...\n[STORED: _tool_result_1] compressed preview" },
        { kind: "result-truncated", seq: 3, iteration: 1, truncatedRefs: ["_tool_result_1"] },
        { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "file-write", success: true, preview: "Wrote bytes" },
        { kind: "artifact", seq: 6, iteration: 2, path: outPath, op: "write", toolCallId: "c2" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).not.toBe("verified");
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("uninspected-spilled-observation");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("observation-spillover + file-write without inspection -> failed ('uninspected-spilled-observation') + partially-grounded", () => {
    const outPath = join(dir, "uninspected-spillover.json");
    const content = JSON.stringify({ count: 5 });
    writeFileSync(outPath, content, "utf8");
    const spillPath = ".rax/runs/run-99/obs/0.txt";

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "huge.log"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "huge.log" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: `[SPILLED_TO_DISK:${spillPath}] truncated preview` },
        { kind: "observation-spillover", seq: 3, iteration: 1, obsSeq: 0, toolName: "file-read", path: spillPath, bytes: 90000, chars: 90000, previewChars: 200 },
        { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "file-write", success: true, preview: "Wrote bytes" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("uninspected-spilled-observation");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("tool-result preview with spill handle + truncated marker (even without result-truncated entry) -> failed + partially-grounded", () => {
    const outPath = join(dir, "uninspected-preview.json");
    const content = JSON.stringify({ sum: 12 });
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "records.json"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "records.json" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "TRUNCATED PREVIEW — full output stored at res_a1b2c3d4" },
        { kind: "tool-invocation", seq: 3, iteration: 2, toolCallId: "c2", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-write", success: true, preview: "Wrote bytes" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("uninspected-spilled-observation");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("spilled observation WITH subsequent recall of the spill key + file-write -> verified + tool-grounded", () => {
    const outPath = join(dir, "inspected-recall.json");
    const content = JSON.stringify({ total: 42 });
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
        { name: "recall", ok: true, target: JSON.stringify([["key", "_tool_result_1"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      deliverables: [{ spec: `produce the file ${outPath}`, produced: true }],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "big.csv" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "header...\n[STORED: _tool_result_1] compressed preview" },
        { kind: "result-truncated", seq: 3, iteration: 1, truncatedRefs: ["_tool_result_1"] },
        { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "recall", args: { key: "_tool_result_1", aggregate: { op: "sum", field: "amount" } } },
        { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "recall", success: true, preview: "{\"sum\":42}" },
        { kind: "tool-invocation", seq: 6, iteration: 3, toolCallId: "c3", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 7, iteration: 3, toolCallId: "c3", toolName: "file-write", success: true, preview: "Wrote bytes" },
        { kind: "artifact", seq: 8, iteration: 3, path: outPath, op: "write", toolCallId: "c3" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.checkResult?.failedAssertions).toEqual([]);
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("observation-spillover WITH subsequent file-read or shell-execute of the spill path + file-write -> verified + tool-grounded", () => {
    const outPathA = join(dir, "inspected-file-read.json");
    const outPathB = join(dir, "inspected-shell.json");
    const content = JSON.stringify({ rows: 3 });
    writeFileSync(outPathA, content, "utf8");
    writeFileSync(outPathB, content, "utf8");
    const spillPath = ".rax/runs/run-101/obs/0.txt";

    const viaFileRead = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "huge.log"]]) },
          { name: "file-read", ok: true, target: JSON.stringify([["path", spillPath]]) },
          { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPathA]]) },
        ],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "huge.log" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: `[SPILLED_TO_DISK:${spillPath}] truncated preview` },
          { kind: "observation-spillover", seq: 3, iteration: 1, obsSeq: 0, toolName: "file-read", path: spillPath, bytes: 90000, chars: 90000, previewChars: 200 },
          { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-read", args: { path: spillPath } },
          { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "file-read", success: true, preview: "full rows" },
          { kind: "tool-invocation", seq: 6, iteration: 3, toolCallId: "c3", toolName: "file-write", args: { path: outPathA, content } },
          { kind: "tool-result", seq: 7, iteration: 3, toolCallId: "c3", toolName: "file-write", success: true, preview: "Wrote bytes" },
        ],
      }),
      { task: `Write ${outPathA}`, now: NOW },
    );
    expect(viaFileRead.receipt.checkVerdict).toBe("verified");
    expect(viaFileRead.receipt.verdict).toBe("tool-grounded");

    const viaShell = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "huge.log"]]) },
          { name: "shell-execute", ok: true, target: JSON.stringify([["command", `wc -l ${spillPath}`]]) },
          { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPathB]]) },
        ],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "huge.log" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: `[SPILLED_TO_DISK:${spillPath}] truncated preview` },
          { kind: "observation-spillover", seq: 3, iteration: 1, obsSeq: 0, toolName: "file-read", path: spillPath, bytes: 90000, chars: 90000, previewChars: 200 },
          { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "shell-execute", args: { command: `wc -l ${spillPath}` } },
          { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "shell-execute", success: true, preview: "3" },
          { kind: "tool-invocation", seq: 6, iteration: 3, toolCallId: "c3", toolName: "file-write", args: { path: outPathB, content } },
          { kind: "tool-result", seq: 7, iteration: 3, toolCallId: "c3", toolName: "file-write", success: true, preview: "Wrote bytes" },
        ],
      }),
      { task: `Write ${outPathB}`, now: NOW },
    );
    expect(viaShell.receipt.checkVerdict).toBe("verified");
    expect(viaShell.receipt.verdict).toBe("tool-grounded");
  });

  it("recall of a different key does not satisfy an uninspected spill", () => {
    const outPath = join(dir, "wrong-recall-key.json");
    const content = JSON.stringify({ total: 1 });
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
        { name: "recall", ok: true, target: JSON.stringify([["key", "_tool_result_2"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      runLedger: [
        { kind: "result-truncated", seq: 1, iteration: 1, truncatedRefs: ["_tool_result_1"] },
        { kind: "tool-invocation", seq: 2, iteration: 2, toolCallId: "c2", toolName: "recall", args: { key: "_tool_result_2" } },
        { kind: "tool-result", seq: 3, iteration: 2, toolCallId: "c2", toolName: "recall", success: true, preview: "unrelated" },
        { kind: "tool-invocation", seq: 4, iteration: 3, toolCallId: "c3", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 5, iteration: 3, toolCallId: "c3", toolName: "file-write", success: true, preview: "Wrote bytes" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("uninspected-spilled-observation");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("non-spilled file-write run remains unchanged (verified + tool-grounded)", () => {
    const outPath = join(dir, "non-spilled.json");
    const content = JSON.stringify({ ok: true });
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "small.txt"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "small.txt" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "small content" },
        { kind: "tool-invocation", seq: 3, iteration: 2, toolCallId: "c2", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-write", success: true, preview: "Wrote bytes" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("credits recall(key) for .rax/runs/.../obs/_tool_result_N.txt and shell-execute/file-read of obs path for _tool_result_N", () => {
    const outPathA = join(dir, "spill-recall-obs.json");
    const outPathB = join(dir, "spill-shell-obs.json");
    const content = JSON.stringify({ ok: true });
    writeFileSync(outPathA, content, "utf8");
    writeFileSync(outPathB, content, "utf8");
    const obsPath = ".rax/runs/run-42/obs/_tool_result_1.txt";

    const viaRecallOnObsPath = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
          { name: "recall", ok: true, target: JSON.stringify([["key", "_tool_result_1"]]) },
          { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPathA]]) },
        ],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "big.csv" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: `[SPILLED_TO_DISK:${obsPath}] truncated preview` },
          { kind: "observation-spillover", seq: 3, iteration: 1, obsSeq: 1, toolName: "file-read", path: obsPath, bytes: 90000, chars: 90000, previewChars: 200 },
          { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "recall", args: { key: "_tool_result_1" } },
          { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "recall", success: true, preview: "full rows" },
          { kind: "tool-invocation", seq: 6, iteration: 3, toolCallId: "c3", toolName: "file-write", args: { path: outPathA, content } },
          { kind: "tool-result", seq: 7, iteration: 3, toolCallId: "c3", toolName: "file-write", success: true, preview: "Wrote bytes" },
        ],
      }),
      { task: `Write ${outPathA}`, now: NOW },
    );
    expect(viaRecallOnObsPath.receipt.checkVerdict).toBe("verified");
    expect(viaRecallOnObsPath.receipt.verdict).toBe("tool-grounded");

    const viaShellOnObsPathForKey = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
          { name: "shell-execute", ok: true, target: JSON.stringify([["command", `cat ${obsPath}`]]) },
          { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPathB]]) },
        ],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "big.csv" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: `[STORED: _tool_result_1] compressed preview` },
          { kind: "result-truncated", seq: 3, iteration: 1, truncatedRefs: ["_tool_result_1"] },
          { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "shell-execute", args: { command: `cat ${obsPath}` } },
          { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "shell-execute", success: true, preview: "full rows" },
          { kind: "tool-invocation", seq: 6, iteration: 3, toolCallId: "c3", toolName: "file-write", args: { path: outPathB, content } },
          { kind: "tool-result", seq: 7, iteration: 3, toolCallId: "c3", toolName: "file-write", success: true, preview: "Wrote bytes" },
        ],
      }),
      { task: `Write ${outPathB}`, now: NOW },
    );
    expect(viaShellOnObsPathForKey.receipt.checkVerdict).toBe("verified");
    expect(viaShellOnObsPathForKey.receipt.verdict).toBe("tool-grounded");
  });

  it("supersedes earlier duplicate spill from the same tool+target when a newer spill was inspected", () => {
    const outPath = join(dir, "superseded-spill.json");
    const content = JSON.stringify({ rows: 10 });
    writeFileSync(outPath, content, "utf8");

    const taskResult = makeCompletedResult({
      toolCalls: [
        { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
        { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
        { name: "recall", ok: true, target: JSON.stringify([["key", "_tool_result_2"]]) },
        { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPath]]) },
      ],
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "big.csv" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "[STORED: _tool_result_1] compressed preview" },
        { kind: "result-truncated", seq: 3, iteration: 1, truncatedRefs: ["_tool_result_1"] },
        { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-read", args: { path: "big.csv" } },
        { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "file-read", success: true, preview: "[STORED: _tool_result_2] compressed preview" },
        { kind: "result-truncated", seq: 6, iteration: 2, truncatedRefs: ["_tool_result_2"] },
        { kind: "tool-invocation", seq: 7, iteration: 3, toolCallId: "c3", toolName: "recall", args: { key: "_tool_result_2" } },
        { kind: "tool-result", seq: 8, iteration: 3, toolCallId: "c3", toolName: "recall", success: true, preview: "full rows" },
        { kind: "tool-invocation", seq: 9, iteration: 4, toolCallId: "c4", toolName: "file-write", args: { path: outPath, content } },
        { kind: "tool-result", seq: 10, iteration: 4, toolCallId: "c4", toolName: "file-write", success: true, preview: "Wrote bytes" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: `Write ${outPath}`, now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("never flags when recall is unavailable or full content was kept inline", () => {
    const outPathA = join(dir, "recall-unavailable.json");
    const outPathB = join(dir, "inline-complete.json");
    const content = JSON.stringify({ ok: true });
    writeFileSync(outPathA, content, "utf8");
    writeFileSync(outPathB, content, "utf8");

    const recallUnavailable = deriveTaskOutcome(
      makeCompletedResult({
        extensions: { recallAvailable: false },
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "big.csv"]]) },
          { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPathA]]) },
        ],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "big.csv" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "[STORED: _tool_result_1] compressed preview" },
          { kind: "result-truncated", seq: 3, iteration: 1, truncatedRefs: ["_tool_result_1"] },
          { kind: "tool-invocation", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-write", args: { path: outPathA, content } },
          { kind: "tool-result", seq: 5, iteration: 2, toolCallId: "c2", toolName: "file-write", success: true, preview: "Wrote bytes" },
        ],
      }),
      { task: `Write ${outPathA}`, now: NOW },
    );
    expect(recallUnavailable.receipt.checkVerdict).toBe("verified");
    expect(recallUnavailable.receipt.verdict).toBe("tool-grounded");

    const inlineComplete = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "medium.csv"]]) },
          { name: "file-write", ok: true, target: JSON.stringify([["content", content], ["path", outPathB]]) },
        ],
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "medium.csv" } },
          { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "✓ Preview is complete — All 12 items: [STORED: _tool_result_1]" },
          { kind: "tool-invocation", seq: 3, iteration: 2, toolCallId: "c2", toolName: "file-write", args: { path: outPathB, content } },
          { kind: "tool-result", seq: 4, iteration: 2, toolCallId: "c2", toolName: "file-write", success: true, preview: "Wrote bytes" },
        ],
      }),
      { task: `Write ${outPathB}`, now: NOW },
    );
    expect(inlineComplete.receipt.checkVerdict).toBe("verified");
    expect(inlineComplete.receipt.verdict).toBe("tool-grounded");
  });
});

describe("derive-checks: deterministic input-prefetch file-read grounding", () => {
  const deterministicPrefetch: InterventionReceipt = {
    actor: "input-prefetch",
    authorityClass: "deterministic",
    evidence: "prefetched README.md",
    whatChanged: "file-read(README.md)",
    iter: 0,
  };

  it("deterministic input-prefetch + ok non-empty file-read + 0 failed calls + verifierVerdict pass + 0 spills/missing deliverables -> verified + tool-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
      interventions: [deterministicPrefetch],
      verifierVerdict: "pass",
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 0, toolCallId: "prefetch-1", toolName: "file-read", args: { path: "README.md" } },
        { kind: "tool-result", seq: 2, iteration: 0, toolCallId: "prefetch-1", toolName: "file-read", success: true, preview: "# Reactive Agents\n" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Summarize README.md", now: NOW });
    expect(outcome.receipt.checkVerdict).toBe("verified");
    expect(outcome.receipt.checkResult?.strength).toBe("strong");
    expect(outcome.receipt.checkResult?.failedAssertions).toEqual([]);
    expect(outcome.receipt.verdict).toBe("tool-grounded");
  });

  it("non-prefetch verifierVerdict pass alone with ok file-read stays partially-grounded", () => {
    const taskResult = makeCompletedResult({
      toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
      verifierVerdict: "pass",
      runLedger: [
        { kind: "tool-invocation", seq: 1, iteration: 1, toolCallId: "c1", toolName: "file-read", args: { path: "README.md" } },
        { kind: "tool-result", seq: 2, iteration: 1, toolCallId: "c1", toolName: "file-read", success: true, preview: "# Reactive Agents\n" },
      ],
    });

    const outcome = deriveTaskOutcome(taskResult, { task: "Summarize README.md", now: NOW });
    expect(outcome.receipt.checkVerdict).toBeUndefined();
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("input-prefetch with missing or rejected verifierVerdict stays partially-grounded", () => {
    const missingVerifier = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
        interventions: [deterministicPrefetch],
      }),
      { task: "Summarize README.md", now: NOW },
    );
    expect(missingVerifier.receipt.checkVerdict).toBeUndefined();
    expect(missingVerifier.receipt.verdict).toBe("partially-grounded");

    const rejectedVerifier = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
        interventions: [deterministicPrefetch],
        verifierVerdict: "reject",
      }),
      { task: "Summarize README.md", now: NOW },
    );
    expect(rejectedVerifier.receipt.checkVerdict).toBeUndefined();
    expect(rejectedVerifier.receipt.verdict).toBe("partially-grounded");
  });

  it("input-prefetch with non-deterministic authorityClass stays partially-grounded", () => {
    const nonDeterministic: InterventionReceipt = {
      actor: "input-prefetch",
      authorityClass: "model-grade",
      evidence: "prefetched README.md",
      whatChanged: "file-read(README.md)",
      iter: 0,
    };

    const outcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
        interventions: [nonDeterministic],
        verifierVerdict: "pass",
      }),
      { task: "Summarize README.md", now: NOW },
    );
    expect(outcome.receipt.checkVerdict).toBeUndefined();
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("input-prefetch with any failed tool call stays partially-grounded", () => {
    const outcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [
          { name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) },
          { name: "file-read", ok: false, target: JSON.stringify([["path", "MISSING.md"]]) },
        ],
        interventions: [deterministicPrefetch],
        verifierVerdict: "pass",
      }),
      { task: "Summarize README.md", now: NOW },
    );
    expect(outcome.receipt.checkVerdict).toBeUndefined();
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("input-prefetch with empty or ledger-refused file-read result stays partially-grounded", () => {
    const emptyCall = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, empty: true, target: JSON.stringify([["path", "README.md"]]) }],
        interventions: [deterministicPrefetch],
        verifierVerdict: "pass",
      }),
      { task: "Summarize README.md", now: NOW },
    );
    expect(emptyCall.receipt.checkVerdict).toBeUndefined();
    expect(emptyCall.receipt.verdict).toBe("partially-grounded");

    const ledgerRefused = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
        interventions: [deterministicPrefetch],
        verifierVerdict: "pass",
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 0, toolCallId: "prefetch-1", toolName: "file-read", args: { path: "README.md" } },
          { kind: "tool-result", seq: 2, iteration: 0, toolCallId: "prefetch-1", toolName: "file-read", success: true, refused: true, preview: "denied" },
        ],
      }),
      { task: "Summarize README.md", now: NOW },
    );
    expect(ledgerRefused.receipt.checkVerdict).toBeUndefined();
    expect(ledgerRefused.receipt.verdict).toBe("partially-grounded");
  });

  it("input-prefetch with uninspected spilled observation fails check and stays partially-grounded", () => {
    const spillPath = ".rax/runs/run-200/obs/0.txt";
    const outcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "HUGE.md"]]) }],
        interventions: [deterministicPrefetch],
        verifierVerdict: "pass",
        runLedger: [
          { kind: "tool-invocation", seq: 1, iteration: 0, toolCallId: "prefetch-1", toolName: "file-read", args: { path: "HUGE.md" } },
          { kind: "tool-result", seq: 2, iteration: 0, toolCallId: "prefetch-1", toolName: "file-read", success: true, preview: `[SPILLED_TO_DISK:${spillPath}] truncated preview` },
          { kind: "observation-spillover", seq: 3, iteration: 0, obsSeq: 0, toolName: "file-read", path: spillPath, bytes: 90000, chars: 90000, previewChars: 200 },
        ],
      }),
      { task: "Summarize HUGE.md", now: NOW },
    );
    expect(outcome.receipt.checkVerdict).toBe("failed");
    expect(outcome.receipt.checkResult?.failedAssertions).toContain("uninspected-spilled-observation");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });

  it("input-prefetch with missing deliverable stays unverified and partially-grounded", () => {
    const outcome = deriveTaskOutcome(
      makeCompletedResult({
        toolCalls: [{ name: "file-read", ok: true, target: JSON.stringify([["path", "README.md"]]) }],
        interventions: [deterministicPrefetch],
        deliverables: [{ spec: "produce summary.md", produced: false }],
        verifierVerdict: "pass",
      }),
      { task: "Read README.md and write summary.md", now: NOW },
    );
    expect(outcome.receipt.checkVerdict).toBe("unverified");
    expect(outcome.receipt.verdict).toBe("partially-grounded");
  });
});
