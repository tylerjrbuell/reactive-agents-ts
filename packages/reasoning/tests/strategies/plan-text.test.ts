import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { executeToolAndObserve } from "../../src/kernel/capabilities/act/tool-observe.js";

/**
 * A plan's tool step feeds prompts that have no tools, and its result is not in
 * any scratchpad. So its bounded text must not point at a key or a file: the
 * model could not read either, and might invent the rest.
 */
describe("a plan step's bounded result", () => {
  const bounded = (result: unknown, budget: number) =>
    Effect.runPromise(
      executeToolAndObserve(
        Option.some({
          execute: () => Effect.succeed({ success: true, result }),
          getTool: () => Effect.succeed({ parameters: [] }),
          listTools: () => Effect.succeed([]),
        }),
        { toolName: "list_commits", args: {} },
        {
          iteration: 0,
          phase: "act",
          strategy: "plan-execute-reflect",
          callId: "s1",
          state: {
            taskId: "t", strategy: "plan-execute-reflect", kernelType: "react", steps: [], toolsUsed: new Set<string>(),
            iteration: 0, tokens: 0, status: "acting", output: null, error: null, meta: {},
          },
          schemas: ["recall", "file-read"].map((name) => ({ name, description: name, parameters: [] })),
        },
        { compression: { budget } },
      ),
    );

  it("names no recall key and no file when it is cut, and says how much is missing", async () => {
    const commits = JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ sha: `sha${i}`, message: `commit ${i}` })));
    const { content } = await bounded(commits, 2000);
    expect(content.length).toBeLessThan(2100);
    expect(content).toContain("chars omitted");
    expect(content).toContain("commit 299");
    expect(content).not.toMatch(/recall|file-read|_tool_result_|\.rax\//);
  });

  it("is the exact result when it fits", async () => {
    const plain = "Step produced: 42 widgets, all green.";
    expect((await bounded(plain, 2000)).content).toBe(plain);
  });
});
