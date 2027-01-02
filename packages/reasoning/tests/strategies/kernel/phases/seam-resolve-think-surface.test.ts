// Quality program Task 5 (seam seeds, GH #260): direct-import behavioral pin
// for the `resolveThinkToolSurface` stage extracted from think.ts (#219).
// The existing think-pressure-gate.test.ts pins the pure predicate
// (`shouldNarrowToFinalAnswerOnly`) via the think.ts re-export; nothing pinned
// the STAGE's composition — the subtlest rule in the file: pressure-narrowing
// must REFUSE to fire while required tools are still pending (narrowing to
// final-answer-only while the harness demands `web-search` is an unsatisfiable
// state, per the stage's own banner comment). Fixtures follow the typed
// thinking-channel-consumption.test.ts recipe (zero casts).

import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { resolveThinkToolSurface } from "../../../../src/kernel/capabilities/reason/resolve-think-surface.js";
import {
  noopHooks,
  type KernelContext,
  type KernelState,
} from "../../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../../src/context/context-profile.js";
import { TextParseDriver } from "@reactive-agents/tools";
import { NO_TOOL_EVIDENCE } from "../../../../src/kernel/capabilities/verify/requirement-state.js";
import { withEvidence } from "../../../kernel/tool-evidence-fixture.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../../../src/kernel/envelope/run-envelope.js";

const WEB_SEARCH = {
  name: "web-search",
  description: "Search the web",
  parameters: { type: "object", properties: {} },
};

const FILE_WRITE = {
  name: "file-write",
  description: "Write a file",
  parameters: { type: "object", properties: {} },
};

/** Build a synthetic message large enough to exceed `mid`'s 0.85 pressure threshold (64k window). */
const PRESSURE_MESSAGES = [
  { role: "user" as const, content: "x".repeat(230_000) },
];

function makeState(overrides: Partial<KernelState> = {}): KernelState {
  const base: KernelState = {
    taskId: "seam-task",
    strategy: "reactive",
    kernelType: "react",
    steps: [],
    evidence: NO_TOOL_EVIDENCE,
    toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(),
    iteration: 1,
    tokens: 63000, // cumulative tokens across the run (must NOT drive single-turn pressure gate)
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 1,
    meta: { maxIterations: 10 },
    controllerDecisionLog: [],
    messages: PRESSURE_MESSAGES,
    ...overrides,
  };
  // `evidence` is re-derived from the steps, as transitionState would.
  return withEvidence(base);
}

function makeContext(input: Partial<KernelContext["input"]> = {}): KernelContext {
  return {
    input: {
      task: "search the web for something",
      availableToolSchemas: [WEB_SEARCH],
      harness: { lazyDisclosure: false }, // non-lazy arm: pressure narrowing applies here
      ...input,
    },
    profile: CONTEXT_PROFILES["mid"],
    compression: {
      enabled: false,
      maxResultChars: 4000,
      previewLines: 10,
      arrayPreviewItems: 5,
    },
    toolService: { _tag: "None" },
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
    memoryService: { _tag: "None" },
  };
}

function visibleNames(state: KernelState, context: KernelContext): Promise<string[]> {
  return Effect.runPromise(
    resolveThinkToolSurface({ state, context }).pipe(
      Effect.map((r) => r.toolSurface.visible.map((s) => s.name)),
    ),
  );
}

describe("resolveThinkToolSurface — pressure gate vs required-tools interplay", () => {
  it("REFUSES to narrow to final-answer-only while a required tool is still pending (pressure-critical state)", async () => {
    const names = await visibleNames(makeState(), makeContext({ requiredTools: ["web-search"] }));
    expect(names).toContain("web-search");
  });

  it("NARROWS to the clean-exit surface at pressure-critical token use when nothing is still required (contrast arm)", async () => {
    const names = await visibleNames(makeState(), makeContext({ requiredTools: [] }));
    expect(names).not.toContain("web-search");
  });

  it("keeps approved tools visible on resume when cumulative state.tokens > maxTokens but projected current-turn tokens < 0.5 * maxTokens", async () => {
    const state = makeState({
      tokens: 34_684, // cumulative across turns > 32,768 window (trace 01MAD9R2E2JS3XQ4GJP5MRR0VK)
      messages: [{ role: "user", content: "Write the crypto report to crypto-market-report.md" }],
    });
    const ctx: KernelContext = {
      ...makeContext({
        availableToolSchemas: [WEB_SEARCH, FILE_WRITE],
        requiredTools: [],
      }),
      profile: { ...CONTEXT_PROFILES["mid"], maxTokens: 32_768 },
    };
    const result = await Effect.runPromise(resolveThinkToolSurface({ state, context: ctx }));
    expect(result.pressureCritical).toBe(false);
    expect(result.toolSurface.visible.map((s) => s.name)).toContain("file-write");
    expect(result.toolSurface.callable.map((s) => s.name)).toContain("file-write");
  });
});

// v0.25 smoke run (2027-01-02): sibling worker sub-agents ran without the lazy
// MCP provider, so the `availableLazyServers` rail was absent, and the stage
// read "absent" as "zero lazy servers" and hid `load_mcp_server`.
describe("resolveThinkToolSurface — lazy MCP server rail", () => {
  const LOAD_MCP_SERVER = {
    name: "load_mcp_server",
    description: "Load a lazy MCP server",
    parameters: { type: "object", properties: {} },
  };
  const namesWith = (envelope: ReturnType<typeof buildRunEnvelope>): Promise<string[]> =>
    Effect.runPromise(
      provideTestEnvelope(
        resolveThinkToolSurface({
          state: makeState({ tokens: 0, messages: [{ role: "user", content: "search the web" }] }),
          context: makeContext({ availableToolSchemas: [WEB_SEARCH, LOAD_MCP_SERVER], requiredTools: [] }),
        }),
        envelope,
      ).pipe(Effect.map((r) => r.toolSurface.visible.map((s) => s.name))),
    );

  it("rail absent (unknown) keeps load_mcp_server; a rail returning [] (confirmed none) hides it", async () => {
    expect(await namesWith(buildRunEnvelope())).toContain("load_mcp_server");
    expect(await namesWith(buildRunEnvelope({ availableLazyServers: () => [] }))).not.toContain("load_mcp_server");
  });
});
