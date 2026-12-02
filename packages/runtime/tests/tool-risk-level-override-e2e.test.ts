// Run: bun test packages/runtime/tests/tool-risk-level-override-e2e.test.ts --timeout 20000
//
// The embedded-call rule, end to end, and `.withTools({ riskLevels })`.
//
// The text tool-call parser binds a call EMBEDDED in prose/code
// (`const x = fileRead("/abs")`) by the tool's declared effect first
// (packages/tools assistant-text-parser.ts): a read-only tool's call runs, a
// write tool's call is refused at any risk level, and a tool with no declared
// effect falls back to the riskLevel rule (runs only at "low"). The runtime
// forwards both `effect` and `riskLevel` into the kernel ToolSchema, so a
// user `riskLevels` override must flow from the builder to the parser: the
// same turn then resolves to a call AND that call executes (the tool's
// marker reaches the run's observations).
import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { withFileRoot } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/index.js";
import type { ReactiveAgentBuilder } from "../src/index.js";

const MARKER = "RISK-OVERRIDE-PROBE-7f3a";
const root = mkdtempSync(join(tmpdir(), "ra-risk-override-"));
const FILE = join(root, "probe.txt");
writeFileSync(FILE, MARKER, "utf8");
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A one-param custom tool whose result is the marker; effect set by `mutates`. */
const probeTool = (name: string, riskLevel: "low" | "medium", mutates?: boolean) => ({
  definition: {
    name,
    description: `Probe tool ${name}`,
    parameters: [{ name: "key", type: "string" as const, description: "Lookup key", required: true }],
    riskLevel,
    timeoutMs: 5_000,
    requiresApproval: false,
    source: "function" as const,
    ...(mutates !== undefined ? { mutatesExternalState: mutates } : {}),
  },
  handler: (_args: Record<string, unknown>) => Effect.succeed(MARKER),
});

/** No declared effect, built at "medium": the riskLevel rule decides. */
const lookupTool = probeTool("probe-lookup", "medium");
/** Declared writer at "low": its effect refuses the embedded call regardless. */
const writerTool = probeTool("probe-writer", "low", true);

type Turn = { readonly disposition: string; readonly callIds: readonly string[] };
type Step = {
  readonly type: string;
  readonly content?: string;
  readonly metadata?: { readonly assistantTurn?: Turn };
};

interface Outcome {
  readonly turn: Turn | undefined;
  /** Every observation step's content, joined: where a tool result lands. */
  readonly observations: string;
  readonly output: string;
  readonly success: boolean;
}

const runOnce = async (
  configure: (b: ReactiveAgentBuilder) => ReactiveAgentBuilder,
  embeddedCall: string,
): Promise<Outcome> => {
  const agent = await configure(ReactiveAgents.create().withReasoning())
    .withTestScenario([
      { text: `I will look it up:\n\n\`\`\`js\nconst x = ${embeddedCall}\n\`\`\`` },
      { text: "Done." },
    ])
    .withMaxIterations(2)
    .build();
  try {
    const r = await withFileRoot(root, () => agent.run(`Look up ${FILE} and report its contents.`));
    const steps = (r.metadata as { reasoningSteps?: readonly Step[] }).reasoningSteps ?? [];
    return {
      turn: steps.find((s) => s.type === "thought")?.metadata?.assistantTurn,
      observations: steps
        .filter((s) => s.type === "observation")
        .map((s) => s.content ?? "")
        .join("\n"),
      output: String(r.output ?? ""),
      success: r.success,
    };
  } finally {
    await agent.dispose();
  }
};

const FILE_READ_CALL = `fileRead(${JSON.stringify(FILE)})`;
const LOOKUP_CALL = `probeLookup(${JSON.stringify(FILE)})`;
const WRITER_CALL = `probeWriter(${JSON.stringify(FILE)})`;

/** A refused embedded call: unresolved, never executed, never delivered as the answer. */
const expectRefused = (o: Outcome, callText: string): void => {
  expect(o.turn?.disposition).toBe("unresolved");
  expect(o.turn?.callIds).toEqual([]);
  expect(o.observations).not.toContain(MARKER);
  expect(o.output).not.toContain(MARKER);
  expect(o.success && o.output.includes(callText.split("(")[0] + "(")).toBe(false);
};

describe("embedded-call rule: declared effect first", () => {
  it("runs an embedded file-read by default (built-in, declared read-only)", async () => {
    const o = await runOnce((b) => b.withTools({ builtins: ["file-read"] }), FILE_READ_CALL);
    expect(o.turn?.callIds).toEqual(["pseudo_file-read_0"]);
    expect(o.turn?.disposition).not.toBe("unresolved");
    expect(o.observations).toContain(MARKER);
  }, 20000);

  it("refuses an embedded call to a declared write tool, even at riskLevel low", async () => {
    const o = await runOnce((b) => b.withTools({ tools: [writerTool] }), WRITER_CALL);
    expectRefused(o, WRITER_CALL);
  }, 20000);

  it("refuses an embedded call to an undeclared-effect tool above riskLevel low", async () => {
    const o = await runOnce((b) => b.withTools({ tools: [lookupTool] }), LOOKUP_CALL);
    expectRefused(o, LOOKUP_CALL);
  }, 20000);
});

describe(".withTools({ riskLevels }) — undeclared-effect tools", () => {
  it("binds AND executes the embedded call when the user lowers its riskLevel", async () => {
    const o = await runOnce(
      (b) => b.withTools({ tools: [lookupTool], riskLevels: { "probe-lookup": "low" } }),
      LOOKUP_CALL,
    );
    expect(o.turn?.callIds).toEqual(["pseudo_probe-lookup_0"]);
    expect(o.turn?.disposition).not.toBe("unresolved");
    // Execution: the handler ran and its result reached the run.
    expect(o.observations).toContain(MARKER);
  }, 20000);

  it("riskLevels maps merge across .withTools() calls", async () => {
    const o = await runOnce(
      (b) =>
        b
          .withTools({ tools: [lookupTool], riskLevels: { "probe-lookup": "low" } })
          .withTools({ riskLevels: { "web-search": "high" } }),
      LOOKUP_CALL,
    );
    expect(o.turn?.callIds).toEqual(["pseudo_probe-lookup_0"]);
    expect(o.observations).toContain(MARKER);
  }, 20000);

  it("a riskLevels override does not let a declared write tool's embedded call run", async () => {
    const o = await runOnce(
      (b) => b.withTools({ tools: [writerTool], riskLevels: { "probe-writer": "low" } }),
      WRITER_CALL,
    );
    expectRefused(o, WRITER_CALL);
  }, 20000);
});
