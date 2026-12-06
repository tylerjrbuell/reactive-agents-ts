// Run: bun test packages/llm-provider/tests/stop-reason-cut-off-seam.test.ts
//
// Seam pin for the shared cut-off rule (params/stop-reason.ts): a provider
// signal that the output was cut off at the output budget wins over tool_use.
// Cortex run 3861uq522ty49 (openai gpt-6-luna) wrote a file inside a
// file-write call; every reply hit the 2000-token output budget with the
// arguments cut mid-JSON, but openai.ts reported `tool_use`, so the kernel's
// max_tokens escalation never ran and the cut call ran with `{}` arguments.

import { describe, it, expect } from "bun:test";
import {
  isCutOff,
  markCutOffToolCalls,
  resolveStopReason,
} from "../src/params/stop-reason.js";

describe("isCutOff — provider cut-off tokens", () => {
  it("knows each provider's cut-off token", () => {
    for (const p of ["openai", "groq", "xai", "litellm", "ollama"]) {
      expect(isCutOff("length", p)).toBe(true);
    }
    expect(isCutOff("max_tokens", "anthropic")).toBe(true);
    expect(isCutOff("MAX_TOKENS", "gemini")).toBe(true);
  });

  it("is false for clean finishes, absent tokens and unknown providers", () => {
    expect(isCutOff("stop", "openai")).toBe(false);
    expect(isCutOff("tool_calls", "openai")).toBe(false);
    expect(isCutOff("tool_use", "anthropic")).toBe(false);
    expect(isCutOff("STOP", "gemini")).toBe(false);
    expect(isCutOff(undefined, "openai")).toBe(false);
    expect(isCutOff(null, "ollama")).toBe(false);
    expect(isCutOff("length", "some-future-provider")).toBe(false);
  });
});

describe("resolveStopReason — cut-off beats tool_use", () => {
  it("a cut-off token with tool calls is max_tokens, not tool_use", () => {
    expect(resolveStopReason("length", "openai", true)).toBe("max_tokens");
    expect(resolveStopReason("length", "litellm", true)).toBe("max_tokens");
    expect(resolveStopReason("length", "ollama", true)).toBe("max_tokens");
    expect(resolveStopReason("MAX_TOKENS", "gemini", true)).toBe("max_tokens");
  });

  it("a cut-off token without tool calls is max_tokens (gemini included)", () => {
    expect(resolveStopReason("length", "openai", false)).toBe("max_tokens");
    expect(resolveStopReason("MAX_TOKENS", "gemini", false)).toBe("max_tokens");
  });

  it("a normal finish with tool calls stays tool_use", () => {
    expect(resolveStopReason("tool_calls", "openai", true)).toBe("tool_use");
    expect(resolveStopReason("stop", "ollama", true)).toBe("tool_use");
    expect(resolveStopReason("STOP", "gemini", true)).toBe("tool_use");
    expect(resolveStopReason(undefined, "litellm", true)).toBe("tool_use");
  });

  it("other tokens without tool calls keep the table mapping", () => {
    expect(resolveStopReason("stop", "openai", false)).toBe("end_turn");
    expect(resolveStopReason("STOP", "gemini", false)).toBe("end_turn");
    expect(resolveStopReason(undefined, "ollama", false)).toBe("end_turn");
  });
});

describe("markCutOffToolCalls — partial calls are marked", () => {
  const calls = [
    { id: "a", name: "file-read", input: { path: "x" } },
    { id: "b", name: "file-write", input: {} },
  ];

  it("marks only the last call of a cut-off reply", () => {
    const out = markCutOffToolCalls(calls, "max_tokens");
    expect(out?.[0]?.truncated).toBeUndefined();
    expect(out?.[1]?.truncated).toBe(true);
    expect(out?.[1]?.input).toEqual({});
  });

  it("marks the last call when its raw arguments are cut mid-JSON", () => {
    const out = markCutOffToolCalls(calls, "max_tokens", '{"path":"a.ts","content":"exp');
    expect(out?.[1]?.truncated).toBe(true);
  });

  it("does not mark a last call whose raw arguments parse whole", () => {
    const out = markCutOffToolCalls(calls, "max_tokens", '{"path":"a.ts"}');
    expect(out?.every((c) => c.truncated === undefined)).toBe(true);
  });

  it("leaves calls of a reply that was not cut off untouched", () => {
    expect(markCutOffToolCalls(calls, "tool_use")).toBe(calls);
    expect(markCutOffToolCalls(undefined, "max_tokens")).toBeUndefined();
    expect(markCutOffToolCalls([], "max_tokens")).toEqual([]);
  });
});
