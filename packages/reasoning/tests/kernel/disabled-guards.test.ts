/**
 * Disabled guards (`HarnessConfig.disabledGuards`): a named act-time guard can
 * be switched off for one agent, so a measurement can remove one mechanism.
 *
 * Pins: the resolver splits known ids from ignored ones and records both; the
 * default harness carries neither key and act runs the default chain itself
 * (same array); a disabled guard never refuses a call, through the guard
 * chain, through the round-level write-before-read guard, and through a real
 * kernel run (act reads `input.harness`).
 */
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { GUARD_IDS, THINK_GUARD_IDS, resolveHarnessConfig } from "../../src/harness-config.js";
import { activeGuards, blockedGuard, checkToolCall, defaultGuards } from "../../src/kernel/capabilities/act/guard.js";
import { withRoundReadFirst } from "../../src/kernel/capabilities/act/batch-read-first.js";
import { initialKernelState, type KernelInput } from "../../src/kernel/state/kernel-state.js";
import { executeReActKernel } from "../../src/kernel/loop/react-kernel.js";

const call = (name: string, args: Record<string, unknown> = {}): ToolCallSpec => ({ id: `c-${name}`, name, arguments: args });

const state = () =>
  initialKernelState({ maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "t-disabled-guards" });

describe("disabled guards: resolution", () => {
  it("the default harness carries no disabledGuards / ignoredGuardIds key", () => {
    const h = resolveHarnessConfig();
    expect("disabledGuards" in h).toBe(false);
    expect("ignoredGuardIds" in h).toBe(false);
    expect(resolveHarnessConfig({ disabledGuards: [] })).toEqual(h);
  });

  it("splits known ids (chain order, deduplicated) from ignored ids (recorded)", () => {
    const h = resolveHarnessConfig({
      disabledGuards: ["repetition_guard", "not_a_guard", "blocked_guard", "repetition_guard", "not_a_guard"],
    });
    expect(h.disabledGuards).toEqual(["blocked_guard", "repetition_guard"]);
    expect(h.ignoredGuardIds).toEqual(["not_a_guard"]);
  });

  it("only unknown ids: nothing is disabled, the ids are still recorded", () => {
    const h = resolveHarnessConfig({ disabledGuards: ["Blocked_Guard"] });
    expect("disabledGuards" in h).toBe(false);
    expect(h.ignoredGuardIds).toEqual(["Blocked_Guard"]);
    expect(activeGuards(h)).toBe(defaultGuards);
  });

  it("the two removed guard ids (2026-12-02) are ignored, not an error", () => {
    const h = resolveHarnessConfig({ disabledGuards: ["meta_tool_dedup_guard", "unconsumed_evidence_guard"] });
    expect("disabledGuards" in h).toBe(false);
    expect(h.ignoredGuardIds).toEqual(["meta_tool_dedup_guard", "unconsumed_evidence_guard"]);
    expect(activeGuards(h)).toBe(defaultGuards);
  });

  it("every guard id is switchable", () => {
    // The act chain + write-before-read + the three per-iteration guards
    // (loop_guidance, grounding_redirect, unverified_execution_claim) + the think-time mechanisms.
    expect(GUARD_IDS).toHaveLength(defaultGuards.length + 4 + THINK_GUARD_IDS.length);
    expect(GUARD_IDS.slice(-THINK_GUARD_IDS.length)).toEqual([...THINK_GUARD_IDS]);
    const h = resolveHarnessConfig({ disabledGuards: [...GUARD_IDS] });
    expect(activeGuards(h)).toEqual([]);
  });

  it("the per-iteration guard ids leave the act chain untouched", () => {
    const h = resolveHarnessConfig({ disabledGuards: ["loop_guidance", "grounding_redirect", "unverified_execution_claim"] });
    expect(h.disabledGuards).toEqual(["loop_guidance", "grounding_redirect", "unverified_execution_claim"]);
    expect(activeGuards(h)).toBe(defaultGuards);
  });

  it("a think-time mechanism id is kept by the resolver and leaves the act chain whole", () => {
    const h = resolveHarnessConfig({ disabledGuards: ["act-or-answer", "final_turn_thinking"] });
    expect(h.disabledGuards).toEqual(["act-or-answer", "final_turn_thinking"]);
    expect("ignoredGuardIds" in h).toBe(false);
    expect(activeGuards(h)).toEqual(defaultGuards);
  });
});

describe("disabled guards: the chain act runs", () => {
  it("no harness / nothing disabled → the default chain itself", () => {
    expect(activeGuards(undefined)).toBe(defaultGuards);
    expect(activeGuards(resolveHarnessConfig())).toBe(defaultGuards);
  });

  it("a disabled guard is removed, the others keep their order", () => {
    const chain = activeGuards(resolveHarnessConfig({ disabledGuards: ["blocked_guard"] }));
    expect(chain).not.toContain(blockedGuard);
    expect(chain).toEqual(defaultGuards.filter((g) => g !== blockedGuard));
  });

  it("a disabled guard never refuses the call it would refuse", () => {
    const input: KernelInput = {
      task: "send",
      blockedTools: ["web-search"],
      availableToolSchemas: [{ name: "web-search", description: "Search the web", parameters: [] }],
    };
    const tc = call("web-search", { query: "x" });
    const on = checkToolCall(activeGuards(input.harness))(tc, state(), input);
    expect(on.pass).toBe(false);
    if (!on.pass) expect(on.guard).toBe("blocked_guard");

    const offInput: KernelInput = { ...input, harness: resolveHarnessConfig({ disabledGuards: ["blocked_guard"] }) };
    expect(checkToolCall(activeGuards(offInput.harness))(tc, state(), offInput).pass).toBe(true);
  });

  it("write_before_read_guard is switched off at its own round-level wrapper", () => {
    const task = "Two files, notes-1.txt and notes-2.txt, each contain one integer. For each notes-N.txt, write out-N.txt containing exactly double that integer.";
    const read = call("file-read", { path: "notes-2.txt" });
    const write = { ...call("file-write", { path: "out-2.txt", content: "?" }), id: "c-write" };
    const round = [read, write];
    const on: KernelInput = { task };
    const refused = withRoundReadFirst(checkToolCall([]), round, state())(write, state(), on);
    expect(refused.pass).toBe(false);
    if (!refused.pass) expect(refused.guard).toBe("write_before_read_guard");

    const off: KernelInput = { task, harness: resolveHarnessConfig({ disabledGuards: ["write_before_read_guard"] }) };
    expect(withRoundReadFirst(checkToolCall([]), round, state())(write, state(), off).pass).toBe(true);
  });
});

describe("disabled guards: a kernel run", () => {
  const blockedRun = (disabled?: readonly string[]) =>
    Effect.runPromise(
      executeReActKernel({
        task: "Send a message",
        maxIterations: 2,
        blockedTools: ["signal/send_message_to_user"],
        ...(disabled !== undefined ? { harness: resolveHarnessConfig({ disabledGuards: disabled }) } : {}),
      }).pipe(
        Effect.provide(
          TestLLMServiceLayer([
            { match: "Task:", toolCall: { name: "signal/send_message_to_user", args: { recipient: "+123", message: "hi" } } },
          ]),
        ),
      ),
    );

  it("default: the blocked guard refuses the call", async () => {
    const result = await blockedRun();
    expect(result.steps.some((s) => s.type === "observation" && s.content.includes("BLOCKED"))).toBe(true);
  });

  it("blocked_guard disabled: act never refuses the call with it", async () => {
    const result = await blockedRun(["blocked_guard"]);
    expect(result.steps.some((s) => s.type === "observation" && s.content.includes("BLOCKED"))).toBe(false);
  });
});
