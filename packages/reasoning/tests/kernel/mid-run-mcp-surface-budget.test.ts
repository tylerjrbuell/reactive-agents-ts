// Run: bun run repo test packages/reasoning/tests/kernel/mid-run-mcp-surface-budget.test.ts
//
// Tools of a server `load_mcp_server` loaded THIS run join the think surface's
// pre-prune set (resolve-think-surface.ts), so the allocator budgets them; they
// are never `discovered` (that pins full schemas outside the allocator: the
// 3 -> 83 tool blowup noted in tool-capabilities.ts). Permission is unchanged:
// allow-list, deny-list, and a failed load grants nothing.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ToolService, createToolsLayer, TextParseDriver } from "@reactive-agents/tools";
import { resolveThinkToolSurface } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { ATTACHED_TOOL_TOKENS } from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { NO_TOOL_EVIDENCE } from "../../src/kernel/capabilities/verify/requirement-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { withEvidence } from "./tool-evidence-fixture.js";

const BUILTIN = { name: "file-read", description: "Read a file", parameters: [] };
const LOAD = { name: "load_mcp_server", description: "Connect an MCP server", parameters: [] };
const FILLER = ["web-search", "file-write", "file-edit", "grep", "list-directory", "cortex", "shell-execute", "request_user_input"].map((name) => ({
  name,
  description: `${name}: ` + "does a useful thing with many words. ".repeat(40),
  parameters: [{ name: "a", type: "string", description: "x ".repeat(120), required: true }],
}));

const loadObservation = (ok: boolean, server = "qaecho") =>
  makeStep("observation", JSON.stringify({ loaded: ok, name: server, toolCount: 40 }), {
    observationResult: makeObservationResult("load_mcp_server", ok, "x", {}),
  });

const stateWith = (steps: KernelState["steps"]): KernelState =>
  withEvidence({
    taskId: "t", strategy: "reactive", kernelType: "react", steps, evidence: NO_TOOL_EVIDENCE,
    toolsUsed: new Set<string>(["load_mcp_server"]), scratchpad: new Map<string, string>(), iteration: 1, tokens: 0, cost: 0,
    status: "thinking", output: null, error: null, llmCalls: 1, meta: { maxIterations: 10 }, controllerDecisionLog: [], messages: [],
  });

const ctx = (extra: Partial<KernelContext["input"]> = {}): KernelContext => ({
  input: {
    task: "Use the connected server to fetch the daily stamp.", // names no tool of the server
    availableToolSchemas: [BUILTIN, LOAD, ...FILLER], allToolSchemas: [BUILTIN, LOAD, ...FILLER],
    harness: { lazyDisclosure: true, toolDiscovery: false, toolIndex: true, disclosureMode: "auto" },
    ...extra,
  },
  profile: CONTEXT_PROFILES["frontier"],
  compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
  toolService: { _tag: "None" }, hooks: noopHooks, toolCallingDriver: new TextParseDriver(), memoryService: { _tag: "None" },
});

const serverTools = (n: number, server = "qaecho") =>
  Array.from({ length: n }, (_, i) => ({
    name: `${server}/tool_${i}`,
    description: `tool ${i} of ${server}`,
    parameters: [{ name: "word", type: "string", description: "w", required: true }],
    riskLevel: "low" as const, timeoutMs: 1000, requiresApproval: false, source: "mcp" as const,
  }));

const run = (steps: KernelState["steps"], extra: Partial<KernelContext["input"]>, tools = serverTools(1)) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ts = yield* ToolService;
      for (const def of tools) yield* ts.register(def, () => Effect.succeed("ok"));
      return yield* resolveThinkToolSurface({ state: stateWith(steps), context: ctx(extra) });
    }).pipe(Effect.provide(createToolsLayer())),
  );

const universeOf = (r: Awaited<ReturnType<typeof run>>): readonly string[] => r.toolSurface.universe.map((t) => t.name);
const callableOf = (r: Awaited<ReturnType<typeof run>>): readonly string[] => r.toolSurface.callable.map((t) => t.name);

describe("hydrated server tools reach the surface through the allocator", () => {
  it("a loaded server's tool joins the pre-prune set without the task naming it, budgeted not pinned", async () => {
    const r = await run([loadObservation(true)], {});
    expect(universeOf(r)).toContain("qaecho/tool_0"); // the resolver heals a call to it, the allocator lists it in the index
    expect(r.toolSurface.reasons.get("qaecho/tool_0")).not.toBe("discovered");
  });

  it("nothing joins without a successful load observation", async () => {
    for (const steps of [[], [loadObservation(false)]]) {
      expect(universeOf(await run(steps, {}))).not.toContain("qaecho/tool_0");
    }
  });

  it("only the loaded server's tools join", async () => {
    const r = await run([loadObservation(true)], {}, [...serverTools(1), ...serverTools(1, "other")]);
    expect(universeOf(r)).toContain("qaecho/tool_0");
    expect(universeOf(r)).not.toContain("other/tool_0");
  });

  it("a 40-tool server does not blow the tools array: no full schema, and at most the loaded-tool share in tokens", async () => {
    const r = await run([loadObservation(true)], {}, serverTools(40));
    expect(universeOf(r).filter((n) => n.startsWith("qaecho/")).length).toBe(40);
    const shipped = [...(r.toolSurface.allocation?.entries ?? [])].filter(([n]) => n.startsWith("qaecho/")).map(([, e]) => e);
    expect(shipped.filter((e) => e.presentation === "full")).toEqual([]);
    expect(shipped.reduce((n, e) => n + e.tokens, 0)).toBeLessThanOrEqual(ATTACHED_TOOL_TOKENS);
    expect(callableOf(r).filter((n) => n.startsWith("qaecho/")).length).toBeLessThan(40);
  });

  it("the allow-list still bounds it: a load the list does not permit grants nothing", async () => {
    const permitted = await run([loadObservation(true)], { allowedTools: ["file-read", "load_mcp_server"] });
    expect(universeOf(permitted)).toContain("qaecho/tool_0"); // the permitted load grants the server prefix
    const blocked = await run([loadObservation(true)], { allowedTools: ["file-read", "web-search"] });
    expect(universeOf(blocked)).not.toContain("qaecho/tool_0");
  });

  it("strict disclosure: discover keeps it out of the callable set until discovered", async () => {
    const r = await run([loadObservation(true)], {
      harness: { lazyDisclosure: true, toolDiscovery: true, toolIndex: false, disclosureMode: "discover" },
    });
    expect(callableOf(r)).not.toContain("qaecho/tool_0");
  });
});
