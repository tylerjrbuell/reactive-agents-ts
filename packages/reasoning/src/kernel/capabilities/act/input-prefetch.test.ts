// Run: bun test packages/reasoning/src/kernel/capabilities/act/input-prefetch.test.ts --timeout 15000
//
// Input prefetch (harness.inputPrefetch, default on since the 2026-12-02
// adaptive gate; census lever L1,
// wiki/Research/Harness-Reports/2026-12-02-efficiency-waste-census.md).
//
// Pins:
//   0. RESOLUTION: on with no config and no env; `inputPrefetch: false` or
//      RA_INPUT_PREFETCH=0 (or off) turns it off; config beats env.
//   1. PURE: the size budget, the candidate list (never a file the task
//      writes), and the read-tool blocker (tool list, policy, approval).
//   2. WIRING (full pass through the turn list): on, the first model request
//      already carries the read as an ordinary tool call and result; the
//      observation carries the provenance marker; one activity event.
//   3. INACTIVE: off, or nothing qualifies (no named input, missing file,
//      outside the roots, over budget, approval-gated, no read tool): the
//      first model request is byte-identical to the off arm and no event fires.
//   4. ALL-OR-NOTHING: when some named inputs would read and any other is
//      skipped, none is read (first request equals the off arm's) and one
//      pass event with cause "partial" lists the skipped inputs.

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, type TestTurn } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { additionalRootsSlot, fileRootSlot } from "@reactive-agents/tools/internal/run-slots";
import type { AllowedRoot } from "@reactive-agents/tools";
import { mockToolServiceLayer } from "../../../testing/tool-service-mock.js";
import { reactKernel } from "../../loop/react-kernel.js";
import { runPass, type PassResult } from "../../loop/run-pass.js";
import { RunEnvelope, buildRunEnvelope } from "../../envelope/run-envelope.js";
import { resolveHarnessConfig, type ResolvedHarness } from "../../../harness-config.js";
import type { KernelInput, KernelRunOptions } from "../../state/kernel-state.js";
import type { ResolvedApprovalPolicy } from "./approval-gate.js";
import {
  INPUT_PREFETCH_ACTOR,
  INPUT_PREFETCH_GUARD,
  excludedByCue,
  namedInputCandidates,
  prefetchBudget,
  readToolBlocker,
} from "./input-prefetch.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ra-input-prefetch-"));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), "ra-input-prefetch-outside-"));
fs.writeFileSync(path.join(ROOT, "readings.csv"), "value\n1\n2\n3\n");
fs.writeFileSync(path.join(ROOT, "mean.txt"), "stale");
// Window 32,768 tokens (set on the input below): 13,104 bytes per file, 32,768 in total.
fs.writeFileSync(path.join(ROOT, "medium.csv"), "x".repeat(20_000));
for (const name of ["part-a.csv", "part-b.csv", "part-c.csv"]) fs.writeFileSync(path.join(ROOT, name), "y".repeat(12_000));
fs.writeFileSync(path.join(OUTSIDE, "secret-data.csv"), "nope");
for (const name of ["a.txt", "c.txt"]) fs.writeFileSync(path.join(ROOT, name), "note\n");
afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
});

const ON = resolveHarnessConfig({ inputPrefetch: true });
const OFF = resolveHarnessConfig({ inputPrefetch: false });
const READ_TOOL = {
  name: "file-read",
  description: "Read a file.",
  parameters: [{ name: "path", type: "string" as const, description: "Path.", required: true }],
};
const WRITE_TOOL = {
  name: "file-write",
  description: "Write a file.",
  parameters: [
    { name: "path", type: "string" as const, description: "Path.", required: true },
    { name: "content", type: "string" as const, description: "Text.", required: true },
  ],
};
const TASK = "Compute the mean of the values in readings.csv and write it to mean.txt.";

// ─── 0. Resolution ───────────────────────────────────────────────────────────

describe("RESOLUTION: default on; config false or RA_INPUT_PREFETCH=0 turns it off", () => {
  const saved = process.env.RA_INPUT_PREFETCH;
  afterEach(() => {
    if (saved === undefined) delete process.env.RA_INPUT_PREFETCH;
    else process.env.RA_INPUT_PREFETCH = saved;
  });

  it("on with no config and no env; config false turns it off", () => {
    delete process.env.RA_INPUT_PREFETCH;
    expect(resolveHarnessConfig().inputPrefetch).toBe(true);
    expect("inputPrefetch" in resolveHarnessConfig({ inputPrefetch: false })).toBe(false);
  });

  it("RA_INPUT_PREFETCH=0 (or off) turns it off; 1 or adaptive keeps it on; config beats env both ways", () => {
    for (const off of ["0", "off"]) {
      process.env.RA_INPUT_PREFETCH = off;
      expect("inputPrefetch" in resolveHarnessConfig()).toBe(false);
      expect(resolveHarnessConfig({ inputPrefetch: true }).inputPrefetch).toBe(true);
    }
    for (const on of ["1", "adaptive"]) {
      process.env.RA_INPUT_PREFETCH = on;
      expect(resolveHarnessConfig().inputPrefetch).toBe(true);
      expect("inputPrefetch" in resolveHarnessConfig({ inputPrefetch: false })).toBe(false);
    }
  });
});

// ─── 1. Pure pieces ──────────────────────────────────────────────────────────

describe("PURE: budget, candidates, read-tool blocker", () => {
  it("the budget scales with the context window (10% per file, 25% total, 4 bytes per token)", () => {
    expect(prefetchBudget(32_768)).toEqual({ perFileBytes: 13_104, totalBytes: 32_768 });
    expect(prefetchBudget(undefined)).toEqual(prefetchBudget(8192));
  });

  it("candidates are the named inputs, never a deliverable the task writes", () => {
    expect(namedInputCandidates(TASK)).toEqual(["readings.csv"]);
    expect(namedInputCandidates("Summarize the project.")).toEqual([]);
  });

  // Privacy: a file named in a negated or excluded clause is never read.
  const excluded: ReadonlyArray<readonly [string, string]> = [
    ["Summarize data.csv. Do not open secrets.env.", "secrets.env"],
    ["Plot data.csv and ignore old-data.csv.", "old-data.csv"],
    ["Answer from data.csv without reading notes.txt.", "notes.txt"],
    ["Starting with data.csv, load every file except config.json.", "config.json"],
    ["Use data.csv and don't touch backup.json.", "backup.json"],
  ];
  for (const [task, name] of excluded) {
    it(`a negated or excluded name is not a candidate: "${task}"`, () => {
      const got = namedInputCandidates(task);
      expect(got).not.toContain(name);
      expect(got).toContain("data.csv");
    });
  }

  it("positive control: a cue AFTER the name in its clause does not exclude it", () => {
    expect(namedInputCandidates("Read data.csv and do not modify it.")).toEqual(["data.csv"]);
  });

  it("when unsure it does not read: a name after a cue in the same clause, across a comma, is excluded", () => {
    expect(namedInputCandidates("Do not open a.csv, b.csv or c.csv; summarize data.csv.")).toEqual(["data.csv"]);
  });

  // GitHub #342: a cue word inside a path or URL ("gateway-no-reply-silence")
  // is part of a name, not a negation of the files named after it.
  describe("a cue word inside a path or URL is not an exclusion cue", () => {
    const dir = "/tmp/gateway-no-reply-silence";
    it("hyphenated `-no-` directory segment: the later file stays a candidate", () => {
      expect(namedInputCandidates(`Read ${dir}/a.txt then read b.txt`)).toEqual([`${dir}/a.txt`, "b.txt"]);
      expect(excludedByCue(`Read ${dir}/a.txt then read b.txt`, "b.txt")).toBe(false);
    });
    it("`/no-` segment and a URL containing no- do not exclude", () => {
      expect(excludedByCue("Read /srv/no-cache/a.txt then b.txt", "b.txt")).toBe(false);
      expect(excludedByCue("Fetch https://example.com/no-reply/x then read b.txt", "b.txt")).toBe(false);
      expect(excludedByCue("Fetch https://no-reply.example.com then read b.txt", "b.txt")).toBe(false);
    });
    it("a name directly inside the cue-bearing directory is not excluded either", () => {
      expect(excludedByCue(`Read ${dir}/a.txt`, "a.txt")).toBe(false);
    });
    it("real exclusion phrases are still honored", () => {
      expect(excludedByCue("Do not read x.txt", "x.txt")).toBe(true);
      expect(excludedByCue("There is no need to read x.txt", "x.txt")).toBe(true);
      expect(excludedByCue("Answer without reading x.txt", "x.txt")).toBe(true);
    });
    it("mixed text: the path does not exclude, the real cue still does", () => {
      const task = `Read ${dir}/a.txt and b.txt but do not read c.txt`;
      expect(excludedByCue(task, "b.txt")).toBe(false);
      expect(excludedByCue(task, "c.txt")).toBe(true);
    });
    it("a real cue before a cue-bearing path still excludes a path name", () => {
      expect(excludedByCue(`Do not read ${dir}/a.txt`, `${dir}/a.txt`)).toBe(true);
    });
    it("the calibration-recorder scenario keeps both files", () => {
      const task = `Read ${dir}/alpha.txt and ${dir}/beta.txt and tell me what they say.`;
      expect(namedInputCandidates(task)).toEqual([`${dir}/alpha.txt`, `${dir}/beta.txt`]);
    });
  });

  it("real cues still exclude through excludedByCue", () => {
    expect(excludedByCue("Do not read data.csv", "data.csv")).toBe(true);
    expect(excludedByCue("Read all but except a.csv", "a.csv")).toBe(true);
    expect(excludedByCue("Please don't touch e.json", "e.json")).toBe(true);
    expect(excludedByCue("Summarize it, ignore b.csv", "b.csv")).toBe(true);
    expect(excludedByCue("Do not open src/a.env", "src/a.env")).toBe(true);
  });

  it("a cue word joined to other word characters by - or / is not a cue", () => {
    expect(excludedByCue("Make the handler a no-op, then read data.csv", "data.csv")).toBe(false);
    expect(excludedByCue("Use the well-known and non-null values from data.csv", "data.csv")).toBe(false);
    expect(excludedByCue("Check gateway-no-reply/a.txt", "a.txt")).toBe(false);
    expect(excludedByCue("Open skip/list then data.csv", "data.csv")).toBe(false);
    expect(namedInputCandidates("Make the handler a no-op, then read data.csv.")).toEqual(["data.csv"]);
  });

  it("end to end: an excluded file is never read, even when it exists", async () => {
    const c = await run({ task: "Compute the mean of readings.csv. Do not open part-a.csv." });
    expect(c.executed.some((e) => e.includes("part-a.csv"))).toBe(false);
    expect(c.executed.some((e) => e.includes("readings.csv"))).toBe(true);
  });

  it("an in-place edit target is never a candidate", () => {
    expect(namedInputCandidates("Fix the bug in src/app.ts.")).toEqual([]);
  });

  it("the read tool must be listed, allowed and not approval-gated", () => {
    const base = { tools: [READ_TOOL], forbidden: [], approvalPolicies: [] };
    expect(readToolBlocker(base, {})).toBeUndefined();
    expect(readToolBlocker({ ...base, tools: [WRITE_TOOL] }, {})).toContain("not on the run's tool list");
    expect(readToolBlocker({ ...base, forbidden: ["file-read"] }, {})).toContain("policy");
    expect(readToolBlocker({ ...base, allowedTools: ["file-write"] }, {})).toContain("policy");
    expect(readToolBlocker({ ...base, blockedTools: ["file-read"] }, {})).toContain("blocked");
    const gated: ResolvedApprovalPolicy = { mode: "block", tools: new Set(["file-read"]) };
    expect(readToolBlocker({ ...base, approvalPolicies: [gated] }, {})).toContain("approval");
  });
});

// ─── 2/3. Full pass through the turn list ────────────────────────────────────

interface Captured {
  readonly pass: PassResult;
  /** The first model request (messages + tool names), serialized. */
  readonly firstRequest: string;
  readonly executed: readonly string[];
  readonly guards: readonly { guard: string; metadata?: Record<string, unknown> }[];
  /** Every published ToolCallStarted / ToolCallCompleted, in order. */
  readonly toolEvents: readonly { _tag: string; toolName: string; callId: string; initiator?: string }[];
}

const run = async (
  over: {
    task?: string;
    harness?: ResolvedHarness;
    tools?: readonly (typeof READ_TOOL | typeof WRITE_TOOL)[];
    approval?: ResolvedApprovalPolicy;
    /** Extra roots bound in the run slot (as the run entry binds them). */
    extraRoots?: ReadonlyArray<AllowedRoot>;
    /** Scripted model replies (default: one final answer). */
    scenario?: TestTurn[];
  } = {},
): Promise<Captured> => {
  const requests: string[] = [];
  const executed: string[] = [];
  const guards: { guard: string; metadata?: Record<string, unknown> }[] = [];
  const toolEvents: { _tag: string; toolName: string; callId: string; initiator?: string }[] = [];
  const scenario: TestTurn[] = over.scenario ?? [{ text: "The mean is 2." }];
  const base = TestLLMService(scenario);
  const record = (req: unknown): void => {
    const r = req as { messages?: unknown; tools?: readonly { name?: string }[] };
    requests.push(JSON.stringify({ messages: r.messages, tools: (r.tools ?? []).map((t) => t.name) }));
  };
  const llm = Layer.succeed(LLMService, LLMService.of({
    ...base,
    complete: (req) => { record(req); return base.complete(req); },
    stream: (req) => { record(req); return base.stream(req); },
  }));
  const tools = mockToolServiceLayer({
    execute: (req) =>
      Effect.sync(() => {
        executed.push(JSON.stringify(req));
        return { success: true, result: "value\n1\n2\n3\n" };
      }),
  });
  const schemas = over.tools ?? [READ_TOOL, WRITE_TOOL];
  const input: KernelInput = {
    task: over.task ?? TASK,
    availableToolSchemas: schemas,
    allToolSchemas: schemas,
    harness: over.harness ?? ON,
    contextProfile: { tier: "local", maxTokens: 32_768 },
  };
  const opts: KernelRunOptions = { maxIterations: 4, strategy: "reactive", kernelType: "react", taskId: "input-prefetch-test", modelId: "tinyllama" };
  const envelope = Layer.succeed(RunEnvelope, buildRunEnvelope(over.approval !== undefined ? { approvalPolicy: over.approval } : {}));
  const pass = await Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => { guards.push(e); }));
      for (const tag of ["ToolCallStarted", "ToolCallCompleted"] as const) {
        yield* bus.on(tag, (e) => Effect.sync(() => { toolEvents.push(e); }));
      }
      // A real macrotask hop before the pass: the prefetch's synchronous
      // run-slot read (getAdditionalRoots) must still see the run's roots
      // after the fiber resumes from an await.
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      return yield* runPass(reactKernel, input, opts);
    }).pipe(
      withRunScope(
        rootContext("input-prefetch", "agent"),
        bindRun(fileRootSlot, ROOT),
        ...(over.extraRoots !== undefined ? [bindRun(additionalRootsSlot, over.extraRoots)] : []),
      ),
      Effect.provide(Layer.mergeAll(llm, tools, envelope, EventBusLive)),
    ),
  );
  return { pass, firstRequest: requests[0] ?? "", executed, guards: guards.filter((g) => g.guard === INPUT_PREFETCH_GUARD), toolEvents };
};

/** The first request with run-specific ids and dates removed, for byte comparison across arms. */
const stable = (s: string): string => s.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<ts>");

describe("WIRING: on, a task-named existing input is read before the first model call", () => {
  it("the first model request already carries the read call and its result", async () => {
    const c = await run();
    expect(c.executed).toHaveLength(1);
    expect(c.executed[0]).toContain("readings.csv");
    expect(c.firstRequest).toContain("file-read");
    expect(c.firstRequest).toContain("value\\n1\\n2\\n3");
  });

  it("the observation carries the provenance marker and precedes every model thought", async () => {
    const c = await run();
    const obsIdx = c.pass.steps.findIndex((s) => s.type === "observation" && s.metadata?.intervention?.actor === INPUT_PREFETCH_ACTOR);
    const thoughtIdx = c.pass.steps.findIndex((s) => s.type === "thought");
    expect(obsIdx).toBeGreaterThanOrEqual(0);
    expect(thoughtIdx === -1 || obsIdx < thoughtIdx).toBe(true);
    expect(c.pass.steps[obsIdx]?.metadata?.intervention?.authorityClass).toBe("deterministic");
  });

  it("the thread holds an assistant call and its tool result, in that order", async () => {
    const c = await run();
    const call = c.pass.messages.findIndex((m) => m.role === "assistant" && (m.toolCalls ?? []).some((t) => t.name === "file-read"));
    const result = c.pass.messages.findIndex((m) => m.role === "tool_result" && m.toolName === "file-read");
    expect(call).toBeGreaterThanOrEqual(0);
    expect(result).toBe(call + 1);
  });

  it("a file over the total budget makes the prefetch partial: nothing is read, one pass@partial event says why", async () => {
    const task = "Merge part-a.csv, part-b.csv and part-c.csv into one summary.";
    const c = await run({ task });
    const off = await run({ task, harness: OFF });
    expect(c.executed).toHaveLength(0);
    expect(stable(c.firstRequest)).toBe(stable(off.firstRequest));
    expect(c.guards).toHaveLength(1);
    expect(c.guards[0]?.metadata?.cause).toBe("partial");
    expect(JSON.stringify(c.guards[0]?.metadata?.skipped)).toContain("part-c.csv");
  });

  it("a named input under a run-bound additional root is read (the roots read survives an await)", async () => {
    const outsideFile = path.join(OUTSIDE, "secret-data.csv");
    const c = await run({ task: `Compute the mean of ${outsideFile}.`, extraRoots: [{ path: OUTSIDE, access: "read" }] });
    expect(c.executed).toHaveLength(1);
    expect(c.executed[0]).toContain("secret-data.csv");
    expect(c.guards[0]?.metadata?.paths).toEqual([outsideFile]);
  });

  // Calibration reads these events: a prefetch's reads carry no model reply,
  // so counting them as one parallel model reply poisons the parallel-calls
  // rating. A missing llmCallId cannot tell them apart (other emitters omit it
  // too); the typed `initiator: "harness"` does.
  it("prefetched reads publish ToolCallStarted and ToolCallCompleted with initiator harness; a later model call has none", async () => {
    const c = await run({
      task: "Compute the mean of readings.csv and a.txt and write it to mean.txt.",
      scenario: [
        { toolCall: { id: "model-1", name: "file-write", args: { path: "mean.txt", content: "2" } } },
        { text: "The mean is 2." },
      ],
    });
    const prefetched = c.toolEvents.filter((e) => e.callId !== "model-1");
    const model = c.toolEvents.filter((e) => e.callId === "model-1");
    // Two files: one start and one completion each.
    expect(prefetched.map((e) => e._tag).sort()).toEqual(["ToolCallCompleted", "ToolCallCompleted", "ToolCallStarted", "ToolCallStarted"]);
    for (const e of prefetched) expect(e.initiator).toBe("harness");
    expect(model.map((e) => e._tag)).toEqual(["ToolCallStarted", "ToolCallCompleted"]);
    for (const e of model) expect("initiator" in e).toBe(false);
  });

  it("one activity event names the path; the deliverable mean.txt is never read", async () => {
    const c = await run();
    expect(c.guards).toHaveLength(1);
    expect(c.guards[0]?.metadata?.paths).toEqual(["readings.csv"]);
    expect(c.executed.some((e) => e.includes("mean.txt"))).toBe(false);
  });
});

// All-or-nothing (adaptive A/B 2026-12-02, h3-todo-heavy): a task named
// "notes-1.txt through notes-6.txt"; the prefetch read notes-1 and notes-6,
// skipped the pattern "notes-N.txt", and the model, shown two of six inputs
// as the task's inputs, wrote all six outputs without reading the rest.
describe("ALL-OR-NOTHING: any skipped named input means no input is read", () => {
  it("a range plus a pattern name where only the endpoints exist: no read, thread unchanged, one pass@partial event", async () => {
    const task = "Summarize a.txt through c.txt, one summary per file named x-N.txt.";
    const on = await run({ task });
    const off = await run({ task, harness: OFF });
    expect(on.executed).toHaveLength(0);
    expect(stable(on.firstRequest)).toBe(stable(off.firstRequest));
    expect(on.pass.steps.some((s) => s.metadata?.intervention?.actor === INPUT_PREFETCH_ACTOR)).toBe(false);
    expect(on.guards).toHaveLength(1);
    const g = on.guards[0] as { outcome?: string; metadata?: Record<string, unknown> };
    expect(g.outcome).toBe("pass");
    expect(g.metadata?.cause).toBe("partial");
    const skipped = JSON.stringify(g.metadata?.skipped);
    expect(skipped).toContain("x-N.txt");
    expect(skipped).toContain("not an existing file");
  });
});

describe("INACTIVE: no effect unless it qualifies (byte-identical first request)", () => {
  it("off (control): nothing is read before the first model call", async () => {
    const c = await run({ harness: OFF });
    expect(c.firstRequest).not.toContain("value\\n1\\n2\\n3");
    expect(c.guards).toHaveLength(0);
  });

  const inactive: ReadonlyArray<readonly [string, Parameters<typeof run>[0]]> = [
    ["no named input", { task: "Explain what a mean is." }],
    ["named input missing", { task: "Compute the mean of missing.csv." }],
    ["outside the file roots", { task: `Compute the mean of ${path.join(OUTSIDE, "secret-data.csv")}.` }],
    ["over the per-file budget", { task: "Compute the mean of medium.csv." }],
    ["read needs approval", { approval: { mode: "block", tools: new Set(["file-read"]) } }],
    ["no read tool on the list", { tools: [WRITE_TOOL] }],
  ];
  for (const [label, over] of inactive) {
    it(`${label}: the first request equals the off arm's, no event`, async () => {
      const on = await run(over);
      const off = await run({ ...over, harness: OFF });
      expect(on.guards).toHaveLength(0);
      expect(on.firstRequest.length).toBeGreaterThan(0);
      expect(on.executed.length === 0 || on.executed.length === off.executed.length).toBe(true);
      expect(stable(on.firstRequest)).toBe(stable(off.firstRequest));
    });
  }
});
