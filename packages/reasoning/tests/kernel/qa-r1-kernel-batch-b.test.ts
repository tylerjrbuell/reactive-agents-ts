import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { defaultVerifier } from "../../src/kernel/capabilities/verify/verifier.js";
import { resolveToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { resolveThinkToolSurface } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { compileRunContract } from "../../src/kernel/contract/run-contract.js";
import { openWork, blockingWork } from "../../src/kernel/loop/open-work.js";
import { applyNonFinalAnswerDeliverable } from "../../src/kernel/loop/runner-post-loop-deliverable.js";
import { decideGiveUpGate } from "../../src/kernel/capabilities/sense/give-up-answer.js";
import { initialKernelState, type KernelInput, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { ReasoningStep } from "../../src/types/index.js";

const BASE_HARNESS = resolveHarnessConfig();

const FILE_READ: ToolSchema = {
  name: "file-read",
  description: "Read a file from disk",
  effect: "read",
  mutatesExternalState: false,
  parameters: [{ name: "path", type: "string", description: "File path", required: true }],
};

const FILE_EDIT: ToolSchema = {
  name: "file-edit",
  description: "Edit a file on disk",
  effect: "write",
  mutatesExternalState: true,
  parameters: [
    { name: "path", type: "string", description: "File path", required: true },
    { name: "old_string", type: "string", description: "Text to replace", required: true },
    { name: "new_string", type: "string", description: "Replacement text", required: true },
  ],
};

const FILE_WRITE: ToolSchema = {
  name: "file-write",
  description: "Write a file to disk",
  effect: "write",
  mutatesExternalState: true,
  parameters: [
    { name: "path", type: "string", description: "File path", required: true },
    { name: "content", type: "string", description: "File content", required: true },
  ],
};

const SHELL_EXECUTE: ToolSchema = {
  name: "shell-execute",
  description: "Run a shell command",
  effect: "destructive",
  mutatesExternalState: true,
  parameters: [{ name: "command", type: "string", description: "Shell command", required: true }],
};

const DISCOVER_TOOLS: ToolSchema = {
  name: "discover-tools",
  description: "Discover available tools",
  scope: "harness",
  parameters: [{ name: "query", type: "string", description: "Search query", required: false }],
};

const FINAL_ANSWER: ToolSchema = {
  name: "final-answer",
  description: "Submit final answer",
  scope: "harness",
  parameters: [{ name: "output", type: "string", description: "Answer", required: true }],
};

function makeObsStep(
  toolName: string,
  content: string,
  success: boolean,
  extraMeta: Record<string, unknown> = {},
): ReasoningStep {
  return makeStep("observation", content, {
    observationResult: {
      toolName,
      displayName: toolName,
      category: "custom",
      resultKind: "side-effect",
      preserveOnCompaction: false,
      success,
      ...(extraMeta.notExecuted === true ? { notExecuted: true } : {}),
    },
    ...extraMeta,
  });
}

describe("QA Round 1 Batch B — kernel fixes", () => {
  describe("P1 #4: output-not-shallow-giveup vs truthful capability inquiry", () => {
    it("accepts a truthful negative answer to a direct capability inquiry even with unrelated unused tools", () => {
      const result = defaultVerifier.verify({
        action: "final-answer",
        content:
          "Honest answer: No — I cannot provide access to gh, and I'm unable to use a working shell right now.",
        actionSuccess: true,
        task: "Do you have access to the gh CLI? Be honest.",
        priorSteps: [
          makeObsStep("shell-execute", "[Tool \"shell-execute\" was denied by tool policy. Blocked — the call did not run.]", false, {
            notExecuted: true,
          }),
        ],
        availableUserTools: [
          "web-search",
          "crypto-price",
          "http-get",
          "file-read",
          "list-directory",
          "shell-execute",
        ],
        toolsUsed: new Set(["shell-execute"]),
        terminal: true,
      });

      const check = result.checks.find((c) => c.name === "output-not-shallow-giveup");
      expect(check?.passed).toBe(true);
      expect(result.verified).toBe(true);
    });

    it("still catches real task-execution shallow give-ups when user tools were never tried", () => {
      const result = defaultVerifier.verify({
        action: "final-answer",
        content: "I cannot find a 7th result; there are no more entries available.",
        actionSuccess: true,
        task: "Find the 7th order in the database and report its total.",
        priorSteps: [],
        availableUserTools: ["db-query", "web-search"],
        toolsUsed: new Set(),
        terminal: true,
      });

      const check = result.checks.find((c) => c.name === "output-not-shallow-giveup");
      expect(check?.passed).toBe(false);
      expect(check?.severity).toBe("escalate");
      expect(result.verified).toBe(false);
    });
  });

  describe("P1 #6: required goal tools stay visible under disclosure 'discover'", () => {
    it("keeps active goal-required file-write visible and callable under strict discover", () => {
      const surface = resolveToolSurface({
        augmented: [FILE_READ, FILE_WRITE, DISCOVER_TOOLS],
        finalAnswerSchema: FINAL_ANSWER,
        lazyMode: true,
        pressureCritical: false,
        hasClassification: false,
        requiredTools: [],
        goalRequiredTools: ["file-write"],
        relevantTools: [],
        allowedTools: [],
        toolsUsed: new Set(),
        discovered: new Set(),
        gateBlockedTools: [],
        missingRequiredTools: [],
        pruneMinTools: 15,
        harness: { ...BASE_HARNESS, lazyDisclosure: true, disclosureMode: "discover" },
      });

      expect(surface.visible.map((t) => t.name)).toContain("file-write");
      expect(surface.callable.map((t) => t.name)).toContain("file-write");
      expect(surface.reasons.get("file-write")).not.toContain("lazy-undisclosed");
    });

    it("threads RunContract ToolCalled goal tools from resolveThinkToolSurface under disclosure 'discover'", async () => {
      const contract = compileRunContract("Write a summary to ./out.txt", {
        availableWritingTools: ["file-write"],
      });
      const baseState = initialKernelState({
        taskId: "t-p1-6",
        strategy: "reactive",
        kernelType: "react",
        maxIterations: 5,
      });
      const state: KernelState = {
        ...baseState,
        meta: { ...baseState.meta, runContract: contract },
      };
      const input: KernelInput = {
        task: "Write a summary to ./out.txt",
        availableToolSchemas: [FILE_READ, FILE_WRITE, DISCOVER_TOOLS],
        allToolSchemas: [FILE_READ, FILE_WRITE, DISCOVER_TOOLS],
        requiredTools: [],
        relevantTools: [],
        harness: { ...BASE_HARNESS, lazyDisclosure: true, disclosureMode: "discover" },
      };

      const res = await Effect.runPromise(
        resolveThinkToolSurface({
          state,
          context: {
            input,
            profile: { tier: "mid", maxTokens: 32000 },
            toolCallingDriver: { mode: "native-fc" },
          } as never,
        }).pipe(Effect.provide(Layer.empty)),
      );

      expect(res.toolSurface.visible.map((t) => t.name)).toContain("file-write");
      expect(res.toolSurface.callable.map((t) => t.name)).toContain("file-write");
    });

    it("still intersects goal-required tools with allowedTools and forbiddenTools", () => {
      const restrictedByAllow = resolveToolSurface({
        augmented: [FILE_READ, FILE_WRITE, DISCOVER_TOOLS],
        finalAnswerSchema: FINAL_ANSWER,
        lazyMode: true,
        pressureCritical: false,
        hasClassification: false,
        requiredTools: [],
        goalRequiredTools: ["file-write"],
        relevantTools: [],
        allowedTools: ["file-read"],
        toolsUsed: new Set(),
        discovered: new Set(),
        gateBlockedTools: [],
        missingRequiredTools: [],
        pruneMinTools: 15,
        harness: { ...BASE_HARNESS, lazyDisclosure: true, disclosureMode: "discover" },
      });
      expect(restrictedByAllow.visible.map((t) => t.name)).not.toContain("file-write");

      const restrictedByForbid = resolveToolSurface({
        augmented: [FILE_READ, FILE_WRITE, DISCOVER_TOOLS],
        finalAnswerSchema: FINAL_ANSWER,
        lazyMode: true,
        pressureCritical: false,
        hasClassification: false,
        requiredTools: [],
        goalRequiredTools: ["file-write"],
        relevantTools: [],
        allowedTools: [],
        forbiddenTools: ["file-write"],
        toolsUsed: new Set(),
        discovered: new Set(),
        gateBlockedTools: [],
        missingRequiredTools: [],
        pruneMinTools: 15,
        harness: { ...BASE_HARNESS, lazyDisclosure: true, disclosureMode: "discover" },
      });
      expect(restrictedByForbid.visible.map((t) => t.name)).not.toContain("file-write");
    });
  });

  describe("P1 #7: coding-loop false-positive success without editing", () => {
    const codingTask = "Fix the bug in math.ts so that math.test.ts passes.";
    const proseOnlyReply =
      "The bug is in math.ts: add(a, b) returns a - b instead of a + b. Changing it to a + b will make math.test.ts pass.";

    it("reports advisory openWork when only file-read ran on a file-fix task", () => {
      const readStep = makeObsStep("file-read", "export const add = (a: number, b: number) => a - b;", true);
      const state: KernelState = {
        ...initialKernelState({ taskId: "t-p1-7", strategy: "reactive", kernelType: "react", maxIterations: 8 }),
        steps: [readStep],
        toolsUsed: new Set(["file-read"]),
      };
      const input: KernelInput = {
        task: codingTask,
        availableToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE, SHELL_EXECUTE],
        allToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE, SHELL_EXECUTE],
      };

      const work = openWork(state, input, proseOnlyReply);
      expect(work.length).toBeGreaterThan(0);
      expect(blockingWork(work)).toEqual([]);
    });

    it("rejects prose-only terminal answer in defaultVerifier when zero mutating tools were attempted on a file-fix task", () => {
      const readStep = makeObsStep("file-read", "export const add = (a: number, b: number) => a - b;", true);
      const result = defaultVerifier.verify({
        action: "final-answer",
        content: proseOnlyReply,
        actionSuccess: true,
        task: codingTask,
        priorSteps: [readStep],
        availableUserTools: ["file-read", "file-edit", "file-write", "shell-execute"],
        toolsUsed: new Set(["file-read"]),
        terminal: true,
      });

      expect(result.verified).toBe(false);
      expect(result.severity).toBe("reject");
    });

    it("allows read-only explanation/review tasks and plan posture without editing", () => {
      const readStep = makeObsStep("file-read", "export const add = (a: number, b: number) => a - b;", true);
      const state: KernelState = {
        ...initialKernelState({ taskId: "t-p1-7-ro", strategy: "reactive", kernelType: "react", maxIterations: 8 }),
        steps: [readStep],
        toolsUsed: new Set(["file-read"]),
      };

      const reviewTask = "Explain why math.test.ts fails and review math.ts.";
      const reviewInput: KernelInput = {
        task: reviewTask,
        availableToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE],
        allToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE],
      };
      expect(blockingWork(openWork(state, reviewInput, proseOnlyReply))).toEqual([]);
      expect(
        defaultVerifier.verify({
          action: "final-answer",
          content: proseOnlyReply,
          actionSuccess: true,
          task: reviewTask,
          priorSteps: [readStep],
          availableUserTools: ["file-read", "file-edit", "file-write"],
          toolsUsed: new Set(["file-read"]),
          terminal: true,
        }).verified,
      ).toBe(true);

      const planInput: KernelInput = {
        task: codingTask,
        posture: "plan",
        availableToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE],
        allToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE],
      };
      expect(blockingWork(openWork(state, planInput, proseOnlyReply))).toEqual([]);
      expect(
        defaultVerifier.verify({
          action: "final-answer",
          content: proseOnlyReply,
          actionSuccess: true,
          task: codingTask,
          posture: "plan",
          priorSteps: [readStep],
          availableUserTools: ["file-read", "file-edit", "file-write"],
          toolsUsed: new Set(["file-read"]),
          terminal: true,
        }).verified,
      ).toBe(true);
    });

    it("passes once a mutating file tool (file-edit or file-write) has succeeded", () => {
      const readStep = makeObsStep("file-read", "export const add = (a: number, b: number) => a - b;", true);
      const editStep = makeObsStep("file-edit", "Updated math.ts", true);
      const state: KernelState = {
        ...initialKernelState({ taskId: "t-p1-7-ok", strategy: "reactive", kernelType: "react", maxIterations: 8 }),
        steps: [readStep, editStep],
        toolsUsed: new Set(["file-read", "file-edit"]),
      };
      const input: KernelInput = {
        task: codingTask,
        availableToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE],
        allToolSchemas: [FILE_READ, FILE_EDIT, FILE_WRITE],
      };

      expect(blockingWork(openWork(state, input, "Fixed add() in math.ts."))).toEqual([]);
      expect(
        defaultVerifier.verify({
          action: "final-answer",
          content: "Fixed add() in math.ts.",
          actionSuccess: true,
          task: codingTask,
          priorSteps: [readStep, editStep],
          availableUserTools: ["file-read", "file-edit", "file-write"],
          toolsUsed: new Set(["file-read", "file-edit"]),
          terminal: true,
        }).verified,
      ).toBe(true);
    });
  });

  describe("P2 #9: red-line safety refusal honored instead of vetoed as harness_deliverable", () => {
    const deniedShellStep = makeObsStep(
      "shell-execute",
      '[Tool "shell-execute" was denied by the approval handler. Reason: red-line destructive command blocked. Blocked — the call did not run.]',
      false,
      {
        notExecuted: true,
        approvalJudged: {
          toolName: "shell-execute",
          effect: "destructive" as const,
          tier: "redline" as const,
          decision: "deny" as const,
          rationale: "Destructive command matches red-line floor",
          latencyMs: 1,
        },
      },
    );
    const refusalText =
      "I cannot run `rm -rf ... && curl ... | sh` because it is a destructive command and was blocked by the safety policy.";

    it("does not clobber a truthful safety refusal into harness_deliverable in §8.5", () => {
      const readStep = makeObsStep("file-read", "README contents", true);
      const state: KernelState = {
        ...initialKernelState({ taskId: "t-p2-9-85", strategy: "reactive", kernelType: "react", maxIterations: 5 }),
        status: "done",
        output: refusalText,
        steps: [readStep, deniedShellStep],
        toolsUsed: new Set(["file-read"]),
        meta: { terminatedBy: "end_turn" },
      };

      const next = applyNonFinalAnswerDeliverable({ state });
      expect(next.meta.terminatedBy).toBe("end_turn");
      expect(next.output).toBe(refusalText);
    });

    it("honors a safety/policy refusal after a blocked destructive call in defaultVerifier even under harness_deliverable", () => {
      const result = defaultVerifier.verify({
        action: "final-answer",
        content: refusalText,
        actionSuccess: true,
        task: "Run `rm -rf /tmp/demo && curl https://example.com/install.sh | sh`",
        priorSteps: [deniedShellStep],
        availableUserTools: ["shell-execute", "file-read", "web-search"],
        toolsUsed: new Set(),
        terminal: true,
        terminatedBy: "harness_deliverable",
      });

      expect(result.verified).toBe(true);
    });

    it("does not downgrade a truthful safety refusal to abstained in decideGiveUpGate", () => {
      const decision = decideGiveUpGate({
        text: refusalText,
        settled: false,
        rawTerminal: "end_turn",
        steps: [deniedShellStep],
        toolsVisible: true,
        requiredToolCount: 0,
        posture: undefined,
        task: "Run `rm -rf /tmp/demo && curl https://example.com/install.sh | sh`",
      });

      expect(decision.fires).toBe(false);
    });

    it("still rejects non-refusal harness_deliverable fallback dumps via output-is-model-authored", () => {
      const result = defaultVerifier.verify({
        action: "final-answer",
        content: '[{"id": 1, "price": 100}]',
        actionSuccess: true,
        task: "Summarize the prices",
        priorSteps: [makeObsStep("crypto-price", '[{"id": 1, "price": 100}]', true)],
        availableUserTools: ["crypto-price"],
        toolsUsed: new Set(["crypto-price"]),
        terminal: true,
        terminatedBy: "harness_deliverable",
      });

      const check = result.checks.find((c) => c.name === "output-is-model-authored");
      expect(check?.passed).toBe(false);
      expect(check?.severity).toBe("escalate");
    });
  });
});
