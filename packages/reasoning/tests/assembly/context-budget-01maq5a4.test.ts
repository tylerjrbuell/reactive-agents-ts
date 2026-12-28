// Run: bun run repo test packages/reasoning/tests/assembly/context-budget-01maq5a4.test.ts
//
// Regression pin for trace 01MAQ5A4 (iter 11->12):
//   - window = 32768, thinking model on tier "mid" -> active wire outputBudget = 8000
//   - 12 web-search results + one 50,000-char older shell-execute result + 4,434-char latest recall
//
// Four compounding bugs caused a 6,000-token blind spot and wire output clamping:
//   1. fromKernelState hardcoded PROJECTION_OUTPUT_BUDGET=2000 instead of the active 8000 reserve.
//   2. keepWithinHeadroom un-compressed the 50,000-char older shell-execute result up to 1.0*inputBudget.
//   3. recencyBudgetCharsForWindow(32768) was 45,875 chars (35% of raw window, ignoring outputBudget).
//   4. compactionTriggerRatio defaulted to 1.0, allowing the assembled prompt to reach wire clamping.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project } from "../../src/assembly/project.js";
import { toLLMMessages } from "../../src/assembly/to-llm-messages.js";
import { textTokens, threadTokens } from "../../src/assembly/result-headroom.js";
import { preflightHeadTruncation } from "../../src/kernel/capabilities/reason/head-truncation-guard.js";
import { CONTEXT_PROFILES, type ContextProfile } from "../../src/context/context-profile.js";
import type { KernelState, KernelMessage } from "../../src/kernel/state/kernel-state.js";

const WINDOW = 32_768;
const ACTIVE_OUTPUT_BUDGET = 8_000;
const SCHEMA_TOKENS = 600;

const PROFILE: ContextProfile = {
  ...CONTEXT_PROFILES.mid,
  tier: "mid",
  maxTokens: WINDOW,
  thinkingModel: true,
};

const SCHEMAS = [
  { name: "web-search", description: "Search the web", parameters: [{ name: "query", type: "string", required: true }] },
  { name: "shell-execute", description: "Run shell command", parameters: [{ name: "command", type: "string", required: true }] },
  { name: "recall", description: "Recall stored result", parameters: [{ name: "key", type: "string", required: true }] },
] as const;

const WIRE_TOOLS = SCHEMAS.map((s) => ({
  name: s.name,
  description: s.description,
  inputSchema: { type: "object", properties: {} },
}));

function makeProse(chars: number, label: string): string {
  const unit = `[${label}] market analysis finding with verifiable citation data and numeric details. `;
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

function build01MAQ5A4State(webSearchCount: number): KernelState {
  const scratchpad = new Map<string, string>();
  const messages: KernelMessage[] = [
    { role: "user", content: "Research the top AI infrastructure trends and synthesize a comprehensive report." },
  ];

  for (let i = 1; i <= webSearchCount; i++) {
    const callId = `ws_${i}`;
    const storedKey = `_tool_result_${i}`;
    const payload = makeProse(3_200, `web-search-${i}`);
    scratchpad.set(storedKey, payload);
    messages.push(
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: callId, name: "web-search", arguments: { query: `trend ${i}` } }],
      },
      {
        role: "tool_result",
        toolCallId: callId,
        toolName: "web-search",
        content: payload.slice(0, 1200),
        storedKey,
      },
    );
  }

  // Older 50,000-char shell-execute result (stored in scratchpad)
  const shellKey = `_tool_result_${webSearchCount + 1}`;
  const shellPayload = makeProse(50_000, "shell-execute-dump");
  scratchpad.set(shellKey, shellPayload);
  messages.push(
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "sh_1", name: "shell-execute", arguments: { command: "cat report-dump.txt" } }],
    },
    {
      role: "tool_result",
      toolCallId: "sh_1",
      toolName: "shell-execute",
      content: shellPayload.slice(0, 1200),
      storedKey: shellKey,
    },
  );

  // Latest 4,434-char recall result
  const recallKey = `_tool_result_${webSearchCount + 2}`;
  const recallPayload = makeProse(4_434, "recall-chunk");
  scratchpad.set(recallKey, recallPayload);
  messages.push(
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "rec_1", name: "recall", arguments: { key: shellKey, start: 0, maxChars: 4500 } }],
    },
    {
      role: "tool_result",
      toolCallId: "rec_1",
      toolName: "recall",
      content: recallPayload,
      storedKey: recallKey,
    },
  );

  return {
    taskId: "01MAQ5A4",
    strategy: "reactive",
    kernelType: "react",
    steps: [],
    toolsUsed: new Set(["web-search", "shell-execute", "recall"]),
    scratchpad,
    iteration: 12,
    tokens: 0,
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 11,
    meta: {},
    controllerDecisionLog: [],
    messages,
  };
}

describe("01MAQ5A4 iter 11->12 context budget regression", () => {
  it("resolves active outputBudget (8000), bounds recencyBudgetChars, keeps 50K shell-execute compressed, and avoids wire output clamping", async () => {
    const state = build01MAQ5A4State(12);
    const systemText = makeProse(4_000, "system-persona");
    const assemblyInput = fromKernelState(
      state,
      PROFILE,
      { system: systemText },
      { schemas: SCHEMAS, schemaTokens: SCHEMA_TOKENS },
      "Research the top AI infrastructure trends and synthesize a comprehensive report.",
      undefined,
      "native-fc",
    );

    // 1. Real active output budget wired (mid 2000 + thinking allowance 6000 = 8000)
    expect(assemblyInput.capability.outputBudget).toBe(ACTIVE_OUTPUT_BUDGET);

    // 2. Recency budget tightened from 45,875 to a bounded fraction of inputBudget
    const inputBudget = WINDOW - ACTIVE_OUTPUT_BUDGET;
    expect(assemblyInput.capability.recencyBudgetChars).toBeLessThanOrEqual(32_000);
    expect(assemblyInput.capability.recencyBudgetChars).toBeLessThanOrEqual(Math.floor(inputBudget * 0.25 * 4));

    const out = project(assemblyInput);

    // 3. The 50,000-char older shell-execute result must NOT be un-compressed
    const shellMsg = out.request.messages.find((m) => m.role === "tool_result" && m.toolCallId === "sh_1");
    if (shellMsg !== undefined) {
      expect(typeof shellMsg.content === "string" ? shellMsg.content.length : 0).toBeLessThanOrEqual(
        assemblyInput.capability.recencyBudgetChars + 500,
      );
    }
    const shellTrace = out.trace.messages.find((m) => m.role === "tool_result" && m.tool === "shell-execute");
    if (shellTrace !== undefined) {
      expect(shellTrace.projection).toBe("preview+ref");
      expect(shellTrace.headroom).toBeUndefined();
    }

    // 4. Assembled prompt stays under window - outputBudget
    const promptTokens = textTokens(out.request.systemPrompt) + threadTokens(out.request.messages) + SCHEMA_TOKENS;
    expect(promptTokens).toBeLessThan(WINDOW - ACTIVE_OUTPUT_BUDGET);

    // 5. Wire head-truncation guard does NOT clamp outputBudget or fire shrink ladders
    const guard = await Effect.runPromise(
      preflightHeadTruncation({
        systemPrompt: out.request.systemPrompt,
        messages: toLLMMessages(out.request.messages),
        wireTools: WIRE_TOOLS,
        outputBudget: ACTIVE_OUTPUT_BUDGET,
        numCtx: WINDOW,
        requiredTools: [],
        relevantTools: [],
      }),
    );
    expect(guard.fired).toBe(false);
    expect(guard.outputClamped).toBe(false);
    expect(guard.outputBudget).toBe(ACTIVE_OUTPUT_BUDGET);
  });

  it("never un-compresses a 50,000-char older result even when window headroom is otherwise plentiful", () => {
    const state = build01MAQ5A4State(0);
    const assemblyInput = fromKernelState(
      state,
      PROFILE,
      { system: "You are a helpful assistant." },
      { schemas: SCHEMAS, schemaTokens: SCHEMA_TOKENS },
      "Summarize the shell dump.",
      undefined,
      "native-fc",
    );
    const out = project(assemblyInput);
    const shellMsg = out.request.messages.find((m) => m.role === "tool_result" && m.toolCallId === "sh_1");
    expect(shellMsg).toBeDefined();
    expect(typeof shellMsg!.content === "string" ? shellMsg!.content.length : 0).toBeLessThanOrEqual(
      assemblyInput.capability.recencyBudgetChars + 500,
    );
    const shellTrace = out.trace.messages.find((m) => m.role === "tool_result" && m.tool === "shell-execute");
    expect(shellTrace?.projection).toBe("preview+ref");
    expect(shellTrace?.headroom).toBeUndefined();
  });
});
