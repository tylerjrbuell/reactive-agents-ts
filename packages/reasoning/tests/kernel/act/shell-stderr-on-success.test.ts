// Run: bun test packages/reasoning/tests/kernel/act/shell-stderr-on-success.test.ts --timeout 15000
//
// A shell-execute result that exits 0 with some stdout dropped stderr and the
// exit code. `bun test` prints its banner on stdout and its results on stderr,
// so after a passing run the model saw only "bun test v1.3.10" and could not
// confirm the pass (found while building the H3 rw-7b task: run tests, fix,
// re-run). The observation is now the shared contract text
// (`renderShellResult`, @reactive-agents/core): stderr and the exit code
// whenever stderr is non-empty, the exit code on every non-zero exit, stdout
// alone on a clean exit 0. Compression keeps the stderr section and the exit
// code, so Cortex can read both back.
//
// RED-ON-CUT: in tool-execution.ts normalizeObservation, return stdout alone
// when there is any, and the act-path test fails (the model-visible tool
// message lacks "3 pass" and "[exit code 0]").
import { describe, it, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { HarnessPipeline, RegistrationHarness, renderShellResult } from "@reactive-agents/core";
import { LLMService, TestLLMServiceLayer, type CompletionRequest } from "@reactive-agents/llm-provider";
import { resolveScratchpadValue, TextParseDriver, withFileRoot, type ToolCallSpec } from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { executeNativeToolCall, executeToolCall } from "../../../src/kernel/capabilities/act/tool-execution.js";
import {
  buildEvidenceCorpusFromSteps,
  detectContradictedTestClaim,
} from "../../../src/kernel/capabilities/verify/evidence-grounding.js";
import { collectValidatedObservations } from "../../../src/kernel/loop/runner-helpers/deliverable.js";
import { sanitizeToolOutput } from "../../../src/strategies/planning/plan-text.js";
import {
  initialKernelState,
  noopHooks,
  type EventBusInstance,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { buildKernelHooks } from "../../../src/kernel/state/kernel-hooks.js";
import { executedToolResults } from "../../../src/kernel/ledger/run-ledger.js";
import { makeKernelInput } from "../../../src/testing/kernel-fixtures.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";

const BANNER = "bun test v1.3.10 (abc123)\n";
const RESULTS = "\nsum.test.ts:\n(pass) sum > adds [0.40ms]\n\n 3 pass\n 0 fail\n 3 expect() calls\nRan 3 tests across 1 file. [12.00ms]\n";

function shellTools(result: Record<string, unknown>): ToolServiceInstance {
  return {
    execute: () => Effect.succeed({ success: true, result }),
    getTool: () => Effect.succeed({ parameters: [{ name: "command", type: "string", required: true }] }),
    listTools: () => Effect.succeed([]),
  };
}

const shellResult = (stdout: string, stderr: string, exitCode: number) => ({
  executed: true,
  output: stdout,
  stderr,
  exitCode,
  truncated: false,
  stderrTruncated: false,
});

const observe = (result: Record<string, unknown>) =>
  Effect.runPromise(
    executeNativeToolCall(
      shellTools(result),
      { id: "c1", name: "shell-execute", arguments: { command: "bun test" } },
      "agent",
      "session",
    ),
  );

describe("shell-execute observation keeps stderr on success", () => {
  it("exit 0 with stdout and stderr: the pass summary and exit code reach the observation", async () => {
    const { content } = await observe(shellResult(BANNER, RESULTS, 0));
    expect(content).toContain("bun test v1.3.10");
    expect(content).toContain("3 pass");
    expect(content).toContain("[exit code 0]");
  });

  it("exit 0 with empty stderr: the observation is stdout alone (no growth)", async () => {
    const { content } = await observe(shellResult("hello\n", "", 0));
    expect(content).toBe("hello\n");
  });

  it("non-zero exit with stderr: stderr and the exit code are shown", async () => {
    const { content } = await observe(shellResult(BANNER, "1 fail\n", 1));
    expect(content).toContain("[stderr]\n1 fail");
    expect(content).toContain("[exit code 1]");
  });

  it("non-zero exit with empty stderr: stdout and the exit code are shown", async () => {
    const { content } = await observe(shellResult("2 files differ\n", "", 1));
    expect(content).toBe("2 files differ\n\n\n[exit code 1]");
  });

  it("stderr only: stderr and the exit code are shown", async () => {
    const { content } = await observe(shellResult("", RESULTS, 0));
    expect(content).toContain("3 pass");
    expect(content).toContain("[exit code 0]");
  });

  it("the untruncated fullStderr is preferred over the capped stderr", async () => {
    const { content } = await observe({ ...shellResult(BANNER, "cap", 0), fullStderr: RESULTS, stderrTruncated: true });
    expect(content).toContain("3 pass");
  });

  it("no exit code (a refusal, a background start): the payload is shown as it is", async () => {
    const refusal = { executed: false, error: "rm is blocked" };
    expect((await observe(refusal)).content).toBe(JSON.stringify(refusal));
    const started = { processId: "p1", pid: 7, status: "running", message: "Running in background" };
    expect((await observe(started)).content).toBe(JSON.stringify(started));
  });

  it("an exit code without an output field: the payload is shown, never \"(no output)\"", async () => {
    const other = { exitCode: 0, stdout: "hi" };
    expect((await observe(other)).content).toBe(JSON.stringify(other));
  });
});

// ── the shared text contract (core renderShellResult) ─────────────────────────

interface ShellCase {
  readonly name: string;
  readonly result: Record<string, unknown>;
  readonly text: string;
}
const CASES = (
  JSON.parse(
    readFileSync(join(import.meta.dir, "../../../../core/tests/fixtures/shell-result-cases.json"), "utf8"),
  ) as { readonly cases: readonly ShellCase[] }
).cases;

describe("shell-execute observation is the contract text", () => {
  it("the fixture has cases", () => expect(CASES.length).toBeGreaterThan(0));
  for (const c of CASES) {
    it(c.name, async () => {
      expect((await observe(c.result)).content).toBe(c.text);
      // A tool that returns its result as a JSON string reads the same.
      const asString = await Effect.runPromise(
        executeNativeToolCall(
          { ...shellTools({}), execute: () => Effect.succeed({ success: true, result: JSON.stringify(c.result) }) },
          { id: "c1", name: "shell-execute", arguments: {} },
          "agent",
          "session",
        ),
      );
      expect(asString.content).toBe(c.text);
    });
  }
});

// ── compression keeps the stderr section and the exit code ────────────────────
//
// RED-ON-CUT: in tool-execution.ts, apply `compressed.finish` before the
// "[preview only; ...]" line instead of after it, or drop the
// `compressShellObservation` branch in delegation-result.ts: every case fails.

const LONG_OUT = Array.from({ length: 400 }, (_, i) => `out line ${i} ${"x".repeat(i % 90)}`).join("\n");
const LONG_ERR = `first error\n${Array.from({ length: 1800 }, (_, i) => `err line ${i}`).join("\n")}\nlast error\n`;
const NOTE = "Command timed out after 30000ms and was killed; output is partial. The exit code reflects the kill, not the command.";

/** The fixture's parserRule: work from the end, the last marker wins. */
function parseByRule(text: string): { exitCode?: number; stdout: string; stderr?: string; note?: string } {
  const tag = /\n\n\[exit code (-?\d+)\]$/.exec(text);
  if (tag === null) return { stdout: text };
  let rest = text.slice(0, tag.index);
  const take = (marker: string, before?: string): string | undefined => {
    const at = rest.startsWith(marker) && rest.lastIndexOf(`\n\n${marker}`) < 0 ? 0 : rest.lastIndexOf(`\n\n${marker}`);
    if (at < 0 || (before !== undefined && rest.lastIndexOf(before) > at)) return undefined;
    const body = rest.slice(at + marker.length + (at === 0 ? 0 : 2));
    rest = rest.slice(0, at);
    return body;
  };
  const note = take("[note]\n", "\n\n[stderr]\n");
  const stderr = take("[stderr]\n");
  return { exitCode: Number(tag[1]), stdout: rest, ...(stderr !== undefined ? { stderr } : {}), ...(note !== undefined ? { note } : {}) };
}

describe("a compressed shell-execute observation still parses", () => {
  const cases = [
    { name: "long stdout, short stderr", result: shellResult(LONG_OUT, "warning: slow\n", 1), errHas: ["warning: slow\n"], outHas: ["out line 0"] },
    { name: "short stdout, long stderr", result: shellResult(BANNER, LONG_ERR, 1), errHas: ["first error", "last error"], outHas: ["bun test v1.3.10"] },
    { name: "long stdout and stderr, exit 0", result: shellResult(LONG_OUT, LONG_ERR, 0), errHas: ["first error", "last error"], outHas: ["out line 0"] },
    { name: "long stderr only", result: shellResult("", LONG_ERR, 127), errHas: ["first error", "last error"], outHas: [] },
    { name: "long stdout only, non-zero exit", result: shellResult(LONG_OUT, "", 2), errHas: undefined, outHas: ["out line 0"] },
    { name: "timeout with a note", result: { ...shellResult(LONG_OUT, LONG_ERR, 137), timedOut: true, note: NOTE }, errHas: ["first error", "last error"], outHas: ["out line 0"], note: NOTE },
    { name: "banner before long stdout", result: shellResult(`======\n${LONG_OUT}`, LONG_ERR, 1), errHas: ["first error", "last error"], outHas: ["out line 0"] },
  ] as const;

  for (const tier of ["local", "mid", "large", "frontier"] as const) {
    for (const recall of [true, false]) {
      for (const c of cases) {
        it(`${tier}, recall ${recall ? "exposed" : "hidden"}: ${c.name}`, async () => {
          const profile = CONTEXT_PROFILES[tier];
          const budget = profile.toolResultMaxChars ?? 800;
          const scratchpad = new Map<string, string>();
          const whole = await observe(c.result);
          const got = await Effect.runPromise(
            executeNativeToolCall(
              shellTools(c.result),
              { id: "c1", name: "shell-execute", arguments: { command: "x" } },
              "agent",
              "session",
              {
                profile,
                scratchpad,
                compression: { budget, previewItems: profile.toolResultPreviewItems ?? 5, autoStore: true, codeTransform: true },
                exposedToolNames: new Set(recall ? ["shell-execute", "recall"] : ["shell-execute"]),
              },
            ),
          );
          const parsed = parseByRule(got.content);
          expect(parsed.exitCode).toBe(c.result.exitCode);
          if (c.errHas === undefined) expect(parsed.stderr).toBeUndefined();
          else for (const s of c.errHas) expect(parsed.stderr).toContain(s);
          for (const s of c.outHas) expect(parsed.stdout).toContain(s);
          expect(parsed.note).toBe("note" in c ? c.note : undefined);
          // One way to the rest, in the stdout part, and the whole text stored.
          expect(parsed.stdout).toContain("[shell-execute result — compressed preview]");
          expect(parsed.stdout).toContain(`full result stored as "${got.storedKey}"`);
          expect(new RegExp(`recall\\((?:\\{"key"\\s*:\\s*)?"${got.storedKey}"`).test(parsed.stdout)).toBe(recall);
          expect(resolveScratchpadValue(scratchpad.get(got.storedKey!)!)).toBe(whole.content);
          // Over budget, local and mid tiers swap the text for extracted facts.
          expect(got.content.length).toBeLessThanOrEqual(budget);
        });
      }
    }
  }

  it("the text-parse path keeps them too", async () => {
    const got = await Effect.runPromise(
      executeToolCall(
        Option.some(shellTools(shellResult(LONG_OUT, LONG_ERR, 1))),
        { tool: "shell-execute", input: '{"command":"x"}' },
        { compression: { budget: 1200, previewItems: 5, autoStore: true }, scratchpad: new Map() },
      ),
    );
    const parsed = parseByRule(got.content);
    expect(parsed.exitCode).toBe(1);
    expect(parsed.stderr).toContain("last error");
  });

  it("long stdout alone with exit 0 keeps the ordinary preview (no tag)", async () => {
    const rows = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `row ${i}` })));
    const got = await Effect.runPromise(
      executeNativeToolCall(shellTools(shellResult(rows, "", 0)), { id: "c1", name: "shell-execute", arguments: {} }, "a", "s", {
        scratchpad: new Map(),
        compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
      }),
    );
    expect(got.content).toContain("Type: Array(200)");
    expect(parseByRule(got.content).exitCode).toBeUndefined();
  });
});

// ── plan steps: a step result is data for later steps ─────────────────────────

describe("sanitizeToolOutput for a shell plan step", () => {
  const sanitize = (r: Record<string, unknown>) => sanitizeToolOutput("shell-execute", JSON.stringify(r), {});

  it("stdout stays alone: a later step may write it to a file", () => {
    expect(sanitize(shellResult("a,b\n", "curl progress\n", 0))).toBe("a,b\n");
    expect(sanitize(shellResult("1c1\n", "", 1))).toBe("1c1\n");
  });

  it("stdout that is JSON with an exitCode field reaches the step result unchanged", async () => {
    const stdout = '{"exitCode":1,"failures":["a"]}';
    const got = await Effect.runPromise(
      executeNativeToolCall(shellTools(shellResult(stdout, "", 0)), { id: "c1", name: "shell-execute", arguments: {} }, "a", "s", {
        preprocess: (raw) => sanitizeToolOutput("shell-execute", raw, {}),
      }),
    );
    expect(got.content).toBe(stdout);
    expect(got.fullContent).toBe(stdout);
  });

  it("no stdout: the contract text", () => {
    for (const c of CASES.filter((x) => String(x.result.fullOutput ?? x.result.output).trim() === "")) {
      expect(sanitize(c.result)).toBe(c.text);
    }
  });
});

// ── through the real act path (scripted test provider) ────────────────────────

function context(result: Record<string, unknown> = shellResult(BANNER, RESULTS, 0)): KernelContext {
  const profile = CONTEXT_PROFILES["mid"];
  return {
    input: {
      ...makeKernelInput({ task: "Run the tests with bun test and report whether they pass.", requiredTools: [], requiredToolQuantities: {} }),
      availableToolSchemas: [{ name: "shell-execute", description: "run a shell command", parameters: [] }],
      harnessPipeline: new HarnessPipeline(new RegistrationHarness()._collected),
    } as KernelContext["input"],
    profile,
    compression: { budget: profile.toolResultMaxChars ?? 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: Option.some(shellTools(result)),
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
}

function stateWith(pending: readonly ToolCallSpec[]): KernelState {
  const thought = { id: "t-1" as StepId, type: "thought" as const, content: "run the tests", timestamp: new Date() };
  return {
    ...initialKernelState({ maxIterations: 6, strategy: "react-kernel", kernelType: "react", taskId: "shell-stderr" }),
    status: "acting",
    steps: [thought],
    meta: { pendingNativeToolCalls: [...pending], lastThought: "run the tests", lastThinking: null },
  };
}

/** The tool message and the observation step (what a UI reads) after one act round. */
async function act(ctx: KernelContext): Promise<{ readonly message: string; readonly step: string }> {
  const call: ToolCallSpec = { id: "c1", name: "shell-execute", arguments: { command: "bun test" } };
  const next = await Effect.runPromise(handleActing(stateWith([call]), ctx).pipe(Effect.provide(TestLLMServiceLayer())));
  const toolMessage = next.messages.find((m) => m.role === "tool_result" && m.toolCallId === "c1");
  expect(toolMessage).toBeDefined();
  const content = toolMessage!.content;
  return {
    message: typeof content === "string" ? content : JSON.stringify(content),
    step: next.steps.find((s) => s.type === "observation" && s.metadata?.toolCallId === "c1")?.content ?? "",
  };
}

/** The steps after one act round: what the evidence checks read. */
const actSteps = async (ctx: KernelContext): Promise<KernelState["steps"]> => {
  const call: ToolCallSpec = { id: "c1", name: "shell-execute", arguments: { command: "bun test" } };
  return (await Effect.runPromise(handleActing(stateWith([call]), ctx).pipe(Effect.provide(TestLLMServiceLayer())))).steps;
};

describe("act path: the model-visible tool message after a passing bun test", () => {
  it("carries the pass summary and exit code 0", async () => {
    const { message } = await act(context());
    expect(message).toContain("3 pass");
    expect(message).toContain("[exit code 0]");
  });

  // The test-claim check read this result as JSON before it was rendered as text.
  // RED-ON-CUT: drop NO_OUTPUT_NONZERO_EXIT_RE in evidence-grounding.ts.
  describe("'all tests passed' against the evidence of a shell call", () => {
    const flagged = async (...results: readonly Record<string, unknown>[]): Promise<boolean> => {
      const steps = [];
      for (const r of results) steps.push(...(await actSteps(context(r))));
      return !detectContradictedTestClaim("All tests passed.", buildEvidenceCorpusFromSteps(steps)).ok;
    };

    it("no output and a non-zero exit: flagged, also after a timeout and between other results", async () => {
      expect(await flagged(shellResult("", "", 1))).toBe(true);
      expect(await flagged({ ...shellResult("", "", 137), timedOut: true, note: NOTE })).toBe(true);
      expect(await flagged(shellResult("a\n", "", 0), shellResult("", "", 1), shellResult("b\n", "", 0))).toBe(true);
    });

    it("a plan step's record of that result: flagged", () => {
      const text = renderShellResult({ output: "", stderr: "", exitCode: 1, truncated: false });
      expect(detectContradictedTestClaim("All tests passed.", `[EXEC s1] ✓ ${text}`).ok).toBe(false);
    });

    it("no output and exit 0: not flagged, also when a later call with output fails", async () => {
      expect(await flagged(shellResult("", "", 0))).toBe(false);
      expect(await flagged({ ...shellResult("", "", 0), note: NOTE }, shellResult("1 fail\n", "", 1))).toBe(false);
    });

    it("output and a non-zero exit: not flagged (the check cannot tell which run was last)", async () => {
      expect(await flagged(shellResult("1 fail\n", "", 1))).toBe(false);
      expect(await flagged(shellResult("", "1 fail\n", 1))).toBe(false);
      expect(await flagged(shellResult(BANNER, "1 fail\n", 1))).toBe(false);
    });
  });

  // The mid tier extracts facts from an observation over the budget; that text has no exit code.
  it("a long failing run keeps its stderr section and exit code", async () => {
    const { message, step } = await act(context(shellResult(LONG_OUT, LONG_ERR, 1)));
    for (const text of [message, step]) {
      const parsed = parseByRule(text);
      expect(parsed.exitCode).toBe(1);
      expect(parsed.stderr).toContain("first error");
      expect(parsed.stderr).toContain("last error");
    }
  });
});

describe("a large observation spills under the ambient file root", () => {
  it("executeNativeToolCall writes >16 KB under currentFileRoot and names the relative path", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "kernel-spill-"));
    try {
      const bigPayload = Array.from({ length: 1200 }, (_, i) => `row-${i}: ${"x".repeat(20)}`).join("\n");
      expect(Buffer.byteLength(bigPayload, "utf8")).toBeGreaterThan(16 * 1024);
      const sessionId = "spill-session";
      const toolService = { execute: () => Effect.succeed({ result: bigPayload, success: true }) } as never;

      const result = await withFileRoot(tmpRoot, () =>
        Effect.runPromise(
          executeNativeToolCall(
            toolService,
            { id: "tc-spill-1", name: "file-read", arguments: { path: "big.log" } },
            "agent-1",
            sessionId,
            {
              compression: { budget: 800, previewItems: 5 },
              scratchpad: new Map<string, string>(),
              exposedToolNames: new Set(["file-read", "recall"]),
            },
          ),
        ),
      );

      expect(result.storedKey).toBe("_tool_result_1");
      const rel = `.rax/runs/${sessionId}/obs/_tool_result_1.txt`;
      expect(existsSync(join(tmpRoot, rel))).toBe(true);
      expect(readFileSync(join(tmpRoot, rel), "utf8")).toBe(bigPayload);
      expect(result.content).toContain(rel);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 15000);
});

// ── Wave 7b: default-off extractObservationFacts + shell failure honesty ──────

function capturingLLMLayer(captured: CompletionRequest[]): Layer.Layer<LLMService> {
  const unused = (method: string) =>
    Effect.die(new Error(`LLMService.${method} is not used in shell-stderr-on-success tests`));
  return Layer.succeed(LLMService, {
    complete: (req) => {
      captured.push(req);
      return Effect.succeed({
        content: "- commit 01\n- commit 02",
        stopReason: "end_turn" as const,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 },
        model: "test",
      });
    },
    stream: () => unused("stream"),
    completeStructured: () => unused("completeStructured"),
    embed: () => unused("embed"),
    countTokens: () => Effect.succeed(0),
    getModelConfig: () => unused("getModelConfig"),
    getStructuredOutputCapabilities: () => unused("getStructuredOutputCapabilities"),
    capabilities: () => unused("capabilities"),
  });
}

describe("Wave 7b: extractObservationFacts is opt-in only across local/mid tiers", () => {
  // 25 git-log commit lines totaling >2000 chars (and >16 KB when padded for spill).
  const COMMIT_LOG = Array.from(
    { length: 25 },
    (_, i) => `a1b2c${String(i).padStart(2, "0")} 2026-12-31 feat(kernel): commit message number ${i + 1} with detail ${"x".repeat(640)}`,
  ).join("\n");

  for (const tier of ["local", "mid"] as const) {
    for (const obsMode of [undefined, "auto"] as const) {
      it(`${tier} tier with observationSummary=${String(obsMode)} makes 0 extract LLM calls on >2000-char shell output and preserves commit lines + spill ref`, async () => {
        const tmpRoot = mkdtempSync(join(tmpdir(), "kernel-w7b-extract-"));
        const captured: CompletionRequest[] = [];
        try {
          const profile = CONTEXT_PROFILES[tier];
          const sessionId = `w7b-${tier}-${String(obsMode)}`;
          const ctx: KernelContext = {
            input: {
              ...makeKernelInput({
                task: "List the last 25 commits.",
                requiredTools: [],
                requiredToolQuantities: {},
                sessionId,
                ...(obsMode !== undefined ? { observationSummary: obsMode } : {}),
              }),
              availableToolSchemas: [{ name: "shell-execute", description: "run a shell command", parameters: [] }],
              harnessPipeline: new HarnessPipeline(new RegistrationHarness()._collected),
            } as KernelContext["input"],
            profile,
            compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
            toolService: Option.some(shellTools(shellResult(COMMIT_LOG, "", 0))),
            hooks: noopHooks,
            toolCallingDriver: new TextParseDriver(),
          };
          const call: ToolCallSpec = { id: "c-log", name: "shell-execute", arguments: { command: "git log -n 25" } };

          const next = await withFileRoot(tmpRoot, () =>
            Effect.runPromise(handleActing(stateWith([call]), ctx).pipe(Effect.provide(capturingLLMLayer(captured)))),
          );

          expect(captured).toHaveLength(0);
          const toolMsg = next.messages.find((m) => m.role === "tool_result" && m.toolCallId === "c-log");
          expect(toolMsg).toBeDefined();
          const content = typeof toolMsg!.content === "string" ? toolMsg!.content : JSON.stringify(toolMsg!.content);
          expect(content).toContain("feat(kernel): commit message number 1");
          expect(content).toMatch(new RegExp(`\\.rax/runs/${sessionId}/obs/_tool_result_\\d+\\.txt`));
          expect(content).not.toContain("result — key facts");
        } finally {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }, 15000);
    }
  }

  it("explicit observationSummary: true still invokes extractObservationFacts with W6b-B context threading", async () => {
    const captured: CompletionRequest[] = [];
    const profile = CONTEXT_PROFILES["local"];
    const shortCommits = Array.from(
      { length: 25 },
      (_, i) => `a1b2c${String(i).padStart(2, "0")} 2026-12-31 feat(kernel): commit ${i + 1} ${"y".repeat(80)}`,
    ).join("\n");
    const ctx: KernelContext = {
      input: {
        ...makeKernelInput({
          task: "List the last 25 commits.",
          requiredTools: [],
          requiredToolQuantities: {},
          observationSummary: true,
        }),
        availableToolSchemas: [{ name: "shell-execute", description: "run a shell command", parameters: [] }],
        harnessPipeline: new HarnessPipeline(new RegistrationHarness()._collected),
      } as KernelContext["input"],
      profile,
      compression: { budget: 100, previewItems: 5, autoStore: false, codeTransform: true },
      toolService: Option.some(shellTools(shellResult(shortCommits, "", 0))),
      hooks: noopHooks,
      toolCallingDriver: new TextParseDriver(),
    };
    const call: ToolCallSpec = { id: "c-optin", name: "shell-execute", arguments: { command: "git log -n 25" } };
    const startState: KernelState = {
      ...stateWith([call]),
      iteration: 3,
      meta: {
        ...stateWith([call]).meta,
        lastSystemPrompt: "Kernel opt-in system prompt",
      },
    };

    const next = await Effect.runPromise(
      handleActing(startState, ctx).pipe(Effect.provide(capturingLLMLayer(captured))),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.systemPrompt).toBe("Kernel opt-in system prompt");
    expect(captured[0]?.traceContext).toEqual({ taskId: "shell-stderr", iteration: 3 });
    const obsStep = next.steps.find((s) => s.type === "observation" && s.metadata?.toolCallId === "c-optin");
    expect(obsStep?.content).toContain("[shell-execute result — key facts]");
  });
});

describe("Wave 7b: non-zero shell-execute result with success: false surfaces honestly", () => {
  const jqExit5 = {
    executed: true,
    output: "",
    stderr: 'jq: error (at <stdin>:1): Cannot index string with string "foo"\n',
    exitCode: 5,
    truncated: false,
    stderrTruncated: false,
    success: false,
  };

  const exit1StderrOnly = {
    executed: true,
    output: "",
    stderr: "fatal: not a git repository\n",
    exitCode: 1,
    truncated: false,
    stderrTruncated: false,
    success: false,
  };

  it("executeNativeToolCall and executeToolCall return success: false when shell payload carries success: false", async () => {
    for (const payload of [jqExit5, exit1StderrOnly]) {
      const nativeRes = await observe(payload);
      expect(nativeRes.success).toBe(false);
      expect(nativeRes.content).toContain(`[exit code ${payload.exitCode}]`);

      const textRes = await Effect.runPromise(
        executeToolCall(
          Option.some(shellTools(payload)),
          { tool: "shell-execute", input: '{"command":"jq .foo"}' },
          {},
        ),
      );
      expect(textRes.observationResult.success).toBe(false);
    }
  });

  it("jq exit 5 stderr-only sets ToolCallCompleted success: false, ledger success: false, okToolCalls === 0, and suppresses actReminder", async () => {
    const toolEvents: Array<{ readonly _tag: string; readonly success?: boolean; readonly callId?: string }> = [];
    const bus: EventBusInstance = {
      publish: (event) =>
        Effect.sync(() => {
          const ev = event as { readonly _tag?: string; readonly success?: boolean; readonly callId?: string };
          if (ev._tag === "ToolCallCompleted") {
            toolEvents.push({ _tag: ev._tag, success: ev.success, callId: ev.callId });
          }
        }),
    };
    const ctx: KernelContext = {
      ...context(jqExit5),
      hooks: buildKernelHooks(Option.some(bus), "agent-w7b"),
    };
    const call: ToolCallSpec = { id: "c-jq5", name: "shell-execute", arguments: { command: "jq .foo" } };

    const next = await Effect.runPromise(
      handleActing(stateWith([call]), ctx).pipe(Effect.provide(TestLLMServiceLayer())),
    );

    expect(toolEvents).toEqual([{ _tag: "ToolCallCompleted", success: false, callId: "c-jq5" }]);
    const ledgerResults = executedToolResults(next.ledger);
    expect(ledgerResults).toHaveLength(1);
    expect(ledgerResults[0]?.success).toBe(false);
    expect(collectValidatedObservations(next)).toHaveLength(0);
    expect(next.pendingGuidance?.actReminder).toBeUndefined();
    expect(next.meta.completionNudgeSent).not.toBe(true);
  });
});
