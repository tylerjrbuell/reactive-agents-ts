// Run: bun test packages/reasoning/tests/assembly/compact-history-wire-units.test.ts --timeout 20000
//
// I5 (wiki/Research/Harness-Reports/2026-12-01-context-economy-system-map.md):
// compactHistoryStage subtracted the kernel `ToolSchema` JSON (6.5-8.6x the
// wire) from the message limit, so 40 Notion tools at a 32K window drove the
// limit to its floor and starved history. Since the tool schema allocator
// (2026-12-01) compaction keeps no estimate of its own: it reserves exactly
// the tokens the allocator spent on the tools array (`tools.schemaTokens`,
// `ToolSchemaAllocation.spent`), which think passes through
// `buildThinkProviderRequest`.
//
// RED-ON-CUT (run 2026-12-01, restored after): `messageLimitChars` ignoring
// `c.tools.schemaTokens` -> "reserves exactly the allocator's spend" fails;
// `buildThinkProviderRequest` dropping its `schemaTokens` argument -> the
// think-seam cell fails.
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mcpInputSchemaToParameters } from "@reactive-agents/tools";
import {
  compactHistoryStage,
  DEFAULT_COMPACTION_TRIGGER_RATIO,
  messageLimitChars,
  MIN_MESSAGE_CHARS,
} from "../../src/assembly/stages/compact-history.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability, PROJECTION_OUTPUT_BUDGET } from "../../src/assembly/capability.js";
import { emptyTrace } from "../../src/assembly/trace.js";
import type { AssemblyCtx } from "../../src/assembly/assembly-ctx.js";
import type { ProviderRequest } from "../../src/assembly/types.js";
import { schemaCostFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { buildThinkProviderRequest } from "../../src/kernel/capabilities/reason/build-think-provider-request.js";
import { sanitizeToolName } from "../../src/kernel/capabilities/attend/context-utils.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";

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
/** What the allocator spends shipping the top-ranked Notion slice within a 4K budget. */
const SPENT = NOTION.slice(0, 4).reduce((n, t) => n + schemaCostFor({ nativeFC: true }).full(t), 0);

/** `schemaTokens: null` builds a context with no allocator spend at all. */
const ctx = (messages: ProviderRequest["messages"] = [], schemaTokens: number | null = SPENT): AssemblyCtx => {
  const capability = resolveCapability({ window: WINDOW, outputBudget: PROJECTION_OUTPUT_BUDGET, dialect: "native-fc", tier: "local" });
  return {
    log: new EventLog(),
    capability,
    store: new ResultStore(),
    persona: { system: SYSTEM },
    tools: { schemas: NOTION, detail: "names-and-types", ...(schemaTokens !== null ? { schemaTokens } : {}) },
    systemPrompt: SYSTEM,
    messages,
    toolSchemas: NOTION,
    trace: emptyTrace(capability),
  };
};

describe("compactHistoryStage reserves the tool schema allocator's spend (I5)", () => {
  it("the 40-tool fixture at 32K leaves the thread well above the floor", () => {
    expect(NOTION.length).toBe(40);
    // The kernel JSON alone exceeds the whole input budget in the x4 chars proxy:
    // the old measure could only return the floor.
    expect(JSON.stringify(NOTION).length).toBeGreaterThan((WINDOW - PROJECTION_OUTPUT_BUDGET) * 4);
    expect(messageLimitChars(ctx())).toBeGreaterThan(20 * MIN_MESSAGE_CHARS);
  });

  it("reserves exactly the allocator's spend: wire tokens x 4 chars, scaled by default trigger ratio", () => {
    const scale = (raw: number) => Math.floor(raw * DEFAULT_COMPACTION_TRIGGER_RATIO);
    expect(messageLimitChars(ctx())).toBe(scale((WINDOW - PROJECTION_OUTPUT_BUDGET - SPENT) * 4 - SYSTEM.length));
    expect(messageLimitChars(ctx([], 1234))).toBe(scale((WINDOW - PROJECTION_OUTPUT_BUDGET - 1234) * 4 - SYSTEM.length));
    // No allocator (a request with no tools array): nothing reserved for tools.
    expect(messageLimitChars(ctx([], null))).toBe(scale((WINDOW - PROJECTION_OUTPUT_BUDGET) * 4 - SYSTEM.length));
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

describe("think's request seam carries the spend to compaction", () => {
  // A thread just over the limit when 20K tokens are reserved for tools, well under it with none.
  const long = "x".repeat(40_000);
  const withThread: KernelState = {
    taskId: "t", strategy: "reactive", kernelType: "react", steps: [], toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(), iteration: 0, tokens: 0, cost: 0, status: "thinking", output: null,
    error: null, llmCalls: 0, meta: {}, controllerDecisionLog: [],
    messages: [{ role: "user", content: long }, { role: "assistant", content: long }, { role: "user", content: "go on" }],
  };

  it("a large spend compacts the thread; the same request without tools does not", () => {
    const heavy = buildThinkProviderRequest(withThread, CONTEXT_PROFILES.mid, "sys", NOTION, "task", undefined, "native-fc", undefined, undefined, false, undefined, 20_000);
    const none = buildThinkProviderRequest(withThread, CONTEXT_PROFILES.mid, "sys", NOTION, "task", undefined, "native-fc", undefined, undefined, false, undefined, 0);
    expect(heavy.trace.compaction).toBeDefined();
    expect(none.trace.compaction).toBeUndefined();
  });

  it("a withheld call reserves nothing, whatever the spend", () => {
    const withheld = buildThinkProviderRequest(withThread, CONTEXT_PROFILES.mid, "sys", NOTION, "task", undefined, "native-fc", undefined, undefined, true, undefined, 20_000);
    expect(withheld.trace.compaction).toBeUndefined();
  });
});
