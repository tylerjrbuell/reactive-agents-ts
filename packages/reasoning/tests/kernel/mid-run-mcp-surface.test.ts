import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ToolService, createToolsLayer, TextParseDriver } from "@reactive-agents/tools";
import { resolveThinkToolSurface } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { NO_TOOL_EVIDENCE } from "../../src/kernel/capabilities/verify/requirement-state.js";
import { withEvidence } from "./tool-evidence-fixture.js";

const BUILTIN = { name: "file-read", description: "Read a file", parameters: [] };
const FILLER = ["web-search","file-write","file-edit","grep","list-directory","cortex","shell-execute","request_user_input"].map((name) => ({
  name, description: `${name}: ` + "does a useful thing with many words. ".repeat(40),
  parameters: [{ name: "a", type: "string", description: "x ".repeat(120), required: true }, { name: "b", type: "string", description: "y ".repeat(120), required: false }],
}));
const LOAD = { name: "load_mcp_server", description: "Connect an MCP server", parameters: [] };

const state: KernelState = withEvidence({
  taskId: "t", strategy: "reactive", kernelType: "react", steps: [], evidence: NO_TOOL_EVIDENCE,
  toolsUsed: new Set<string>(["load_mcp_server"]), scratchpad: new Map<string, string>(), iteration: 1, tokens: 0, cost: 0,
  status: "thinking", output: null, error: null, llmCalls: 1, meta: { maxIterations: 10 }, controllerDecisionLog: [], messages: [],
});

const ctx = (extra: Partial<KernelContext["input"]> = {}): KernelContext => ({
  input: {
    task: 'Call the qaecho/echo_stamp tool with word "hello" and tell me the stamp.',
    availableToolSchemas: [BUILTIN, LOAD, ...FILLER], allToolSchemas: [BUILTIN, LOAD, ...FILLER],
    harness: { lazyDisclosure: true, toolDiscovery: false, toolIndex: true, disclosureMode: "auto" },
    ...extra,
  },
  profile: CONTEXT_PROFILES["mid"],
  compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
  toolService: { _tag: "None" }, hooks: noopHooks, toolCallingDriver: new TextParseDriver(), memoryService: { _tag: "None" },
});

const run = (extra: Partial<KernelContext["input"]>, hydrate: boolean) =>
  Effect.runPromise(
    Effect.gen(function* () {
      if (hydrate) {
        const ts = yield* ToolService;
        yield* ts.register(
          { name: "qaecho/echo_stamp", description: "Echo a stamp", parameters: [{ name: "word", type: "string", description: "w", required: true }],
            riskLevel: "low", timeoutMs: 1000, requiresApproval: false, source: "mcp" },
          () => Effect.succeed("ok"),
        );
      }
      return yield* resolveThinkToolSurface({ state, context: ctx(extra) });
    }).pipe(Effect.provide(createToolsLayer())),
  );

describe("mid-run hydrated MCP tool reaches the think surface (auto disclosure)", () => {
  it("baseline: nothing hydrated -> not on the surface", async () => {
    const r = await run({}, false);
    expect(r.toolSurface.callable.map((t) => t.name)).not.toContain("qaecho/echo_stamp");
  });
  it("hydrated + named in the task -> visible and callable", async () => {
    const r = await run({}, true);
    expect(r.toolSurface.callable.map((t) => t.name)).toContain("qaecho/echo_stamp");
  });
  it("hydrated under an allowlist with server wildcard -> callable", async () => {
    const r = await run({ allowedTools: ["file-read", "load_mcp_server", "qaecho/*"] }, true);
    expect(r.toolSurface.callable.map((t) => t.name)).toContain("qaecho/echo_stamp");
  });
});
