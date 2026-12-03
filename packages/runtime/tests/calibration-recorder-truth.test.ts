// Run: bun test packages/runtime/tests/calibration-recorder-truth.test.ts --timeout 20000
//
// The run observation recorder (local calibration learning) and the community
// RunReport must record what the run actually did:
//   1. the tool-call dialect the kernel resolved (a text-parsed fenced-JSON
//      call is "fenced-json", not "none"). It was dropped by the metadata
//      whitelist in `normalizeReasoningResult` (engine/util.ts), so every
//      observation read "none" (calibration-by-class spike, 2026-12-02);
//   2. a model reply with 2+ tool calls as ONE parallel iteration. The
//      collector grouped calls by the last reasoning-step counter, which the
//      kernel advances between the calls of one reply, so a batched reply
//      counted as zero parallel iterations.
// Both run end to end through a scripted test-provider agent.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TelemetryClient,
  loadObservations,
  type RunObservation,
  type RunReport,
} from "@reactive-agents/reactive-intelligence";
import { withFileRoot } from "@reactive-agents/tools";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { AgentEvent } from "@reactive-agents/core";
import { ReactiveAgents } from "../src/index.js";

const ENV_KEYS = ["REACTIVE_AGENTS_OBSERVATIONS_DIR", "DO_NOT_TRACK", "REACTIVE_AGENTS_TELEMETRY"] as const;
let obsDir: string;
let root: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  obsDir = mkdtempSync(join(tmpdir(), "ra-recorder-obs-"));
  root = mkdtempSync(join(tmpdir(), "ra-recorder-files-"));
  writeFileSync(join(root, "a.txt"), "ALPHA", "utf8");
  writeFileSync(join(root, "b.txt"), "BETA", "utf8");
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  delete process.env.DO_NOT_TRACK;
  delete process.env.REACTIVE_AGENTS_TELEMETRY;
  process.env.REACTIVE_AGENTS_OBSERVATIONS_DIR = obsDir;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(obsDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** Run a scripted agent; return the persisted observation and the RunReport sent. */
async function record(
  turns: (a: string, b: string) => TestTurn[],
): Promise<{
  observation: RunObservation | undefined;
  report: RunReport | undefined;
  harnessCalls: string[];
}> {
  const A = join(root, "a.txt");
  const B = join(root, "b.txt");
  const sent: RunReport[] = [];
  const spy = spyOn(TelemetryClient.prototype, "send").mockImplementation((r: RunReport) => {
    sent.push(r);
  });
  const agent = await ReactiveAgents.create()
    .withName("recorder-truth")
    .withReasoning()
    .withReactiveIntelligence({ telemetry: true })
    .withTools({ builtins: ["file-read"] })
    .withTestScenario(turns(A, B))
    .withMaxIterations(3)
    .build();
  const harnessCalls: string[] = [];
  try {
    await agent.subscribe((e: AgentEvent) => {
      if (e._tag === "ToolCallCompleted" && e.initiator === "harness") harnessCalls.push(e.toolName);
    });
    await withFileRoot(root, () => agent.run(`Read ${A} and ${B} and report both.`));
  } finally {
    await agent.dispose();
    spy.mockRestore();
  }
  const runs = loadObservations("test-model", { baseDir: obsDir }).runs;
  return { observation: runs[runs.length - 1], report: sent[0], harnessCalls };
}

describe("run observation recorder tells the truth", () => {
  it("records the text dialect the kernel resolved (fenced JSON), not 'none'", async () => {
    const { observation, report } = await record((a) => [
      { text: "```json\n" + JSON.stringify({ name: "file-read", arguments: { path: a } }) + "\n```" },
      { text: "The file says ALPHA." },
    ]);
    expect(observation?.classifierActuallyCalled).toEqual(["file-read"]);
    expect(observation?.dialect).toBe("fenced-json");
    expect(report?.toolCallDialectObserved).toBe("fenced-json");
  }, 20000);

  it("records native function calling as 'native-fc'", async () => {
    const { observation } = await record((a) => [
      { toolCall: { name: "file-read", args: { path: a } } },
      { text: "The file says ALPHA." },
    ]);
    expect(observation?.dialect).toBe("native-fc");
  }, 20000);

  it("counts one reply with two tool calls as one parallel iteration", async () => {
    const { observation, report } = await record((a, b) => [
      {
        toolCalls: [
          { name: "file-read", args: { path: a } },
          { name: "file-read", args: { path: b } },
        ],
      },
      { text: "ALPHA and BETA." },
    ]);
    expect(observation?.parallelTurnCount).toBe(1);
    expect(report?.parallelTurnCount).toBe(1);
  }, 20000);

  it("counts two single-call replies as zero parallel iterations", async () => {
    const { observation, report } = await record((a, b) => [
      { toolCall: { name: "file-read", args: { path: a } } },
      { toolCall: { name: "file-read", args: { path: b } } },
      { text: "ALPHA and BETA." },
    ]);
    expect(observation?.classifierActuallyCalled).toEqual(["file-read"]);
    expect(observation?.parallelTurnCount).toBe(0);
    expect(report?.parallelTurnCount).toBe(0);
  }, 20000);

  // Input prefetch reads the task's two file paths before the first model
  // call. Those reads carry `initiator: "harness"` and no model reply, so
  // they are not a batched model reply and not tools the model chose.
  it("does not count the harness's prefetch reads as model tool calls", async () => {
    const { observation, report, harnessCalls } = await record(() => [{ text: "ALPHA and BETA." }]);
    // Positive control: prefetch ran and made two harness reads.
    expect(harnessCalls).toEqual(["file-read", "file-read"]);
    expect(observation?.parallelTurnCount).toBe(0);
    expect(observation?.classifierActuallyCalled).toEqual([]);
    expect(report?.parallelTurnCount).toBe(0);
    expect(report?.toolCount).toBe(0);
  }, 20000);
});
