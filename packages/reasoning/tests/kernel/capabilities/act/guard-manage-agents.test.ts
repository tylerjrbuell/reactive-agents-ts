// Run: bun run repo test packages/reasoning/tests/kernel/capabilities/act/guard-manage-agents.test.ts
import { describe, it, expect } from "bun:test";
import type { ToolCallSpec } from "@reactive-agents/tools";
import {
  checkToolCall,
  defaultGuards,
  duplicateGuard,
  repetitionGuard,
} from "../../../../src/kernel/capabilities/act/guard.js";
import { compressOrDelegation, delegationResultForDisplay } from "../../../../src/kernel/capabilities/act/delegation-result.js";
import { isActiveManageAgentsObservation } from "../../../../src/kernel/utils/manage-agents-guard.js";
import { detectLoopPattern } from "../../../../src/kernel/capabilities/reflect/loop-detector.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { initialKernelState, type KernelInput, type KernelState } from "../../../../src/kernel/state/kernel-state.js";
import { makeKernelInput } from "../../../../src/testing/kernel-fixtures.js";
import type { ReasoningStep } from "../../../../src/types/index.js";
import { withEvidence } from "../../tool-evidence-fixture.js";

const BTC_ID = "01M9P1BB93CX99BNTDG34RXA4T.crypto-researcher-btc-163641d7";
const ETH_ID = "01M9P1BB93CX99BNTDG34RXA4T.crypto-researcher-eth-92ab10f2";
const SOL_ID = "01M9P1BB93CX99BNTDG34RXA4T.crypto-researcher-sol-77cd21e0";
const MACRO_ID = "01M9P1BB93CX99BNTDG34RXA4T.crypto-researcher-macro-44ef89a1";

let seq = 0;
function call(name: string, args: Record<string, unknown>): ToolCallSpec {
  seq += 1;
  return { id: `ma-${seq}`, name, arguments: args };
}

function ran(
  tc: ToolCallSpec,
  result: string,
  opts: { readonly success?: boolean } = {},
): ReasoningStep[] {
  const success = opts.success ?? true;
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, { toolCall: tc }),
    makeStep("observation", result, {
      toolCallId: tc.id,
      observationResult: makeObservationResult(tc.name, success, result),
    }),
  ];
}

function stateOf(steps: ReasoningStep[], maxIterations = 20): KernelState {
  const base = initialKernelState({
    maxIterations,
    strategy: "react-kernel",
    kernelType: "react",
    taskId: "manage-agents-test",
  });
  return withEvidence({ ...base, steps } as KernelState);
}

const manageSchema = {
  name: "manage-agents",
  description: "Manage sub-agents",
  parameters: [],
};

const spawnSchema = {
  name: "spawn-agents",
  description: "Spawn sub-agents",
  parameters: [],
};

const input: KernelInput = makeKernelInput({
  task: "Coordinate crypto research sub-agents and synthesize their reports.",
  requiredToolQuantities: {},
  nextMovesPlanning: { maxBatchSize: 4 },
  allToolSchemas: [manageSchema, spawnSchema],
  availableToolSchemas: [manageSchema, spawnSchema],
});

const runningAwaitJson = (id: string, name: string, elapsedMs?: number): string =>
  JSON.stringify({
    status: "running",
    running: [{ id, name, status: "running" }],
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  });

const listJson = (
  entries: ReadonlyArray<{ readonly id: string; readonly name: string; readonly status: string; readonly done: boolean; readonly elapsedMs: number }>,
): string =>
  JSON.stringify(
    entries.map((e) => ({ ...e, task: `Research ${e.name}` })),
  );

describe("manage-agents guard — Cortex multi-agent trace scenario", () => {
  it("allows 8+ legitimate manage-agents calls across multiple children including repeated actions on active children", () => {
    // Reproduces the exact Cortex trace: 8 prior manage-agents calls, 2 on BTC_ID,
    // with the last 2 results matching earlier "running" / "queued" outputs.
    const steps: ReasoningStep[] = [
      ...ran(
        call("manage-agents", { action: "list" }),
        listJson([
          { id: BTC_ID, name: "crypto-researcher-btc", status: "running", done: false, elapsedMs: 1200 },
          { id: ETH_ID, name: "crypto-researcher-eth", status: "running", done: false, elapsedMs: 1200 },
          { id: SOL_ID, name: "crypto-researcher-sol", status: "running", done: false, elapsedMs: 1200 },
          { id: MACRO_ID, name: "crypto-researcher-macro", status: "running", done: false, elapsedMs: 1200 },
        ]),
      ),
      ...ran(
        call("manage-agents", { action: "steer", id: BTC_ID, message: "Include ETF net flows" }),
        `Steering message queued for crypto-researcher-btc (${BTC_ID}); it reads it at its next iteration.`,
      ),
      ...ran(
        call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 30_000 }),
        runningAwaitJson(BTC_ID, "crypto-researcher-btc"),
      ),
      ...ran(
        call("manage-agents", { action: "await", id: ETH_ID, timeoutMs: 30_000 }),
        runningAwaitJson(ETH_ID, "crypto-researcher-eth"),
      ),
      ...ran(
        call("manage-agents", { action: "await", id: SOL_ID, timeoutMs: 30_000 }),
        `✓ Sub-agent "crypto-researcher-sol" (3 steps, 420 tok):\nSOL findings ready.`,
      ),
      ...ran(
        call("manage-agents", { action: "await", id: MACRO_ID, timeoutMs: 30_000 }),
        runningAwaitJson(MACRO_ID, "crypto-researcher-macro"),
      ),
      // Two repeated "still running" results (previously tripped NO_YIELD_STREAK = 2 globally):
      ...ran(
        call("manage-agents", { action: "await", id: ETH_ID, timeoutMs: 60_000 }),
        runningAwaitJson(ETH_ID, "crypto-researcher-eth"),
      ),
      ...ran(
        call("manage-agents", { action: "await", id: MACRO_ID, timeoutMs: 60_000 }),
        runningAwaitJson(MACRO_ID, "crypto-researcher-macro"),
      ),
    ];

    const state = stateOf(steps);
    const guard = checkToolCall(defaultGuards);

    // 9th call on BTC_ID: await (with different timeoutMs OR identical args), steer, and stop must ALL pass.
    expect(guard(call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 60_000 }), state, input)).toEqual({ pass: true });
    expect(guard(call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 30_000 }), state, input)).toEqual({ pass: true });
    expect(guard(call("manage-agents", { action: "steer", id: BTC_ID, message: "Summarize funding rates now" }), state, input)).toEqual({ pass: true });
    expect(guard(call("manage-agents", { action: "stop", id: BTC_ID, reason: "Taking too long" }), state, input)).toEqual({ pass: true });
  }, 15_000);

  it("treats steer, await, and stop on the same child id as distinct targets", () => {
    const steps: ReasoningStep[] = [
      ...ran(call("manage-agents", { action: "steer", id: BTC_ID, message: "Focus on spot volume" }), `Steering message queued for btc (${BTC_ID}); it reads it at its next iteration.`),
      ...ran(call("manage-agents", { action: "steer", id: BTC_ID, message: "Add derivatives" }), `Steering message queued for btc (${BTC_ID}); it reads it at its next iteration.`),
      ...ran(call("manage-agents", { action: "steer", id: ETH_ID, message: "Focus on L2 fees" }), `Steering message queued for eth (${ETH_ID}); it reads it at its next iteration.`),
      ...ran(call("manage-agents", { action: "steer", id: ETH_ID, message: "Add staking yield" }), `Steering message queued for eth (${ETH_ID}); it reads it at its next iteration.`),
    ];
    const state = stateOf(steps);
    expect(repetitionGuard(call("manage-agents", { action: "await", id: BTC_ID }), state, input)).toEqual({ pass: true });
    expect(repetitionGuard(call("manage-agents", { action: "stop", id: BTC_ID, reason: "done" }), state, input)).toEqual({ pass: true });
  }, 15_000);
});

describe("manage-agents guard — duplicateGuard live-state bypass vs terminal replay", () => {
  it("does NOT replay stale list or await observations while children are still running", () => {
    const listRunning = stateOf(
      ran(
        call("manage-agents", { action: "list" }),
        listJson([{ id: BTC_ID, name: "btc", status: "running", done: false, elapsedMs: 1000 }]),
      ),
    );
    expect(duplicateGuard(call("manage-agents", { action: "list" }), listRunning, input)).toEqual({ pass: true });

    const awaitRunning = stateOf(
      ran(
        call("manage-agents", { action: "await", id: BTC_ID }),
        runningAwaitJson(BTC_ID, "btc"),
      ),
    );
    expect(duplicateGuard(call("manage-agents", { action: "await", id: BTC_ID }), awaitRunning, input)).toEqual({ pass: true });

    const awaitBatchPartial = stateOf(
      ran(
        call("manage-agents", { action: "await" }),
        `✓ Sub-agent "sol" (2 steps):\ndone\n\n⏳ Still running (1): btc (id: ${BTC_ID}, status: running)`,
      ),
    );
    expect(duplicateGuard(call("manage-agents", { action: "await" }), awaitBatchPartial, input)).toEqual({ pass: true });
  }, 15_000);

  it("bypasses duplicate replay for list/await after a new spawn or stop changed child lifecycle state", () => {
    const afterSpawn = stateOf([
      ...ran(call("manage-agents", { action: "list" }), "[]"),
      ...ran(
        call("spawn-agents", { background: true, tasks: [{ name: "btc", task: "research" }] }),
        JSON.stringify([{ childId: BTC_ID, name: "btc", status: "running", next: "await" }]),
      ),
    ]);
    expect(duplicateGuard(call("manage-agents", { action: "list" }), afterSpawn, input)).toEqual({ pass: true });

    const afterStop = stateOf([
      ...ran(call("manage-agents", { action: "await", id: BTC_ID }), runningAwaitJson(BTC_ID, "btc")),
      ...ran(call("manage-agents", { action: "stop", id: BTC_ID }), `Stop requested for btc (${BTC_ID}); it ends at its next boundary. Use await to read its result.`),
    ]);
    expect(duplicateGuard(call("manage-agents", { action: "await", id: BTC_ID }), afterStop, input)).toEqual({ pass: true });
  }, 15_000);

  it("replays terminal list, already-collected await(id), and identical stop(id) calls", () => {
    const finishedList = stateOf(
      ran(
        call("manage-agents", { action: "list" }),
        listJson([{ id: BTC_ID, name: "btc", status: "completed", done: true, elapsedMs: 4200 }]),
      ),
    );
    const listReplay = duplicateGuard(call("manage-agents", { action: "list" }), finishedList, input);
    expect(listReplay.pass).toBe(false);
    if (!listReplay.pass) expect(listReplay.replay).toBe(true);

    const collectedAwait = stateOf(
      ran(
        call("manage-agents", { action: "await", id: BTC_ID }),
        `✓ Sub-agent "btc" (3 steps, 500 tok):\nBTC report complete.`,
      ),
    );
    const awaitReplay = duplicateGuard(call("manage-agents", { action: "await", id: BTC_ID }), collectedAwait, input);
    expect(awaitReplay.pass).toBe(false);
    if (!awaitReplay.pass) expect(awaitReplay.replay).toBe(true);

    const stopped = stateOf(
      ran(
        call("manage-agents", { action: "stop", id: BTC_ID }),
        `Stop requested for btc (${BTC_ID}); it ends at its next boundary. Use await to read its result.`,
      ),
    );
    const stopReplay = duplicateGuard(call("manage-agents", { action: "stop", id: BTC_ID }), stopped, input);
    expect(stopReplay.pass).toBe(false);
    if (!stopReplay.pass) expect(stopReplay.replay).toBe(true);
  }, 15_000);

  it("allows retrying identical steer when the prior failure was transient queue-full", () => {
    const queueFull = stateOf(
      ran(
        call("manage-agents", { action: "steer", id: BTC_ID, message: "Focus on ETF" }),
        `Not delivered to btc (${BTC_ID}): its steering queue is full; wait for it to read what is queued.`,
      ),
    );
    expect(duplicateGuard(call("manage-agents", { action: "steer", id: BTC_ID, message: "Focus on ETF" }), queueFull, input)).toEqual({ pass: true });
  }, 15_000);
});

describe("manage-agents guard — degenerate loop protection", () => {
  it("catches hammering an already-ended or nonexistent child even with varied arguments", () => {
    const endedSteers = stateOf([
      ...ran(
        call("manage-agents", { action: "steer", id: BTC_ID, message: "Update 1" }),
        `Sub-agent ${BTC_ID} (btc) already ended (completed); use await with this id to read its result.`,
      ),
      ...ran(
        call("manage-agents", { action: "steer", id: BTC_ID, message: "Update 2" }),
        `Sub-agent ${BTC_ID} (btc) already ended (completed); use await with this id to read its result.`,
      ),
    ]);
    const outcome = repetitionGuard(
      call("manage-agents", { action: "steer", id: BTC_ID, message: "Update 3" }),
      endedSteers,
      input,
    );
    expect(outcome.pass).toBe(false);
    if (!outcome.pass) {
      expect(outcome.guard).toBe("repetition_guard");
      expect(outcome.observation).toStartWith("⚠️ You have already called manage-agents 2 times.");
      expect(outcome.observation).toContain(`steer:${BTC_ID}`);
    }

    const unknownAwaits = stateOf([
      ...ran(
        call("manage-agents", { action: "await", id: "missing-child", timeoutMs: 10_000 }),
        "No such background sub-agent of this run: missing-child. Live sub-agents: none.",
      ),
      ...ran(
        call("manage-agents", { action: "await", id: "missing-child", timeoutMs: 20_000 }),
        "No such background sub-agent of this run: missing-child. Live sub-agents: none.",
      ),
    ]);
    const unknownOutcome = repetitionGuard(
      call("manage-agents", { action: "await", id: "missing-child", timeoutMs: 30_000 }),
      unknownAwaits,
      input,
    );
    expect(unknownOutcome.pass).toBe(false);
  }, 15_000);

  it("catches endless unchanged polling of a hung child after the generous active poll limit, and resets after stop or progress", () => {
    const threePolls: ReasoningStep[] = Array.from({ length: 3 }, (_, i) =>
      ran(
        call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 30_000 }),
        runningAwaitJson(BTC_ID, "btc", (i + 1) * 30_000),
      ),
    ).flat();

    // 2 polls still pass; 3 unchanged polls block the 4th poll (tighter limit now that harness auto-joins).
    expect(repetitionGuard(call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 30_000 }), stateOf(threePolls.slice(0, 4)), input)).toEqual({ pass: true });

    const blocked = repetitionGuard(call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 30_000 }), stateOf(threePolls), input);
    expect(blocked.pass).toBe(false);
    if (!blocked.pass) {
      expect(blocked.guard).toBe("repetition_guard");
      expect(blocked.observation).toStartWith("⚠️ You have already called manage-agents 3 times.");
      expect(blocked.observation).toContain("auto-join");
    }

    // Calling stop on that hung child still passes, AND resets the poll streak.
    expect(repetitionGuard(call("manage-agents", { action: "stop", id: BTC_ID, reason: "stuck" }), stateOf(threePolls), input)).toEqual({ pass: true });
    const afterStop = [
      ...threePolls,
      ...ran(call("manage-agents", { action: "stop", id: BTC_ID, reason: "stuck" }), `Stop requested for btc (${BTC_ID}); it ends at its next boundary and reports back automatically.`),
    ];
    expect(repetitionGuard(call("manage-agents", { action: "await", id: BTC_ID, timeoutMs: 30_000 }), stateOf(afterStop), input)).toEqual({ pass: true });
  }, 15_000);

  it("catches endless unchanged list polling even when elapsedMs ticks, and resets when a child finishes", () => {
    const threeUnchangedLists: ReasoningStep[] = Array.from({ length: 3 }, (_, i) =>
      ran(
        call("manage-agents", { action: "list" }),
        listJson([
          { id: BTC_ID, name: "btc", status: "running", done: false, elapsedMs: (i + 1) * 2000 },
          { id: ETH_ID, name: "eth", status: "running", done: false, elapsedMs: (i + 1) * 2000 },
        ]),
      ),
    ).flat();

    expect(repetitionGuard(call("manage-agents", { action: "list" }), stateOf(threeUnchangedLists.slice(0, 4)), input)).toEqual({ pass: true });
    expect(repetitionGuard(call("manage-agents", { action: "list" }), stateOf(threeUnchangedLists), input).pass).toBe(false);

    // If ETH finishes on the 3rd list call, status changed -> next list passes.
    const withProgress: ReasoningStep[] = [
      ...threeUnchangedLists.slice(0, 4),
      ...ran(
        call("manage-agents", { action: "list" }),
        listJson([
          { id: BTC_ID, name: "btc", status: "running", done: false, elapsedMs: 6_000 },
          { id: ETH_ID, name: "eth", status: "completed", done: true, elapsedMs: 5_500 },
        ]),
      ),
    ];
    expect(repetitionGuard(call("manage-agents", { action: "list" }), stateOf(withProgress), input)).toEqual({ pass: true });
  }, 15_000);

  it("catches excessive consecutive steers on the same live child, repeated stops with varied reasons, and repeated failed calls", () => {
    const sixSteers = Array.from({ length: 6 }, (_, i) =>
      ran(
        call("manage-agents", { action: "steer", id: BTC_ID, message: `Nudge ${i + 1}` }),
        `Steering message queued for btc (${BTC_ID}); it reads it at its next iteration.`,
      ),
    ).flat();
    expect(repetitionGuard(call("manage-agents", { action: "steer", id: BTC_ID, message: "Nudge 6" }), stateOf(sixSteers.slice(0, 10)), input)).toEqual({ pass: true });
    const blockedSteer = repetitionGuard(call("manage-agents", { action: "steer", id: BTC_ID, message: "Nudge 7" }), stateOf(sixSteers), input);
    expect(blockedSteer.pass).toBe(false);
    if (!blockedSteer.pass) {
      expect(blockedSteer.guard).toBe("repetition_guard");
      expect(blockedSteer.observation).toContain(`steer:${BTC_ID}`);
    }

    const twoStops = [
      ...ran(call("manage-agents", { action: "stop", id: BTC_ID, reason: "r1" }), `Stop requested for btc (${BTC_ID}); it ends at its next boundary. Use await to read its result.`),
      ...ran(call("manage-agents", { action: "stop", id: BTC_ID, reason: "r2" }), `Stop requested for btc (${BTC_ID}); it ends at its next boundary. Use await to read its result.`),
    ];
    expect(repetitionGuard(call("manage-agents", { action: "stop", id: BTC_ID, reason: "r3" }), stateOf(twoStops), input).pass).toBe(false);

    const twoFailed = [
      ...ran(call("manage-agents", { action: "steer", id: BTC_ID }), "Invalid manage-agents arguments: steer needs a non-empty message", { success: false }),
      ...ran(call("manage-agents", { action: "steer", id: BTC_ID }), "Invalid manage-agents arguments: steer needs a non-empty message", { success: false }),
    ];
    const failedOutcome = repetitionGuard(call("manage-agents", { action: "steer", id: BTC_ID }), stateOf(twoFailed), input);
    expect(failedOutcome.pass).toBe(false);
    if (!failedOutcome.pass) {
      expect(failedOutcome.observation).toContain("every one failed");
    }
  }, 15_000);
});

describe("loop-detector — active manage-agents polling tolerance", () => {
  it("does not flag 2 consecutive identical active await polls as a loop, but still flags 3+ identical polls", () => {
    const twoPolls = Array.from({ length: 2 }, () =>
      ran(call("manage-agents", { action: "await", id: BTC_ID }), runningAwaitJson(BTC_ID, "btc")),
    ).flat();
    expect(detectLoopPattern(twoPolls, 2, 3, 3)).toBeNull();

    const threePolls = Array.from({ length: 3 }, () =>
      ran(call("manage-agents", { action: "await", id: BTC_ID }), runningAwaitJson(BTC_ID, "btc")),
    ).flat();
    expect(detectLoopPattern(threePolls, 2, 3, 3)?.pattern.id).toBe("a");
  }, 15_000);
});

import {
  isActiveManageAgentsObservation,
  isDeadChildObservation,
  isTerminalManageAgentsObservation,
} from "../../../../src/kernel/utils/manage-agents-guard.js";

describe("manage-agents guard — structured childState metadata over English regexes", () => {
  it("classifies child state from structured childState and activeCount without English phrasing", () => {
    // Opaque message with zero English keywords like "already ended" / "no such" / "running"
    const notFoundJson = JSON.stringify({ childState: "not_found", message: "404" });
    expect(isDeadChildObservation(notFoundJson)).toBe(true);
    expect(isActiveManageAgentsObservation("await", notFoundJson)).toBe(false);
    expect(isTerminalManageAgentsObservation("await", notFoundJson)).toBe(true);

    const stoppedJson = JSON.stringify({ childState: "stopped", activeCount: 0, message: "x" });
    expect(isDeadChildObservation(stoppedJson)).toBe(true);
    expect(isActiveManageAgentsObservation("await", stoppedJson)).toBe(false);
    expect(isTerminalManageAgentsObservation("stop", stoppedJson)).toBe(true);

    const failedJson = JSON.stringify({ childState: "failed", activeCount: 0, message: "boom" });
    expect(isDeadChildObservation(failedJson)).toBe(true);
    expect(isActiveManageAgentsObservation("await", failedJson)).toBe(false);
    expect(isTerminalManageAgentsObservation("await", failedJson)).toBe(true);

    const completedJson = JSON.stringify({ childState: "completed", activeCount: 0, message: "ok" });
    expect(isDeadChildObservation(completedJson)).toBe(true);
    expect(isActiveManageAgentsObservation("await", completedJson)).toBe(false);
    expect(isTerminalManageAgentsObservation("await", completedJson)).toBe(true);

    const runningJson = JSON.stringify({ childState: "running", activeCount: 2, message: "busy" });
    expect(isDeadChildObservation(runningJson)).toBe(false);
    expect(isActiveManageAgentsObservation("await", runningJson)).toBe(true);
    expect(isTerminalManageAgentsObservation("await", runningJson)).toBe(false);

    const activeByCountOnly = JSON.stringify({ activeCount: 1, message: "opaque" });
    expect(isActiveManageAgentsObservation("list", activeByCountOnly)).toBe(true);
    expect(isTerminalManageAgentsObservation("list", activeByCountOnly)).toBe(false);

    const listAllDone = JSON.stringify([
      { id: "c1", childState: "completed", activeCount: 0 },
      { id: "c2", childState: "failed", activeCount: 0 },
    ]);
    expect(isActiveManageAgentsObservation("list", listAllDone)).toBe(false);
    expect(isTerminalManageAgentsObservation("list", listAllDone)).toBe(true);

    const listOneActive = JSON.stringify([
      { id: "c1", childState: "completed", activeCount: 1 },
      { id: "c2", childState: "running", activeCount: 1 },
    ]);
    expect(isActiveManageAgentsObservation("list", listOneActive)).toBe(true);
    expect(isTerminalManageAgentsObservation("list", listOneActive)).toBe(false);
  }, 15_000);
});

describe("delegationResultForDisplay — preserves running children and next guidance on partial await batches", () => {
  it("renders still-running children and next guidance alongside finished results", () => {
    const raw = {
      results: [{ subAgentName: "sol", success: true, summary: "SOL done", tokensUsed: 120, stepsCompleted: 2 }],
      summary: { total: 1, succeeded: 1, failed: 0 },
      running: [{ id: BTC_ID, name: "crypto-researcher-btc", status: "running" }],
      next: `1 sub-agent(s) still running (crypto-researcher-btc [${BTC_ID}]). Call manage-agents with action "await" to keep waiting.`,
    };
    const rendered = delegationResultForDisplay(raw, 4000);
    expect(rendered).toBeDefined();
    expect(rendered).toContain('Sub-agent "sol"');
    expect(rendered).toContain("SOL done");
    expect(rendered).toContain("Still running (1)");
    expect(rendered).toContain(BTC_ID);
    expect(rendered).toContain('action "await"');
  }, 15_000);
});

describe("delegationResultForDisplay — preserves structured manage-agents & manage-processes control payloads (P0-1)", () => {
  it("keeps manage-agents(list) array as valid JSON under a tight budget and allows duplicateGuard live-state bypass", () => {
    const raw = [
      {
        id: BTC_ID,
        name: "crypto-researcher-btc",
        status: "running",
        childState: "running",
        activeCount: 1,
        task: "Collect comprehensive BTC price, market cap, volume, and ETF flow data across sources. ".repeat(8),
        elapsedMs: 14_250,
        done: false,
        next: 'Still running. It will report back automatically when finished — do not poll; use "steer" to redirect it or "stop" to cancel it.',
      },
      {
        id: ETH_ID,
        name: "crypto-researcher-eth",
        status: "completed",
        childState: "completed",
        activeCount: 1,
        task: "Collect ETH staking yield data.",
        elapsedMs: 9_100,
        done: true,
        next: "Finished (completed). Its result is reported back automatically; do not steer or stop it.",
      },
    ];
    const displayed = delegationResultForDisplay(raw, 400);
    expect(displayed).toBeDefined();
    expect(displayed).not.toContain("status=runn");
    const parsed = JSON.parse(displayed!) as Array<Record<string, unknown>>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]).toMatchObject({
      id: BTC_ID,
      name: "crypto-researcher-btc",
      status: "running",
      childState: "running",
      activeCount: 1,
      elapsedMs: 14_250,
      done: false,
    });
    expect(typeof parsed[0]!.next).toBe("string");
    expect(parsed[0]!.next as string).toContain("do not poll");

    // compressOrDelegation must not fall through to compressToolResult.
    const viaCompress = compressOrDelegation(raw, JSON.stringify(raw), "manage-agents", 400, 3, undefined, 32_768);
    expect(viaCompress.stored).toBeUndefined();
    expect(() => JSON.parse(viaCompress.content)).not.toThrow();
    expect(isActiveManageAgentsObservation("list", viaCompress.content)).toBe(true);

    // duplicateGuard must bypass stale replay because the preserved JSON still shows running.
    const listCall = call("manage-agents", { action: "list" });
    const steps = ran(listCall, viaCompress.content);
    const decision = duplicateGuard(call("manage-agents", { action: "list" }), stateOf(steps), makeKernelInput("wait"));
    expect(decision.pass).toBe(true);
  }, 15_000);

  it("keeps manage-agents single running status object as valid JSON", () => {
    const raw = {
      status: "running",
      childState: "running",
      activeCount: 1,
      running: [{ id: BTC_ID, name: "crypto-researcher-btc", status: "running" }],
      timedOutAfterMs: 60_000,
      elapsedMs: 12_000,
      next: "Still running after 60000ms wait. Do not poll.",
    };
    const displayed = delegationResultForDisplay(raw, 200);
    expect(displayed).toBeDefined();
    const parsed = JSON.parse(displayed!) as Record<string, unknown>;
    expect(parsed.status).toBe("running");
    expect(parsed.childState).toBe("running");
    expect(parsed.activeCount).toBe(1);
    expect(parsed.elapsedMs).toBe(12_000);
    expect(parsed.next).toBe(raw.next);
    expect(isActiveManageAgentsObservation("await", displayed)).toBe(true);
  }, 15_000);

  it("keeps manage-processes(list) payload as valid JSON while bounding huge tail text", () => {
    const raw = {
      processes: [
        {
          processId: "proc-1",
          pid: 4242,
          taskId: "task-1",
          command: "bun test",
          isDaemon: false,
          status: "running",
          startedAt: 1000,
          durationMs: 5500,
          lastLine: "Running tests...",
          tail: "stdout line with progress update\n".repeat(120),
          truncated: true,
        },
      ],
    };
    const displayed = delegationResultForDisplay(raw, 600);
    expect(displayed).toBeDefined();
    expect(displayed).not.toContain("status=runn");
    const parsed = JSON.parse(displayed!) as { processes: Array<Record<string, unknown>> };
    expect(parsed.processes).toHaveLength(1);
    expect(parsed.processes[0]).toMatchObject({
      processId: "proc-1",
      pid: 4242,
      status: "running",
      durationMs: 5500,
    });
    expect((parsed.processes[0]!.tail as string).length).toBeLessThan(raw.processes[0]!.tail.length);
  }, 15_000);

  it("isActiveManageAgentsObservation recognizes running status even if activeCount is stale 0", () => {
    const stale = JSON.stringify([
      { id: BTC_ID, name: "btc", status: "running", childState: "running", activeCount: 0, done: false },
    ]);
    expect(isActiveManageAgentsObservation("list", stale)).toBe(true);
  }, 15_000);
});
