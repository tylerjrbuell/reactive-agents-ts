// Run: bun test packages/reasoning/tests/assembly/compact-history-wire-units.test.ts --timeout 20000
//
// I5 (wiki/Research/Harness-Reports/2026-12-01-context-economy-system-map.md):
// compactHistoryStage subtracted the kernel `ToolSchema` JSON (6.5-8.6x the
// wire) from the message limit. With the 40 fixture Notion tools visible at a
// 32K window the limit fell to its 2,000-char floor and history starved. The
// limit now bills tool schemas with the schema budget's own function and unit
// (`wireSchemaCost`, wire tokens of what ships).
//
// RED-ON-CUT (run 2026-12-01, restored after): `messageLimitChars` billing
// `JSON.stringify(c.toolSchemas).length` chars again -> all three cells fail
// (limit 2000; a 30K-char thread compacts).
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mcpInputSchemaToParameters } from "@reactive-agents/tools";
import { compactHistoryStage, messageLimitChars, MIN_MESSAGE_CHARS } from "../../src/assembly/stages/compact-history.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { budgetCost, resolveCapability, PROJECTION_OUTPUT_BUDGET } from "../../src/assembly/capability.js";
import { emptyTrace } from "../../src/assembly/trace.js";
import type { AssemblyCtx } from "../../src/assembly/assembly-ctx.js";
import type { ProviderRequest } from "../../src/assembly/types.js";
import { wireSchemaCost, wireToolProfile } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { sanitizeToolName } from "../../src/kernel/capabilities/attend/context-utils.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

interface FixtureTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

// The bench fixture (committed): read as data, no code dependency on benchmarks.
const FIXTURE = join(import.meta.dir, "../../../benchmarks/src/context-starvation/notion-tools.json");
const catalog = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { readonly tools: readonly FixtureTool[] }).tools;

/** tool-service.ts MCP registration, display-sanitized the way buildThinkProviderRequest feeds project(). */
const NOTION: readonly ToolSchema[] = catalog.map((t) => ({
  name: sanitizeToolName(`notion/${t.name}`),
  description: `[notion/${t.name}] ${t.description}`,
  parameters: [...mcpInputSchemaToParameters(t.inputSchema)],
}));

const WINDOW = 32768;
const SYSTEM = "s".repeat(4000);

/** The local tier at 32K: compact wire profile, native FC. */
const ctx = (messages: ProviderRequest["messages"] = []): AssemblyCtx => {
  const capability = resolveCapability({ window: WINDOW, outputBudget: PROJECTION_OUTPUT_BUDGET, dialect: "native-fc", tier: "local" });
  return {
    log: new EventLog(),
    capability,
    store: new ResultStore(),
    persona: { system: SYSTEM },
    tools: { schemas: NOTION, detail: "names-and-types" },
    systemPrompt: SYSTEM,
    messages,
    toolSchemas: NOTION,
    trace: emptyTrace(capability),
  };
};

describe("compactHistoryStage message limit bills tool schemas in wire units (I5)", () => {
  it("the 40-tool fixture at 32K leaves the thread well above the floor", () => {
    expect(NOTION.length).toBe(40);
    // The kernel JSON alone exceeds the whole input budget in the ×4 chars proxy:
    // the old measure could only return the floor.
    expect(JSON.stringify(NOTION).length).toBeGreaterThan((WINDOW - PROJECTION_OUTPUT_BUDGET) * 4);
    expect(messageLimitChars(ctx())).toBeGreaterThan(25 * MIN_MESSAGE_CHARS);
  });

  it("uses the schema budget's function and unit: wire tokens x 4 chars", () => {
    const cost = wireSchemaCost(wireToolProfile("names-and-types", undefined), { nativeFC: true });
    const wireTokens = budgetCost(NOTION, { tokens: 0, cost });
    expect(messageLimitChars(ctx())).toBe((WINDOW - PROJECTION_OUTPUT_BUDGET - wireTokens) * 4 - SYSTEM.length);
  });

  it("a 30K-char thread is not compacted", () => {
    const messages: ProviderRequest["messages"] = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `turn ${i} `.padEnd(3000, "x"),
    }));
    const out = compactHistoryStage(ctx(messages));
    expect(out.messages).toEqual(messages);
    expect(out.trace.stages.at(-1)).toEqual({ name: "compactHistory", note: "under limit, no-op" });
  });
});
