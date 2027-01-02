import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import {
  MemoryExtractor,
  MemoryExtractorLive,
  MemoryExtractorTier2Live,
} from "../src/index.js";
import { createMemoryLayer } from "../src/runtime.js";
import type { MemoryLLM } from "../src/index.js";

const testMessages = [
  { role: "user", content: "What is the capital of France?" },
  {
    role: "assistant",
    content:
      "The capital of France is Paris, which is also the largest city in the country. It has been the capital since the 10th century.",
  },
  { role: "user", content: "What about Germany?" },
  {
    role: "assistant",
    content:
      "The capital of Germany is Berlin. Berlin has been the capital since reunification in 1990.",
  },
];

describe("MemoryExtractor — Tier 1 (Heuristic)", () => {
  it("extracts semantic entries from assistant messages", async () => {
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorLive),
      ),
    );

    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.agentId).toBe("test-agent");
      expect(e.importance).toBe(0.5); // Tier 1 hardcodes 0.5
      expect(e.content.length).toBeGreaterThan(30);
    }
  });

  it("extracts episodic entries from all messages", async () => {
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractEpisodic("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorLive),
      ),
    );

    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.agentId).toBe("test-agent");
      expect(e.eventType).toBe("observation");
    }
  });
});

describe("MemoryExtractor — Tier 2 (LLM-Enhanced)", () => {
  const mockLLM: MemoryLLM = {
    complete: ({ messages }) =>
      Effect.succeed({
        content: JSON.stringify([
          {
            content: "The capital of France is Paris",
            importance: 0.7,
            tags: ["geography", "france"],
          },
          {
            content: "Berlin is the capital of Germany since reunification in 1990",
            importance: 0.8,
            tags: ["geography", "germany"],
          },
        ]),
        usage: { totalTokens: 150 },
      }),
  };

  it("extracts semantic entries with LLM-scored importance", async () => {
    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(mockLLM)),
      ),
    );

    expect(entries.length).toBe(2);
    expect(entries[0]!.importance).toBe(0.7);
    expect(entries[0]!.tags).toEqual(["geography", "france"]);
    expect(entries[1]!.importance).toBe(0.8);
    expect(entries[1]!.tags).toEqual(["geography", "germany"]);
  });

  it("clamps importance to 0-1 range", async () => {
    const clampLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            { content: "Out of range importance value for testing purposes", importance: 1.5, tags: [] },
            { content: "Negative importance value for edge case testing check", importance: -0.3, tags: [] },
          ]),
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(clampLLM)),
      ),
    );

    expect(entries[0]!.importance).toBe(1.0);
    expect(entries[1]!.importance).toBe(0);
  });

  it("falls back to heuristic on unparseable LLM response", async () => {
    const badLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({ content: "I don't know how to format JSON" }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(badLLM)),
      ),
    );

    // Falls back to Tier 1 — importance should be 0.5
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.importance).toBe(0.5);
    }
  });

  it("falls back to heuristic on LLM error", async () => {
    const failLLM: MemoryLLM = {
      complete: () => Effect.fail(new Error("API timeout")),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(failLLM)),
      ),
    );

    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.importance).toBe(0.5);
    }
  });

  it("handles markdown-fenced JSON response", async () => {
    const fencedLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: `Here are the extracted memories:\n\`\`\`json\n[{"content":"Paris is the capital of France","importance":0.75,"tags":["geography"]}]\n\`\`\``,
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(fencedLLM)),
      ),
    );

    expect(entries.length).toBe(1);
    expect(entries[0]!.importance).toBe(0.75);
    expect(entries[0]!.tags).toEqual(["geography"]);
  });

  it("skips entries with missing or short content", async () => {
    const partialLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            { content: "short", importance: 0.9, tags: [] },
            { content: "This is a valid memory entry with enough content", importance: 0.6, tags: ["valid"] },
            { importance: 0.5, tags: [] }, // no content
          ]),
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(partialLLM)),
      ),
    );

    expect(entries.length).toBe(1);
    expect(entries[0]!.tags).toEqual(["valid"]);
  });

  it("limits to 5 extracted memories", async () => {
    const manyLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify(
            Array.from({ length: 10 }, (_, i) => ({
              content: `Memory entry number ${i + 1} with enough content to pass the filter`,
              importance: 0.5 + i * 0.05,
              tags: [`tag-${i}`],
            })),
          ),
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(manyLLM)),
      ),
    );

    expect(entries.length).toBe(5);
  });

  it("passes responseFormat 'json', utility purpose 'extract', thinking: false, and bounded maxTokens (<= 256) to MemoryLLM.complete", async () => {
    const captured: Array<Parameters<MemoryLLM["complete"]>[0]> = [];
    const spyLLM: MemoryLLM = {
      complete: (req) => {
        captured.push(req);
        return Effect.succeed({
          content: JSON.stringify([
            {
              content: "The capital of France is Paris",
              importance: 0.7,
              tags: ["geography"],
            },
          ]),
        });
      },
    };

    await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(spyLLM)),
      ),
    );

    expect(captured.length).toBe(1);
    expect(captured[0]!.responseFormat).toBe("json");
    expect(captured[0]!.purpose).toBe("extract");
    expect(captured[0]!.thinking).toBe(false);
    expect(captured[0]!.maxTokens).toBeDefined();
    expect(captured[0]!.maxTokens!).toBeLessThanOrEqual(256);
  });

  it("parses wrapped JSON object { memories: [...] } returned by Ollama JSON mode", async () => {
    const wrappedLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify({
            memories: [
              {
                content: "The capital of France is Paris",
                importance: 0.75,
                tags: ["geography", "france"],
              },
            ],
          }),
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(wrappedLLM)),
      ),
    );

    expect(entries.length).toBe(1);
    expect(entries[0]!.content).toBe("The capital of France is Paris");
    expect(entries[0]!.importance).toBe(0.75);
    expect(entries[0]!.tags).toEqual(["geography", "france"]);
  });

  it("parses wrapped JSON object { items: [...] }", async () => {
    const itemsLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify({
            items: [
              {
                content: "Berlin has been the capital of Germany since 1990",
                importance: 0.8,
                tags: ["germany"],
              },
            ],
          }),
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(itemsLLM)),
      ),
    );

    expect(entries.length).toBe(1);
    expect(entries[0]!.importance).toBe(0.8);
    expect(entries[0]!.tags).toEqual(["germany"]);
  });

  it("returns empty array when LLM explicitly returns [] or { memories: [] }", async () => {
    for (const payload of ["[]", JSON.stringify({ memories: [] })]) {
      const emptyLLM: MemoryLLM = {
        complete: () => Effect.succeed({ content: payload }),
      };

      const entries = await Effect.runPromise(
        MemoryExtractor.pipe(
          Effect.flatMap((svc) =>
            svc.extractFromConversation("test-agent", testMessages),
          ),
          Effect.provide(MemoryExtractorTier2Live(emptyLLM)),
        ),
      );

      expect(entries).toEqual([]);
    }
  });

  it("unwraps a single bare JSON fact object returned by Ollama JSON mode", async () => {
    const singleObjLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify({
            content: "The capital of France is Paris",
            importance: 0.85,
            tags: ["geography", "france"],
          }),
        }),
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", testMessages),
        ),
        Effect.provide(MemoryExtractorTier2Live(singleObjLLM)),
      ),
    );

    expect(entries.length).toBe(1);
    expect(entries[0]!.content).toBe("The capital of France is Paris");
    expect(entries[0]!.importance).toBe(0.85);
    expect(entries[0]!.tags).toEqual(["geography", "france"]);
  }, 15000);

  it("unwraps a single fact object embedded in markdown fences or surrounding prose", async () => {
    const payloads = [
      `Here is the extracted fact:\n\`\`\`json\n{"content":"Berlin has been the capital of Germany since 1990","importance":0.9,"tags":["geography","germany"]}\n\`\`\``,
      `Extracted memory: {"content":"Berlin has been the capital of Germany since 1990","importance":0.9,"tags":["geography","germany"]} — saved.`,
    ];

    for (const payload of payloads) {
      const embeddedLLM: MemoryLLM = {
        complete: () => Effect.succeed({ content: payload }),
      };

      const entries = await Effect.runPromise(
        MemoryExtractor.pipe(
          Effect.flatMap((svc) =>
            svc.extractFromConversation("test-agent", testMessages),
          ),
          Effect.provide(MemoryExtractorTier2Live(embeddedLLM)),
        ),
      );

      expect(entries.length).toBe(1);
      expect(entries[0]!.content).toBe(
        "Berlin has been the capital of Germany since 1990",
      );
      expect(entries[0]!.importance).toBe(0.9);
      expect(entries[0]!.tags).toEqual(["geography", "germany"]);
    }
  }, 15000);

  it("falls back to Tier 1 heuristics for non-fact JSON objects", async () => {
    const nonFactPayloads = [
      JSON.stringify({ status: "ok", count: 0 }),
      JSON.stringify({ content: 12345, importance: 0.9, tags: ["bad"] }),
      JSON.stringify({ foo: "bar", empty: [] }),
    ];

    for (const payload of nonFactPayloads) {
      const nonFactLLM: MemoryLLM = {
        complete: () => Effect.succeed({ content: payload }),
      };

      const entries = await Effect.runPromise(
        MemoryExtractor.pipe(
          Effect.flatMap((svc) =>
            svc.extractFromConversation("test-agent", testMessages),
          ),
          Effect.provide(MemoryExtractorTier2Live(nonFactLLM)),
        ),
      );

      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries) {
        expect(e.importance).toBe(0.5);
        expect(e.tags).toEqual([]);
      }
    }
  }, 15000);
});

// ─── Date normalization regression tests ─────────────────────────────────────

describe("MemoryExtractor — date normalization", () => {
  it("replaces 'yesterday' with an absolute ISO date in extracted content", async () => {
    const messages = [
      { role: "user", content: "What happened?" },
      {
        role: "assistant",
        content:
          "Yesterday the team decided to migrate the entire database to PostgreSQL for performance reasons.",
      },
    ];

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("test-agent", messages)),
        Effect.provide(MemoryExtractorLive),
      ),
    );

    const allContent = entries.map((e) => e.content).join(" ");
    expect(allContent).not.toMatch(/\byesterday\b/i);
    expect(allContent).toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("replaces 'last week' with an absolute date expression in extracted content", async () => {
    const messages = [
      { role: "user", content: "What did we agree on?" },
      {
        role: "assistant",
        content:
          "Last week we agreed to use TypeScript strict mode for all new services going forward.",
      },
    ];

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("test-agent", messages)),
        Effect.provide(MemoryExtractorLive),
      ),
    );

    const allContent = entries.map((e) => e.content).join(" ");
    expect(allContent).not.toMatch(/\blast week\b/i);
    expect(allContent).toMatch(/week of \d{4}-\d{2}-\d{2}/);
  });

  it("replaces 'today' with an absolute ISO date in extracted content", async () => {
    const messages = [
      { role: "user", content: "What was decided today?" },
      {
        role: "assistant",
        content:
          "Today the architecture review concluded that the monolith should be split into services.",
      },
    ];

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("test-agent", messages)),
        Effect.provide(MemoryExtractorLive),
      ),
    );

    const allContent = entries.map((e) => e.content).join(" ");
    expect(allContent).not.toMatch(/\btoday\b/i);
    expect(allContent).toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("leaves content without relative date references unchanged", async () => {
    const messages = [
      { role: "user", content: "What is the rule?" },
      {
        role: "assistant",
        content:
          "All pull requests must be reviewed by at least two engineers before merging to main branch.",
      },
    ];

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) => svc.extractFromConversation("test-agent", messages)),
        Effect.provide(MemoryExtractorLive),
      ),
    );

    expect(entries.length).toBeGreaterThan(0);
    // Content preserved as-is (no spurious date injection)
    const allContent = entries.map((e) => e.content).join(" ");
    expect(allContent).toContain("pull requests");
  });

  it("normalizes dates in Tier 2 LLM extractor output", async () => {
    const mockLLM: MemoryLLM = {
      complete: () =>
        Effect.succeed({
          content: JSON.stringify([
            {
              content:
                "Yesterday the user set the deployment target to AWS us-east-1 for all services.",
              importance: 0.8,
              tags: ["deployment"],
            },
          ]),
          stopReason: "end_turn" as const,
          model: "test",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, estimatedCost: 0 },
        }),
      stream: () => Effect.succeed((async function* () {})()),
      embed: () => Effect.succeed([]),
      countTokens: () => Effect.succeed(0),
      getModelConfig: () => Effect.succeed({ model: "test", maxTokens: 1000 } as any),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({ supportsStructuredOutput: false, supportsJsonMode: false } as any),
      capabilities: { supportsToolCalling: false } as any,
    };

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("test-agent", [
            { role: "assistant", content: "Yesterday the user set the deployment target." },
          ]),
        ),
        Effect.provide(MemoryExtractorTier2Live(mockLLM)),
      ),
    );

    const allContent = entries.map((e) => e.content).join(" ");
    expect(allContent).not.toMatch(/\byesterday\b/i);
    expect(allContent).toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe("MemoryExtractor — Layer Integration", () => {
  it("createMemoryLayer includes MemoryExtractor (Tier 1)", async () => {
    const memoryLayer = createMemoryLayer("1", { agentId: "layer-test" });

    const entries = await Effect.runPromise(
      MemoryExtractor.pipe(
        Effect.flatMap((svc) =>
          svc.extractFromConversation("layer-test", testMessages),
        ),
        Effect.provide(memoryLayer),
      ),
    );

    // Should resolve without error (MemoryExtractor is in the layer)
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.agentId).toBe("layer-test");
    }
  });
});
