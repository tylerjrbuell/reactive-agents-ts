// `LLMExchangeEmitted.response.timings`: the provider-measured load / prefill /
// decode / total split the kernel has emitted since 4d68cdcb7, now declared on
// the core event type. Type-level pins: old producers still compile, the new
// field is typed, and it survives a JSON round trip (the trace wire).
import { describe, it, expect } from "bun:test";
import type { AgentEvent, ProviderTimingsReport } from "../src/index.js";

type Exchange = Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;

const base: Exchange = {
  _tag: "LLMExchangeEmitted",
  taskId: "t1",
  iteration: 1,
  provider: "ollama",
  model: "m",
  requestKind: "complete",
  systemPrompt: undefined,
  messages: [],
  toolSchemaNames: [],
  response: { content: "ok" },
  timestamp: 1,
};

describe("LLMExchangeEmitted response timings", () => {
  it("an exchange without timings still type-checks (additive)", () => {
    expect(base.response.timings).toBeUndefined();
  });

  it("carries a partial or full timings split and survives JSON round trip", () => {
    const timings: ProviderTimingsReport = { loadMs: 12, prefillMs: 340, decodeMs: 900, totalMs: 1260 };
    const e: Exchange = { ...base, response: { ...base.response, timings } };
    const back = JSON.parse(JSON.stringify(e)) as Exchange;
    expect(back.response.timings).toEqual(timings);

    const partial: Exchange = { ...base, response: { ...base.response, timings: { totalMs: 5 } } };
    expect(partial.response.timings?.prefillMs).toBeUndefined();
  });

  it("accepts the llm-provider ProviderTimings shape structurally", () => {
    // Mirror of llm-provider's `ProviderTimingsSchema` decoded type (core may
    // not import llm-provider). If the two drift, this assignment stops compiling.
    type LlmProviderTimings = {
      readonly loadMs?: number | undefined;
      readonly prefillMs?: number | undefined;
      readonly decodeMs?: number | undefined;
      readonly totalMs?: number | undefined;
    };
    const fromProvider: LlmProviderTimings = { prefillMs: 1, decodeMs: 2 };
    const asCore: ProviderTimingsReport = fromProvider;
    expect(asCore.decodeMs).toBe(2);
  });
});

describe("LLMExchangeEmitted response usage", () => {
  it("an exchange without usage still type-checks (additive)", () => {
    expect(base.response.usage).toBeUndefined();
  });

  it("carries a full or partial usage object and survives JSON round trip", () => {
    const usage = { inputTokens: 120, outputTokens: 45, totalTokens: 165 } as const;
    const full: Exchange = { ...base, response: { ...base.response, usage } };
    const back = JSON.parse(JSON.stringify(full)) as Exchange;
    expect(back.response.usage).toEqual(usage);

    const partial: Exchange = {
      ...base,
      response: { ...base.response, usage: { inputTokens: 80 } },
    };
    expect(partial.response.usage?.inputTokens).toBe(80);
    expect(partial.response.usage?.outputTokens).toBeUndefined();
    expect(partial.response.usage?.totalTokens).toBeUndefined();
  });
});

describe("LLMExchangeEmitted systemPromptChars and availableSkillsChars", () => {
  it("an exchange without char telemetry still type-checks (additive)", () => {
    expect(base.systemPromptChars).toBeUndefined();
    expect(base.availableSkillsChars).toBeUndefined();
  });

  it("carries systemPromptChars and availableSkillsChars and survives JSON round trip", () => {
    const withBoth: Exchange = {
      ...base,
      systemPrompt: "truncated...",
      systemPromptTruncated: true,
      systemPromptChars: 12450,
      availableSkillsChars: 3820,
    };
    const back = JSON.parse(JSON.stringify(withBoth)) as Exchange;
    expect(back.systemPromptChars).toBe(12450);
    expect(back.availableSkillsChars).toBe(3820);

    const onlySystem: Exchange = { ...base, systemPromptChars: 512 };
    expect(onlySystem.systemPromptChars).toBe(512);
    expect(onlySystem.availableSkillsChars).toBeUndefined();

    const onlySkills: Exchange = { ...base, availableSkillsChars: 0 };
    expect(onlySkills.systemPromptChars).toBeUndefined();
    expect(onlySkills.availableSkillsChars).toBe(0);
  });
});
