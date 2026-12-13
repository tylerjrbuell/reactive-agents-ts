// Run: bun run repo test packages/runtime/tests/run-stream-options-parity.test.ts
//
// Runtime parity pins surfaced by #314 Invariant 5 (CLI parity):
//   1. Calling `.withObservability({ verbosity })` after an earlier
//      `.withObservability({ file, logModelIO, checklist })` merges rather than
//      wiping the earlier fields (fixes `rax run` wiping an agent file's
//      observability options off-TTY).
//   2. Calling `.withDurableRuns()` after `.withDurableRuns({ dir, checkpointEvery })`
//      preserves the earlier options (fixes `rax run --agent file --durable`
//      wiping the agent file's durableRuns dir).
//   3. `runStream(task, { outputSchema, outputSchemaOptions })` honours
//      `onParseFail: "throw"`, `mode: "grounded"` (provenance/confidence),
//      and `abstainBelow` (omitting low-confidence optional fields).
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReactiveAgents, type AgentStreamEvent } from "../src/index.js";

const scratch = mkdtempSync(join(tmpdir(), "ra-stream-options-parity-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const collectStream = async (
  stream: AsyncIterable<AgentStreamEvent>,
): Promise<AgentStreamEvent[]> => {
  const events: AgentStreamEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
};

describe("runtime options parity for rax run (issue #314 I5)", () => {
  it("withObservability merges options across calls instead of wiping file/logModelIO/checklist", async () => {
    const logFile = join(scratch, "obs.jsonl");
    const builder = ReactiveAgents.create()
      .withName("obs-merge-test")
      .withProvider("test")
      .withObservability({ verbosity: "normal", file: logFile, logModelIO: true, checklist: true })
      .withObservability({ verbosity: "minimal" });

    const cfg = builder.toConfig();
    expect(cfg.observability?.verbosity).toBe("minimal");
    expect(cfg.observability?.file).toBe(logFile);
    expect(cfg.observability?.logModelIO).toBe(true);
    expect(cfg.observability?.checklist).toBe(true);

    const agent = await builder.build();
    try {
      await agent.run("hello");
      expect(existsSync(logFile)).toBe(true);
      expect(readFileSync(logFile, "utf8").trim().length).toBeGreaterThan(0);
    } finally {
      await agent.dispose();
    }
  }, 15_000);

  it("withDurableRuns preserves prior dir and checkpointEvery when called again with no args", () => {
    const dir = join(scratch, "durable");
    const cfg = ReactiveAgents.create()
      .withName("durable-merge-test")
      .withProvider("test")
      .withDurableRuns({ dir, checkpointEvery: 3 })
      .withDurableRuns()
      .toConfig();

    expect(cfg.durableRuns?.dir).toBe(dir);
    expect(cfg.durableRuns?.checkpointEvery).toBe(3);
  }, 15_000);

  it("runStream honours outputSchemaOptions.onParseFail: 'throw' by yielding StreamError", async () => {
    const schema = {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    } as const;

    const agent = await ReactiveAgents.create()
      .withName("stream-schema-throw")
      .withProvider("test")
      .withModel("test-model")
      .withTestScenario([{ text: "Just plain prose, no JSON at all" }])
      .build();

    try {
      const events = await collectStream(
        agent.runStream("Which city?", {
          outputSchema: schema,
          outputSchemaOptions: { onParseFail: "throw" },
        }),
      );
      const terminal = events.at(-1);
      expect(terminal?._tag).toBe("StreamError");
    } finally {
      await agent.dispose();
    }
  }, 15_000);

  it("runStream honours outputSchemaOptions.mode: 'grounded' by attaching provenance and confidence", async () => {
    const schema = {
      type: "object",
      properties: {
        city: { type: "string" },
        note: { type: "string" },
      },
      required: ["city"],
    } as const;

    const agent = await ReactiveAgents.create()
      .withName("stream-schema-grounded")
      .withProvider("test")
      .withModel("test-model")
      .withTestScenario([{ text: '{"city":"Oslo","note":"unverified"}' }])
      .build();

    try {
      const events = await collectStream(
        agent.runStream("Which city?", {
          outputSchema: schema,
          outputSchemaOptions: { mode: "grounded", abstainBelow: 0.9 },
        }),
      );
      const terminal = events.at(-1);
      expect(terminal?._tag).toBe("StreamCompleted");
      if (terminal?._tag === "StreamCompleted") {
        expect(terminal.object).toEqual({ city: "Oslo" });
        expect(terminal.confidence).toBeDefined();
        expect(terminal.provenance).toBeDefined();
        expect(terminal.abstained).toBeDefined();
        expect(terminal.abstained?.["note"]).toBeDefined();
      }
    } finally {
      await agent.dispose();
    }
  }, 15_000);
});
