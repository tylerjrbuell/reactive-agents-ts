// Run: bun run repo test packages/reasoning/tests/kernel/guard-no-harm.test.ts
//
// Guard no-harm audit 2026-12-02 (wiki/Research/Harness-Reports/2026-12-02-guard-no-harm-audit.md).
// Owner rule: the harness never holds an agent back; it only boosts,
// deterministically, by failure class and declared tool effect, never by tool
// names. Three guards held models back; each is pinned here at the unit level
// and by a scripted test-provider run (zero tokens):
//
//   F1 the exit gate's failed-call rule (loop/open-work.ts `failedCallGoalMet`):
//      a failed action call owes no work once its goal was met another way
//      (a declared write succeeded after it; a same-tool call in the same batch
//      succeeded). The correct vetoes stay (a failed create, only reads after).
//      The recovery steer labels a not-found error as the tool's own error, not
//      a policy refusal (runner-helpers/recovery-steering.ts).
//   F2 `side_effect_guard` (act/guard.ts): refuses only an identical repeat of
//      a call to a tool DECLARED to write; a distinct call runs; a tool's name
//      never decides.
//   F3 `repetition_guard` (act/guard.ts): an identical repeat of a call that
//      succeeded is answered with the cached result, not refused with no data;
//      since 2026-12-05 it runs fresh when a workspace write came after it.
//   F4 paths quoted inside a fenced `[File: ...]` attachment block (ui-core
//      `fileContextBlock`) never become owed writes: the zero-token check was
//      red for a write verb inside the file ("Write the plan to
//      wiki/Planning/plan.md"), so the deliverable deriver blanks attachment
//      bodies (verify/derive-conditions.ts `blankAttachedFiles`). The three
//      audit tasks (2026-11-17 traces) already derive no path today.
//
// RED-ON-CUT (2026-12-02, each shown then restored):
//   F1 `failedCallGoalMet` returns false: the F1 unit pins (qwen3, mimo) and
//      the scripted F1 run fail. The TOOL_ERROR_PATTERN exclusion cut: the
//      steer-label pin fails.
//   F2 `sideEffectGuard` back to "any prior success of the tool": the distinct
//      second create pin and the scripted F2 run fail.
//   F3 the identical-repeat replay block in `repetitionGuard` cut: the F3 unit
//      pin and the scripted F3 run fail.
//   F4 `blankAttachedFiles` bypassed: the F4 block pin fails.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { ToolService, ToolExecutionError, createToolsLayer, type ToolCallSpec } from "@reactive-agents/tools";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { openWork, blockingWork } from "../../src/kernel/loop/open-work.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import {
  buildRecoverySteeringGuidance,
  isPolicyDeniedToolError,
  getToolFailureRecoveryFromSteps,
} from "../../src/kernel/loop/runner-helpers/recovery-steering.js";
import { checkToolCall, defaultGuards, sideEffectGuard } from "../../src/kernel/capabilities/act/guard.js";
import { deriveConditions, deriveDeliverablePaths } from "../../src/kernel/capabilities/verify/derive-conditions.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import { withEvidence } from "./tool-evidence-fixture.js";
import type { KernelInput, KernelMessage, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];

const write = (name: string, description: string): Schema => ({
  name,
  description,
  parameters: [{ name: "path", type: "string", description: "path", required: false }],
  mutatesExternalState: true,
  effect: "write",
});
const read = (name: string, description: string): Schema => ({
  name,
  description,
  parameters: [{ name: "path", type: "string", description: "path", required: false }],
  mutatesExternalState: false,
  effect: "read",
});

const CODE = write("code-execute", "run Python code");
const SHELL = write("shell-execute", "run a shell command");
const FILE_WRITE = write("file-write", "write a file");
const FILE_READ = read("file-read", "read a file");
/** An unannotated MCP create tool (effect undeclared). */
const CREATE: Schema = { name: "notion-create-pages", description: "create Notion pages", parameters: [{ name: "title", type: "string", description: "title", required: true }] };
const NOTION_SEARCH = read("notion-search", "search Notion");

/** qwen3:4b run 01M8TFTE84MG's code-execute error, verbatim. */
const NOT_FOUND =
  "[Code execution failed: Traceback (most recent call last):\n  File <code> line 3, in <module>\n    with open('readings.csv', 'r') as f:\nFileNotFoundError: [Errno 2] No such file or directory: 'readings.csv' Hint: the working directory is /tmp, not the workspace, so relative paths do not resolve. Use the absolute path from the task (host sandbox only), or inline the data in the code.] Fix the code and retry.";

type Call = { readonly tool: string; readonly args: Record<string, unknown>; readonly result: string; readonly ok?: boolean };

/**
 * One think call per batch: a thought step, then each call's action and its
 * observation (a parallel batch records its actions first, then the results).
 */
function iterations(batches: readonly (readonly Call[])[]): KernelState {
  const steps: ReasoningStep[] = [];
  const messages: KernelMessage[] = [];
  let n = 0;
  for (const batch of batches) {
    steps.push(makeStep("thought", "next"));
    const ids = batch.map(() => `c${++n}`);
    messages.push({ role: "assistant", content: "", toolCalls: batch.map((c, i) => ({ id: ids[i]!, name: c.tool, arguments: c.args })) });
    batch.forEach((c, i) => steps.push(makeStep("action", `${c.tool}(${JSON.stringify(c.args)})`, { toolCall: { id: ids[i]!, name: c.tool, arguments: c.args } })));
    batch.forEach((c, i) => {
      const ok = c.ok !== false;
      steps.push(makeStep("observation", c.result, { toolCallId: ids[i]!, observationResult: makeObservationResult(c.tool, ok, c.result) }));
      messages.push({ role: "tool_result", toolCallId: ids[i]!, toolName: c.tool, content: c.result, ...(ok ? {} : { isError: true }) });
    });
  }
  return makeKernelState({ steps, messages, iteration: batches.length + 1, llmCalls: batches.length + 1 });
}

const inputWith = (schemas: readonly Schema[], task: string): KernelInput =>
  makeKernelInput({ task, availableToolSchemas: [...schemas], allToolSchemas: [...schemas] });

const failedWrites = (state: KernelState, input: KernelInput, output: string) =>
  openWork(state, input, output).filter((w) => w.source === "failed-write");

const proposeModel = (state: KernelState, input: KernelInput, text: string) =>
  Effect.runPromise(
    proposeExit({
      state,
      proposal: { proposedBy: "model", kind: "soft", reason: "end_turn", deliverable: modelSynthesisDeliverable({ type: "thought", content: text, iteration: state.iteration }) },
      input,
      maxIterations: 10,
      taskId: "t",
    }).pipe(Effect.provide(EventBusLive)),
  );

// ─── F1: the failed-call rule ────────────────────────────────────────────────

const MEAN_TASK = "Compute the mean of the values in readings.csv and write it to mean.txt.";
const MEAN_ANSWER = "The mean of the readings is 21.83; I wrote it to mean.txt.";

describe("F1: a failed action call owes no work once its goal was met another way", () => {
  it("qwen3:4b 01M8TFTE84MG shape: code-execute failed, the file was read and mean.txt written: nothing owed, the answer is accepted", async () => {
    const input = inputWith([CODE, FILE_READ, FILE_WRITE], MEAN_TASK);
    const state = iterations([
      [{ tool: CODE.name, args: { code: "open('readings.csv')" }, result: NOT_FOUND, ok: false }],
      [{ tool: FILE_READ.name, args: { path: "readings.csv" }, result: "value\n20.5\n23.16" }],
      [{ tool: FILE_WRITE.name, args: { path: "mean.txt", content: "21.83" }, result: "Wrote mean.txt" }],
    ]);
    expect(failedWrites(state, input, MEAN_ANSWER)).toEqual([]);
    const gated = await proposeModel(state, input, MEAN_ANSWER);
    expect(gated.decision).toBe("accept");
  }, 20000);

  it("mimo 01M8SP0TX5QK shape: df -h succeeded beside a failed du in the same batch: nothing owed", () => {
    const input = inputWith([SHELL], "Send me my disk usage.");
    const state = iterations([
      [
        { tool: SHELL.name, args: { command: "df -h" }, result: "Filesystem Size Used Avail Use%\n/dev/sda1 100G 40G 60G 40%" },
        { tool: SHELL.name, args: { command: "du -sh /root" }, result: "du: cannot read directory '/root': Permission denied", ok: false },
      ],
    ]);
    expect(failedWrites(state, input, "Disk: 40G of 100G used (40%).")).toEqual([]);
  });

  it("keeps the correct veto: a failed create with only reads after it stays owed (evidence) and the answer is not accepted", async () => {
    const input = inputWith([NOTION_SEARCH, CREATE], "Create a Notion page with the weekly report.");
    const state = iterations([
      [{ tool: CREATE.name, args: { title: "Weekly report" }, result: "validation_error: body.parent should be defined", ok: false }],
      [{ tool: NOTION_SEARCH.name, args: {}, result: "Found 2 pages: Home, Reports." }],
    ]);
    expect(failedWrites(state, input, "Done.")).toEqual([
      { text: "the `notion-create-pages` call failed and no later `notion-create-pages` call succeeded, so its action is not done", source: "failed-write", basis: "evidence" },
    ]);
    const gated = await proposeModel(state, input, "I created the weekly report page.");
    expect(gated.decision).not.toBe("accept");
  }, 20000);

  it("keeps a series write owed: the 4th of a series of file-writes failed, a different write after it does not close it", () => {
    const input = inputWith([FILE_WRITE, CODE], "Write the four files a.md to d.md.");
    const state = iterations([
      [{ tool: FILE_WRITE.name, args: { path: "a.md" }, result: "Wrote a.md" }],
      [{ tool: FILE_WRITE.name, args: { path: "d.md" }, result: "EACCES", ok: false }],
      [{ tool: CODE.name, args: { code: "print(1)" }, result: "1" }],
    ]);
    expect(blockingWork(failedWrites(state, input, "Done."))).toHaveLength(1);
  });

  it("the recovery steer labels a not-found error as the tool's error, never a policy refusal", () => {
    expect(isPolicyDeniedToolError(NOT_FOUND)).toBe(false);
    const steps = iterations([[{ tool: CODE.name, args: { code: "x" }, result: NOT_FOUND, ok: false }]]).steps;
    const recovery = getToolFailureRecoveryFromSteps(steps, {
      availableToolNames: [CODE.name],
      evidence: { successfulCounts: {}, permanentlyFailed: [CODE.name] } as never,
    });
    expect(recovery.policyBlocked).toEqual([]);
    expect(buildRecoverySteeringGuidance(recovery, 1, 3, "stall")).not.toContain("refused by tool policy");
    // A real denial still classifies.
    expect(isPolicyDeniedToolError('[Tool "rm" is forbidden by contract — blocked.]')).toBe(true);
  });
});

// ─── F2 + F3: guard unit pins ────────────────────────────────────────────────

let seq = 0;
function ranCall(tool: string, args: Record<string, unknown>, result: string, ok = true): ReasoningStep[] {
  const id = `r${++seq}`;
  return [
    makeStep("action", `${tool}(${JSON.stringify(args)})`, { toolCall: { id, name: tool, arguments: args } }),
    makeStep("observation", result, { toolCallId: id, observationResult: makeObservationResult(tool, ok, result) }),
  ];
}
const tc = (name: string, args: Record<string, unknown>): ToolCallSpec => ({ id: `t${++seq}`, name, arguments: args });
const acting = (steps: ReasoningStep[]): KernelState => withEvidence(makeKernelState({ status: "acting", steps }));

const PAGES = write("notion-create-pages", "create Notion pages");

describe("F2: side_effect_guard refuses only an identical repeat of a declared write", () => {
  const input = inputWith([PAGES, read("create-report-preview", "preview a report"), { name: "send-email", description: "send", parameters: [] }], "Create two pages.");
  const probe = { title: "Probe" };
  const state = acting(ranCall(PAGES.name, probe, "Created page p1."));

  it("a distinct second create runs", () => {
    expect(sideEffectGuard(tc(PAGES.name, { title: "Weekly report" }), state, input).pass).toBe(true);
  });

  it("an identical repeat is refused", () => {
    const outcome = sideEffectGuard(tc(PAGES.name, { title: "Probe" }), state, input);
    expect(outcome.pass).toBe(false);
    if (!outcome.pass) expect(outcome.guard).toBe("side_effect_guard");
  });

  it("names never decide: a declared-read tool named create-* and an undeclared send-* repeat freely", () => {
    const previewed = acting(ranCall("create-report-preview", { id: 1 }, "preview"));
    expect(sideEffectGuard(tc("create-report-preview", { id: 1 }), previewed, input).pass).toBe(true);
    const sent = acting(ranCall("send-email", { to: "a" }, "sent"));
    expect(sideEffectGuard(tc("send-email", { to: "b" }), sent, input).pass).toBe(true);
  });
});

// 2026-12-05: after a workspace write the identical re-read runs fresh instead of
// replaying the pre-write result marked "may be out of date" (qwen4 run
// 01M94N20KBZXPEPF9SWPAXRF0A: a re-read of src/agent.ts after a successful
// file-edit got the pre-edit content and the model redid the edit). Either way
// it is never refused empty, the F3 intent.
describe("F3: an identical repeat of a succeeded call is never refused empty", () => {
  const dir = "/w";
  const reads = [
    ...ranCall("file-read", { path: `${dir}/notes-1.txt` }, "11"),
    ...ranCall("file-read", { path: `${dir}/notes-2.txt` }, "8"),
    ...ranCall("file-read", { path: `${dir}/notes-3.txt` }, "63"),
    ...ranCall("file-read", { path: `${dir}/notes-4.txt` }, "NOTES-4 VALUE 42"),
  ];
  const input = inputWith([FILE_READ, FILE_WRITE], "Read notes-1.txt to notes-4.txt and write double each value to out-N.txt.");

  it("cogito 01M8TG3D0B1DD7 shape: notes-4 read, out-3 written, notes-4 re-read past the threshold: it runs fresh", () => {
    const steps = [...reads, ...ranCall("file-write", { path: `${dir}/out-3.txt`, content: "126" }, "Wrote out-3.txt")];
    const outcome = checkToolCall(defaultGuards)(tc("file-read", { path: `${dir}/notes-4.txt` }), acting(steps), input);
    expect(outcome.pass).toBe(true);
  });

  it("no write since: the re-read past the threshold is replayed with its content", () => {
    const steps = [...reads, ...ranCall("file-read", { path: `${dir}/notes-1.txt` }, "11")];
    const outcome = checkToolCall(defaultGuards)(tc("file-read", { path: `${dir}/notes-4.txt` }), acting(steps), input);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.replay).toBe(true);
    expect(outcome.observation).toContain("NOTES-4 VALUE 42");
    expect(outcome.observation).not.toContain("Stop repeating");
  });
});

// ─── F4: attachment-quoted paths (measure) ───────────────────────────────────

describe("F4: paths quoted inside a fenced [File: ...] attachment never become owed writes", () => {
  it("the requirement compiler derives no artifact from inside the block (current ui-core fileContextBlock format)", () => {
    const task =
      "Summarize the recent memories here\n\n[File: .agents/MEMORY.md (24 KB)]\n```\n# Memory\n- Kernel: see ./runner.ts and ./react-kernel.ts.\n- Write the plan to wiki/Planning/plan.md before coding.\n```";
    expect(deriveConditions(task, [], ["file-write"]).filter((c) => c.kind === "ArtifactProduced")).toEqual([]);
  });

  it("the request's own path still derives, before or after the block, and a fence inside the file does not end the block", () => {
    const file = "[File: notes.md (2 KB)]\n```\n# Notes\n```ts\nconst x = 1;\n```\nWrite the draft to drafts/old.md.\n```";
    expect(deriveDeliverablePaths(`Summarize this and write it to summary.md\n\n${file}`)).toEqual(["./summary.md"]);
    expect(deriveDeliverablePaths(`${file}\n\nWrite a summary of it to summary.md`)).toEqual(["./summary.md"]);
  });
});

// ─── Scripted test-provider runs ─────────────────────────────────────────────

const config = {
  ...defaultReasoningConfig,
  strategies: { ...defaultReasoningConfig.strategies, reactive: { maxIterations: 8, temperature: 0 } },
};

const def = (s: Schema) => ({
  name: s.name,
  description: s.description,
  parameters: [
    { name: "path", type: "string" as const, description: "path", required: false },
    { name: "content", type: "string" as const, description: "content", required: false },
    { name: "code", type: "string" as const, description: "code", required: false },
    { name: "title", type: "string" as const, description: "title", required: false },
  ],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
  ...(s.mutatesExternalState !== undefined ? { mutatesExternalState: s.mutatesExternalState } : {}),
});

type Handler = (args: Record<string, unknown>) => Effect.Effect<unknown, ToolExecutionError>;

function scripted(task: string, schemas: readonly Schema[], handlers: Readonly<Record<string, Handler>>, turns: Parameters<typeof TestLLMServiceLayer>[0]) {
  const program = Effect.gen(function* () {
    const tools = yield* ToolService;
    for (const s of schemas) yield* tools.register(def(s), handlers[s.name]!);
    return yield* executeReactive({
      taskDescription: task,
      taskType: "general",
      memoryContext: "",
      availableTools: schemas.map((s) => s.name),
      availableToolSchemas: schemas.map((s) => ({ ...s, parameters: def(s).parameters })),
      allToolSchemas: schemas.map((s) => ({ ...s, parameters: def(s).parameters })),
      config,
    });
  });
  return Effect.runPromise(provideTestEnvelope(program.pipe(Effect.provide(Layer.merge(TestLLMServiceLayer(turns), createToolsLayer())))));
}

const guardBlocks = (steps: readonly ReasoningStep[], text: string): number =>
  steps.filter((s) => s.type === "observation" && s.content.includes(text)).length;

describe("scripted test-provider runs", () => {
  it("F1: code-execute fails, the model writes mean.txt another way and answers: the answer ends the run, no failed-call veto", async () => {
    const result = await scripted(
      MEAN_TASK,
      [CODE, FILE_READ, FILE_WRITE],
      {
        [CODE.name]: () => Effect.fail(new ToolExecutionError({ message: NOT_FOUND, toolName: CODE.name })),
        [FILE_READ.name]: () => Effect.succeed("value\n20.5\n23.16"),
        [FILE_WRITE.name]: () => Effect.succeed("Wrote mean.txt"),
      },
      [
        { toolCall: { name: CODE.name, args: { code: "open('readings.csv')" } } },
        { toolCall: { name: FILE_READ.name, args: { path: "readings.csv" } } },
        { toolCall: { name: FILE_WRITE.name, args: { path: "mean.txt", content: "21.83" } } },
        { text: MEAN_ANSWER },
      ],
    );
    expect(result.status).toBe("completed");
    expect(String(result.output)).toContain("21.83");
    const vetoes = result.steps.filter((s) => JSON.stringify(s.metadata?.exitGate ?? "").includes("`code-execute` call failed"));
    expect(vetoes).toEqual([]);
  }, 30000);

  it("F2: two distinct creates on a declared-write tool both run", async () => {
    const created: unknown[] = [];
    await scripted(
      "Create two Notion pages, one titled Probe and one titled Weekly report.",
      [PAGES],
      { [PAGES.name]: (args) => Effect.sync(() => { created.push(args.title); return `Created page ${String(args.title)}.`; }) },
      [
        { toolCall: { name: PAGES.name, args: { title: "Probe" } } },
        { toolCall: { name: PAGES.name, args: { title: "Weekly report" } } },
        { text: "Created both pages: Probe and Weekly report." },
      ],
    );
    expect(created).toEqual(["Probe", "Weekly report"]);
  }, 30000);

  it("F3: an identical re-read after a write past the threshold runs fresh (never refused empty)", async () => {
    const reads: string[] = [];
    const notes: Record<string, string> = { "notes-1.txt": "11", "notes-2.txt": "8", "notes-3.txt": "63", "notes-4.txt": "NOTES-4 VALUE 42" };
    const result = await scripted(
      "Read notes-1.txt to notes-4.txt and write double each value to out-N.txt.",
      [FILE_READ, FILE_WRITE],
      {
        // The kernel anchors a relative path at the working directory: key by the file name.
        [FILE_READ.name]: (args) => Effect.sync(() => {
          const name = String(args.path).split("/").pop() ?? "";
          reads.push(name);
          return `${name}: ${notes[name] ?? "missing"}`;
        }),
        [FILE_WRITE.name]: () => Effect.succeed("Wrote the file."),
      },
      [
        { toolCall: { name: FILE_READ.name, args: { path: "notes-1.txt" } } },
        { toolCall: { name: FILE_READ.name, args: { path: "notes-2.txt" } } },
        { toolCall: { name: FILE_READ.name, args: { path: "notes-3.txt" } } },
        { toolCall: { name: FILE_READ.name, args: { path: "notes-4.txt" } } },
        { toolCall: { name: FILE_WRITE.name, args: { path: "out-3.txt", content: "126" } } },
        { toolCall: { name: FILE_READ.name, args: { path: "notes-4.txt" } } },
        { text: "Done: out-1 to out-4 hold 22, 16, 126 and 84." },
      ],
    );
    expect(reads.filter((p) => p === "notes-4.txt")).toHaveLength(2);
    expect(guardBlocks(result.steps, "Stop repeating this tool")).toBe(0);
    const fresh = result.steps.filter((s) => s.type === "observation" && s.content.includes("NOTES-4 VALUE 42"));
    expect(fresh).toHaveLength(2);
  }, 30000);
});
