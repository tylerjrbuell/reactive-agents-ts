// Run: bun test packages/reasoning/tests/kernel/item-348-repetition-and-salvage.test.ts --timeout 15000
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { EventBusLive, harnessSynthesisDeliverable } from "@reactive-agents/core";
import {
  checkToolCall,
  defaultGuards,
  duplicateGuard,
  repetitionGuard,
} from "../../src/kernel/capabilities/act/guard.js";
import { proposeExit, unfinishedEvidence } from "../../src/kernel/loop/exit-gate.js";
import { hasVerifiedStallEvidence } from "../../src/kernel/capabilities/verify/honest-gap-report.js";
import { artifactProduced } from "../../src/kernel/capabilities/verify/post-conditions.js";
import { recoverThinkingRunaway } from "../../src/kernel/capabilities/reason/thinking-runaway.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { NO_TOOL_EVIDENCE } from "../../src/kernel/capabilities/verify/requirement-state.js";
import type { KernelInput, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

function makeState(steps: ReasoningStep[], overrides: Partial<KernelState> = {}): KernelState {
  const toolsUsed = new Set<string>();
  for (const s of steps) {
    const name = s.metadata?.observationResult?.toolName;
    if (name && s.metadata?.observationResult?.success === true) toolsUsed.add(name);
  }
  return {
    taskId: "item-348-test",
    strategy: "reactive",
    kernelType: "react",
    steps,
    toolsUsed,
    scratchpad: new Map<string, string>(),
    iteration: 6,
    tokens: 0,
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 6,
    meta: { maxIterations: 25 },
    controllerDecisionLog: [],
    messages: [],
    evidence: NO_TOOL_EVIDENCE,
    ...overrides,
  } as KernelState;
}

function shellSteps(
  id: string,
  command: string,
  result: string,
  success: boolean,
  label?: string,
): ReasoningStep[] {
  const args = label ? { command, label } : { command };
  return [
    makeStep("action", JSON.stringify({ tool: "shell-execute", args }), {
      toolCall: { id, name: "shell-execute", arguments: args },
    }),
    makeStep("observation", result, {
      observationResult: {
        toolName: "shell-execute",
        callId: id,
        success,
        displayText: result,
      },
    }),
  ];
}

const INPUT: KernelInput = {
  task: "Check open PRs and CI workflows",
  availableToolSchemas: [
    {
      name: "shell-execute",
      description: "Run shell command",
      parameters: [{ name: "command", type: "string", required: true }],
    },
  ],
};

describe("Item 348: repetition_guard prefix collision, failed-retry, and cosmetic label", () => {
  it("allows 5 distinct curl commands sharing an 80+ char prefix", () => {
    const prefix = 'curl -s "https://api.github.com/repos/tylerjrbuell/reactive-agents-ts/actions/workflows/';
    const endpoints = [
      `${prefix}ci.yml/runs?per_page=5"`,
      `${prefix}docs.yml/runs?per_page=5"`,
      `${prefix}regression-gate.yml/runs?per_page=5"`,
      `${prefix}warden-coverage.yml/runs?per_page=5"`,
      `${prefix}publish.yml/runs?per_page=5"`,
    ];
    const steps: ReasoningStep[] = [];
    const check = checkToolCall(defaultGuards);
    for (let i = 0; i < endpoints.length; i++) {
      const cmd = endpoints[i]!;
      const state = makeState(steps);
      const outcome = check(
        { id: `c${i}`, name: "shell-execute", arguments: { command: cmd } },
        state,
        INPUT,
      );
      expect(outcome.pass).toBe(true);
      steps.push(...shellSteps(`c${i}`, cmd, `{"workflow_runs":[{"id":${i}}]}`, true));
    }
  });

  it("allows retrying a failed (exit 3) jq pipe with a fixed expression without counting it as repetition", () => {
    const steps: ReasoningStep[] = [
      ...shellSteps("c0", "gh pr list --state open --json number", '[{"number":665}]', true),
      ...shellSteps("c1", "gh pr view 665 --json title", '{"title":"Wave A"}', true),
      ...shellSteps("c2", "gh pr checks 665", "ci pass", true),
      ...shellSteps("c3", "gh pr diff 665 --name-only", "a.ts", true),
      // Non-zero exit (jq syntax error exit 3) reported even with success=true on tool envelope
      ...shellSteps(
        "c4",
        'gh api repos/tylerjrbuell/reactive-agents-ts/pulls/665 | jq ".bad[syntax"',
        "[stderr]\njq: error: syntax error\n[exit code 3]",
        true,
      ),
    ];
    const state = makeState(steps);
    const fixed = repetitionGuard(
      {
        id: "c5",
        name: "shell-execute",
        arguments: { command: 'gh api repos/tylerjrbuell/reactive-agents-ts/pulls/665 | jq ".title"' },
      },
      state,
      INPUT,
    );
    expect(fixed.pass).toBe(true);

    // Identical re-run of a failed exit-3 call must NOT be replayed as "already succeeded"
    const dupCheck = duplicateGuard(
      {
        id: "c6",
        name: "shell-execute",
        arguments: { command: 'gh api repos/tylerjrbuell/reactive-agents-ts/pulls/665 | jq ".bad[syntax"' },
      },
      state,
      INPUT,
    );
    expect(dupCheck.pass).toBe(true);
  });

  it("blocks/replays a true identical repeat after success, even when only cosmetic label differs", () => {
    const cmd = 'gh api "repos/tylerjrbuell/reactive-agents-ts/contents/.github/workflows/docs.yml" -q \'.content\'';
    const steps: ReasoningStep[] = [
      ...shellSteps("c0", "gh pr list", "[]", true),
      ...shellSteps("c1", "gh pr view 1", "{}", true),
      ...shellSteps("c2", "gh pr view 2", "{}", true),
      ...shellSteps("c3", "gh pr view 3", "{}", true),
      ...shellSteps("c4", cmd, "Y29udGVudA==", true, "Read docs.yml"),
    ];
    const state = makeState(steps);
    const outcome = duplicateGuard(
      { id: "c5", name: "shell-execute", arguments: { command: cmd, label: "Decode docs.yml" } },
      state,
      INPUT,
    );
    expect(outcome.pass).toBe(false);
    if (!outcome.pass) {
      expect(outcome.replay).toBe(true);
    }
  });
});

describe("Item 348: graceful deliverable salvage on stall_deliverable and thinking runaway", () => {
  it("stall_deliverable handoff preserves grounded tool evidence instead of empty output", async () => {
    const steps: ReasoningStep[] = [
      ...shellSteps("c0", "gh pr list --state open", "PR #665: Wave A approval posture (passing)", true),
      ...shellSteps("c1", "gh pr checks 665", "ci: pass, typecheck: pass", true),
      // Mark a prior deny-once so the second stall_deliverable proposal enters handoff
      makeStep("harness_signal", "write the final answer", {
        exitGate: {
          proposedBy: "stall_deliverable",
          gateDecision: "deny-once",
          reason: "harness_deliverable",
          outstanding: ["write the final answer from the gathered tool results (only raw tool output exists so far)"],
        },
      }),
    ];
    const state = makeState(steps);
    const deliverable = harnessSynthesisDeliverable([
      {
        _validated: "tool-success",
        toolName: "shell-execute",
        callId: "c0",
        content: "PR #665: Wave A approval posture (passing)",
        invariant: { success: true, toolInState: true },
      },
      {
        _validated: "tool-success",
        toolName: "shell-execute",
        callId: "c1",
        content: "ci: pass, typecheck: pass",
        invariant: { success: true, toolInState: true },
      },
    ]);

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        proposal: {
          proposedBy: "stall_deliverable",
          kind: "soft",
          reason: "harness_deliverable",
          deliverable,
          extraMeta: { terminalSite: "stall-deliverable" },
        },
        input: INPUT,
        maxIterations: 25,
        taskId: "item-348-stall",
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(disposition.decision).toBe("handoff");
    expect(disposition.state.status).toBe("failed");
    expect(disposition.state.error ?? "").toContain("Partial findings salvaged from 2 successful tool call(s):");
    expect(disposition.state.error ?? "").toContain("PR #665: Wave A approval posture");
    expect(unfinishedEvidence(disposition.state)).toHaveLength(2);
  });

  it("exhausted thinking runaway after successful tool calls preserves grounded evidence in output and unfinishedEvidence", async () => {
    const steps: ReasoningStep[] = [
      ...shellSteps("c0", "gh pr list --state open", "PR #665: Wave A approval posture", true),
      ...shellSteps("c1", "gh pr checks 665", "all checks green", true),
    ];
    const state = makeState(steps, { maxOutputTokensRecoveryCount: 1 });
    const next = await Effect.runPromise(
      recoverThinkingRunaway(state, 5000, 2000, "max-tokens").pipe(Effect.provide(EventBusLive)),
    );
    expect(next.status).toBe("failed");
    expect(next.output).not.toBeNull();
    expect(next.output ?? "").toContain("PR #665: Wave A approval posture");
    expect(next.output ?? "").toContain("all checks green");
    expect(unfinishedEvidence(next)).toHaveLength(2);
  });

  it("01MBA5KKET pin: stall_deliverable delivers substantive (>100 char) tool-backed report cleanly instead of rejecting with RAW_ONLY loop", async () => {
    const report =
      "## Executive Summary\n\nBased on the gathered repository and workflow checks, PR #665 (Wave A approval posture) has all required CI and typecheck checks passing cleanly. No blockers remain for integration and no further tool calls are needed.";
    const steps: ReasoningStep[] = [
      ...shellSteps("c0", "gh pr list --state open", "PR #665: Wave A approval posture (passing)", true),
      makeStep("observation", '[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]', {
        storedKey: "_tool_result_1",
        observationResult: {
          toolName: "shell-execute",
          callId: "c1",
          success: true,
          displayText: "ci: pass, typecheck: pass",
        },
      }),
      makeStep("thought", report),
      // Trailing system guard observation must not invalidate hasVerifiedStallEvidence
      makeStep("observation", "system advisory check", {
        observationResult: { toolName: "system", success: true, displayText: "system advisory check" },
      }),
    ];
    const state = makeState(steps);
    const rawDeliverable = harnessSynthesisDeliverable([
      {
        _validated: "tool-success",
        toolName: "shell-execute",
        callId: "c0",
        content: "PR #665: Wave A approval posture (passing)",
        invariant: { success: true, toolInState: true },
      },
    ]);

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        proposal: {
          proposedBy: "stall_deliverable",
          kind: "soft",
          reason: "harness_deliverable",
          deliverable: rawDeliverable,
          extraMeta: { terminalSite: "stall-deliverable" },
        },
        input: INPUT,
        maxIterations: 25,
        taskId: "01MBA5KKET-pin",
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(disposition.decision).toBe("accept");
    expect(disposition.state.status).toBe("done");
    expect(disposition.state.output).toBe(report);
    expect(disposition.state.output ?? "").not.toContain("Unfinished:");
    expect(disposition.state.meta.terminatedBy).toBe("harness_synthesis");
    expect(hasVerifiedStallEvidence(steps, false)).toBe(true);
  });

  it("01MBA5KKET strict contract pin: stall_deliverable still blocks when requiredTools or declared file deliverable is unmet", async () => {
    const report =
      "## Executive Summary\n\nI gathered the PR status and workflow results and summarized them above, but I have not yet written the required output file.";
    const steps: ReasoningStep[] = [
      ...shellSteps("c0", "gh pr list --state open", "PR #665: Wave A approval posture", true),
      makeStep("thought", report),
    ];
    const stateWithFileContract = makeState(steps, {
      meta: { maxIterations: 25, postConditions: [artifactProduced("./summary.md")] },
    });
    const rawDeliverable = harnessSynthesisDeliverable([
      {
        _validated: "tool-success",
        toolName: "shell-execute",
        callId: "c0",
        content: "PR #665: Wave A approval posture",
        invariant: { success: true, toolInState: true },
      },
    ]);

    const fileDisposition = await Effect.runPromise(
      proposeExit({
        state: stateWithFileContract,
        proposal: {
          proposedBy: "stall_deliverable",
          kind: "soft",
          reason: "harness_deliverable",
          deliverable: rawDeliverable,
          extraMeta: { terminalSite: "stall-deliverable" },
        },
        input: INPUT,
        maxIterations: 25,
        taskId: "01MBA5KKET-strict-file",
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(fileDisposition.decision).toBe("deny-once");

    const reqToolDisposition = await Effect.runPromise(
      proposeExit({
        state: makeState(steps),
        proposal: {
          proposedBy: "stall_deliverable",
          kind: "soft",
          reason: "harness_deliverable",
          deliverable: rawDeliverable,
          extraMeta: { terminalSite: "stall-deliverable" },
        },
        input: { ...INPUT, requiredTools: ["file-write"] },
        maxIterations: 25,
        taskId: "01MBA5KKET-strict-reqtool",
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(reqToolDisposition.decision).toBe("deny-once");
  });
});
