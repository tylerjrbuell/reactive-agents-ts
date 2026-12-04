// Run: bun run repo test packages/llm-provider/tests/gemini-contents-repair.test.ts
//
// Cortex chat session switched provider mid-session; the foreign history went
// to gemini-flash-lite-latest and came back `400 INVALID_ARGUMENT`. Zero-token
// pins: every wire request built from a foreign history satisfies Gemini's
// content rules, and a 400 carries a one-line request shape.

import { describe, expect, it, mock } from "bun:test";
import { Effect, Layer } from "effect";
import type { LLMMessage } from "../src/types.js";
import { geminiContentPolicy, toGeminiContents, type GeminiContent } from "../src/providers/gemini-messages.js";
import { summarizeGeminiRequestShape } from "../src/providers/gemini-contents-repair.js";

const wire = (msgs: LLMMessage[]): GeminiContent[] =>
  toGeminiContents(msgs, geminiContentPolicy("gemini-flash-lite-latest")).contents;

/** Gemini's content rules; returns violations. */
const violations = (contents: readonly GeminiContent[]): string[] => {
  const v: string[] = [];
  contents.forEach((c, i) => {
    if (c.parts.length === 0) v.push(`content ${i} has no parts`);
    for (const p of c.parts) if ("text" in p && p.text.trim() === "") v.push(`content ${i} has empty text`);
    const calls = c.parts.filter((p) => "functionCall" in p) as { functionCall: { name: string } }[];
    const resps = c.parts.filter((p) => "functionResponse" in p) as { functionResponse: { name: string } }[];
    const next = contents[i + 1];
    if (calls.length > 0) {
      const nextResps = (next?.parts ?? []).filter((p) => "functionResponse" in p) as {
        functionResponse: { name: string };
      }[];
      if (next?.role !== "user" || nextResps.length !== calls.length) v.push(`calls at ${i} not answered one-to-one`);
      else if (calls.some((cl, k) => nextResps[k]!.functionResponse.name !== cl.functionCall.name))
        v.push(`call/response names differ at ${i}`);
    }
    if (resps.length > 0) {
      const prev = contents[i - 1];
      if (prev === undefined || !prev.parts.some((p) => "functionCall" in p)) v.push(`orphan response at ${i}`);
    }
  });
  return v;
};

const toolUse = (id: string, name: string) => ({ type: "tool_use" as const, id, name, input: { a: 1 } });

describe("toGeminiContents repairs foreign histories", () => {
  it("parallel tool results merge into one user content answering both calls", () => {
    const c = wire([
      { role: "user", content: "go" },
      { role: "assistant", content: [toolUse("1", "a"), toolUse("2", "b")] },
      { role: "tool", toolCallId: "1", toolName: "a", content: "ra" },
      { role: "tool", toolCallId: "2", toolName: "b", content: "rb" },
      { role: "user", content: "thanks" },
    ]);
    expect(violations(c)).toEqual([]);
    // user "go", model with two calls, ONE user content answering both, user "thanks".
    expect(c).toHaveLength(4);
    expect(c[2]?.parts.filter((p) => "functionResponse" in p)).toHaveLength(2);
  });

  it("tool result without toolName takes the name of its call by id", () => {
    const c = wire([
      { role: "user", content: "go" },
      { role: "assistant", content: [toolUse("1", "web-search")] },
      { role: "tool", toolCallId: "1", content: "r" },
    ]);
    expect(violations(c)).toEqual([]);
    expect(JSON.stringify(c)).toContain('"name":"web-search"');
    expect(JSON.stringify(c)).not.toContain("unknown_tool");
  });

  it("tool result whose call is unknown becomes text, not an orphan functionResponse", () => {
    const c = wire([
      { role: "user", content: "go" },
      { role: "tool", toolCallId: "zzz", toolName: "a", content: "r" },
      { role: "user", content: "next" },
    ]);
    expect(violations(c)).toEqual([]);
    expect(JSON.stringify(c)).not.toContain("functionResponse");
  });

  it("assistant tool call with no result becomes text", () => {
    const c = wire([
      { role: "user", content: "go" },
      { role: "assistant", content: [toolUse("1", "a")] },
      { role: "user", content: "never mind" },
    ]);
    expect(violations(c)).toEqual([]);
    expect(JSON.stringify(c)).not.toContain("functionCall");
  });

  it("empty assistant content and whitespace text parts are dropped; system turns vanish", () => {
    const c = wire([
      { role: "system", content: "sys" },
      { role: "user", content: "one" },
      { role: "assistant", content: "" },
      { role: "assistant", content: [{ type: "text", text: "  " }] },
      { role: "user", content: "two" },
    ]);
    expect(violations(c)).toEqual([]);
    expect(c.map((x) => x.role)).toEqual(["user", "user"]);
  });

  it("mixed unanswered call and answered call: the unanswered one becomes text, positions pair", () => {
    const c = wire([
      { role: "user", content: "go" },
      { role: "assistant", content: [toolUse("1", "a"), toolUse("2", "b")] },
      { role: "tool", toolCallId: "2", toolName: "b", content: "rb" },
    ]);
    expect(violations(c)).toEqual([]);
    expect(JSON.stringify(c)).toContain("[called tool a with");
  });
});

describe("summarizeGeminiRequestShape", () => {
  it("lists roles, tools, thinking and no prompt text", () => {
    const contents = wire([
      { role: "user", content: "SECRET-PROMPT" },
      { role: "assistant", content: [toolUse("1", "a")] },
      { role: "tool", toolCallId: "1", toolName: "a", content: "SECRET-RESULT" },
      { role: "user", content: "again" },
    ]);
    const s = summarizeGeminiRequestShape(
      "gemini-flash-lite-latest",
      contents,
      { thinkingConfig: { thinkingBudget: 0 }, tools: [{ functionDeclarations: [{}, {}] }] },
    );
    expect(s).toContain("roles=U,C,F,U");
    expect(s).toContain("tools=2");
    expect(s).toContain("thinking=on");
    expect(s).toContain("model=gemini-flash-lite-latest");
    expect(s).not.toContain("SECRET");
  });
});

// ─── Provider-level: a 400 error carries the shape ───

const mockGenerateContent = mock(async (_opts: unknown): Promise<never> => {
  throw Object.assign(new Error('{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}'), { status: 400 });
});
mock.module("@google/genai", () => ({
  GoogleGenAI: class {
    models = {
      generateContent: mockGenerateContent,
      generateContentStream: mockGenerateContent,
      embedContent: mockGenerateContent,
    };
  },
}));

describe("Gemini 400 carries a request shape", () => {
  it("complete() error keeps Gemini's text and appends the shape", async () => {
    const mod = await import("../src/index.js");
    const config = mod.LLMConfig.of({
      defaultProvider: "gemini",
      defaultModel: "gemini-flash-lite-latest",
      googleApiKey: "test-api-key",
      embeddingConfig: { model: "gemini-embedding-001", dimensions: 4, provider: "openai", batchSize: 100 },
      supportsPromptCaching: false,
      maxRetries: 1,
      timeoutMs: 30_000,
      defaultMaxTokens: 1024,
      defaultTemperature: 0.7,
    });
    const layer = mod.GeminiProviderLive.pipe(Layer.provide(Layer.succeed(mod.LLMConfig, config)));
    const err = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const llm = yield* mod.LLMService;
          return yield* llm.complete({
            messages: [{ role: "user", content: "SECRET-PROMPT" }],
            model: { provider: "gemini", model: "gemini-flash-lite-latest" },
          });
        }).pipe(Effect.provide(layer)),
      ),
    );
    const message = (err as { message: string }).message;
    expect(message).toContain("invalid argument");
    expect(message).toContain("[request shape: model=gemini-flash-lite-latest");
    expect(message).toContain("roles=U");
    expect(message).not.toContain("SECRET");
  });
});
