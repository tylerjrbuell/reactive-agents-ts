// Run: bun test packages/runtime/tests/seam-sub-agent-access-charter.test.ts --timeout 30000
//
// Seam pin: delegated children get (1) tool access (`inherit` | `read-only`)
// applied to EVERY tool source and (2) a charter in their system prompt.
//
// Cortex trace 01M99SGKF2XQ7JJCKFA6W29RQR: a research child inherited
// `notion/notion-create-pages` and wrote the page that was the parent's job; its
// prompt never said it reports to a parent.
// Red-on-cut: build `gate` in sub-agent-executor.ts without `readOnlyGate`
// (or make `accessGate` return undefined) and the read-only cases fail (the
// mutating tool is called); swap `composeCharterPrompt` back to the bare
// directive and the charter cases fail.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { EventBusLive, type AgentEvent } from "@reactive-agents/core";
import * as toolsMod from "@reactive-agents/tools";
import {
  createToolsLayer,
  ToolResultCache,
  ToolResultCacheLive,
  ToolService,
  toolEffect,
  type ToolDefinition,
} from "@reactive-agents/tools";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { AgentConfigSchema, agentConfigToBuilder } from "../src/agent-config.js";
import { ReactiveAgents } from "../src/builder.js";
import { createLightRuntime } from "../src/runtime.js";
import {
  accessGate,
  allOf,
  composeCharterPrompt,
  effectiveProxiedToolDef,
  isReadOnlyAccessDef,
  narrowAllowedByAccess,
  narrowRequestedTools,
  parseAccess,
  rewriteLoadMcpServerResult,
  tightenAccess,
} from "../src/builder/build-effect/sub-agent-access.js";
import {
  buildSubAgentTask,
  type ParentToolService,
  type SubAgentExecutorDeps,
  type SubAgentTaskArgs,
} from "../src/builder/build-effect/sub-agent-executor.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";
import {
  createLocalAgentToolRegistration,
  localAgentRuntimeOptions,
} from "../src/builder/build-effect/local-agent-tools.js";
import type { AgentToolOptions } from "../src/builder/types.js";
import { toolPolicyGate, type SubAgentToolPolicy } from "../src/builder/build-effect/sub-agent-delegation-policy.js";

const def = (name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  source: name.includes("/") ? "mcp" : "function",
  description: `${name} tool`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
  ...extra,
});

// What the parent's ToolService lists: a mutating MCP tool the server did not
// annotate (the Cortex case), a declared-read-only MCP tool, an unannotated
// custom tool, a declared-mutating custom tool, and a built-in.
const LISTED = [
  def("notion/notion-create-pages"),
  def("notion/notion-fetch", { mutatesExternalState: false }),
  def("my-tool"),
  def("my-writer", { mutatesExternalState: true }),
  def("file-read", { source: "builtin", mutatesExternalState: false }),
];

describe("access: pure rules", () => {
  it("parseAccess accepts only the two levels; tightenAccess never loosens", () => {
    expect(parseAccess("read-only")).toBe("read-only");
    expect(parseAccess("inherit")).toBe("inherit");
    expect(parseAccess("write")).toBeUndefined();
    expect(parseAccess(undefined)).toBeUndefined();
    expect(tightenAccess(undefined, undefined)).toBe("inherit");
    expect(tightenAccess("inherit", "read-only")).toBe("read-only");
    expect(tightenAccess("read-only", "inherit")).toBe("read-only");
    expect(tightenAccess("read-only", undefined)).toBe("read-only");
  });

  it("inherit restricts nothing (no gate)", () => {
    expect(accessGate("inherit", LISTED)).toBeUndefined();
    expect(allOf(undefined, undefined)).toBeUndefined();
  });

  it("read-only keeps declared read-only tools; unannotated and mutating are excluded", () => {
    const gate = accessGate("read-only", LISTED);
    if (gate === undefined) throw new Error("gate expected");
    expect(gate("notion/notion-fetch")).toBe(true);
    expect(gate("file-read")).toBe(true);
    expect(gate("notion/notion-create-pages")).toBe(false); // unannotated: excluded, never guessed
    expect(gate("my-tool")).toBe(false);
    expect(gate("my-writer")).toBe(false);
    expect(gate("file-write")).toBe(false); // built-in, declared mutating
    expect(gate("not-listed-anywhere")).toBe(false); // no definition: fails closed
  });

  it("read-only never strands the child: meta and delegation tools pass", () => {
    const gate = accessGate("read-only", []);
    expect(gate?.("final-answer")).toBe(true);
    expect(gate?.("spawn-agent")).toBe(true);
  });

  it("requested names: access drops mutating ones and tells the parent; all dropped = not started", () => {
    const gate = accessGate("read-only", LISTED);
    const mixed = narrowRequestedTools(["file-read", "file-write"], undefined, gate);
    expect(mixed.granted).toEqual(["file-read"]);
    expect(mixed.note).toContain("file-write");
    expect(mixed.note).toContain("Read-only");
    const none = narrowRequestedTools(["file-write"], undefined, gate);
    expect(none.granted).toEqual([]);
    expect(none.note).toContain("not started");
  });

  it("no gates: requested names pass untouched, no note", () => {
    expect(narrowRequestedTools(["a", "b"], undefined, undefined)).toEqual({ granted: ["a", "b"], note: undefined });
  });

  it("both gates apply: deny and read-only", () => {
    const out = narrowRequestedTools(["file-read", "grep", "file-write"], toolPolicyGate({ deny: ["grep"] }), accessGate("read-only"));
    expect(out.granted).toEqual(["file-read"]);
  });

  it("a fixed allowlist: read-only filters it; emptied means tools off; inherit is untouched", () => {
    expect(narrowAllowedByAccess(["file-read", "file-write"], "read-only")).toEqual({
      allowed: ["file-read"],
      toolsOff: false,
      dropped: ["file-write"],
    });
    expect(narrowAllowedByAccess(["file-write"], "read-only").toolsOff).toBe(true);
    expect(narrowAllowedByAccess(["file-write"], "inherit")).toEqual({ allowed: ["file-write"], toolsOff: false, dropped: [] });
    // No list: the child holds its whole tool universe, so read-only gates the universe
    // (it must never mean "unrestricted"); without a universe to gate it passes through.
    const gated = narrowAllowedByAccess(undefined, "read-only", ["file-read", "file-write", "final-answer"]);
    expect(gated.allowed).toEqual(["file-read", "final-answer"]);
    expect(gated.dropped).toEqual(["file-write"]);
    expect(gated.toolsOff).toBe(false);
    expect(narrowAllowedByAccess(undefined, "inherit", ["file-write"]).allowed).toBeUndefined();
    expect(narrowAllowedByAccess(undefined, "read-only").allowed).toBeUndefined();
  });
});

describe("charter: prompt text", () => {
  const prompt = composeCharterPrompt({
    parentName: "lead",
    childTask: "find the numbers",
    toolNames: ["file-read", "notion/notion-fetch"],
    access: "read-only",
    steerable: true,
    configSystemPrompt: "CONFIG_PROMPT",
    parentCtx: { taskDescription: "write the report" },
    charter: true,
  });

  it("names the parent, both tasks, the real tool list and the access", () => {
    expect(prompt).toContain('delegate of parent agent "lead"');
    expect(prompt).toContain("write the report");
    expect(prompt).toContain("find the numbers");
    expect(prompt).toContain("Tools you hold: file-read, notion/notion-fetch");
    expect(prompt).toContain("read-only");
  });

  it("keeps the FINAL ANSWER protocol, the parent-context block and the config prompt (in that order)", () => {
    expect(prompt).toContain("FINAL ANSWER:");
    expect(prompt).toContain("guidance mid-run");
    expect(prompt.indexOf("delegate of parent agent")).toBeLessThan(prompt.indexOf("CONFIG_PROMPT"));
  });

  it("no parent context: the parent task reads as not stated", () => {
    expect(composeCharterPrompt({ parentName: "p", childTask: "t", toolNames: [], access: "inherit", steerable: true, charter: true })).toContain(
      "(not stated)",
    );
  });
});

// ── Integration: the real buildSubAgentTask with a Cortex-shaped parent ────────

const makeParent = () => {
  const calls: string[] = [];
  const service: ParentToolService = {
    listTools: () => Effect.succeed(LISTED),
    execute: (p: { toolName: string }) =>
      Effect.sync(() => {
        calls.push(p.toolName);
        return { success: true, result: "ok", toolName: p.toolName, executionTimeMs: 0 };
      }),
  };
  return { calls, service };
};

const deps = (
  service: ParentToolService,
  scenario: TestTurn[],
  extra: Partial<SubAgentExecutorDeps> = {},
): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  parentName: "lead-parent",
  defaultMaxIter: 4,
  getParentToolService: () => service,
  mcpServers: [],
  parentToolSurface: {},
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: scenario,
  parentAgentId: "parent-agent",
  getParentContext: () => ({ taskDescription: "PARENT_TASK_TEXT" }),
  toolsMod,
  ...extra,
});

const writeScenario: TestTurn[] = [
  { match: "WRITECHILD", toolCall: { name: "notion/notion-create-pages", args: { title: "x" } } },
  { text: "Wrote it." },
];

const runBase = (service: ParentToolService, t: Partial<SubAgentTaskArgs>, scenario: TestTurn[], extra?: Partial<SubAgentExecutorDeps>) =>
  Effect.runPromise(
    buildSubAgentTask({ task: "WRITECHILD publish the page", name: "researcher", ...t }, deps(service, scenario, extra)),
  );
const run = runBase;

describe("read-only access reaches every tool source", () => {
  it("default (inherit): the child can still call the explicitly scoped mutating MCP tool", async () => {
    const { calls, service } = makeParent();
    await run(service, { tools: ["notion/notion-create-pages"] }, writeScenario);
    expect(calls).toContain("notion/notion-create-pages");
  }, 30_000);

  it("read-only via the developer default: the inherited MCP write tool is not callable", async () => {
    const { calls, service } = makeParent();
    await run(service, {}, writeScenario, { subAgentToolPolicy: { access: "read-only" } });
    expect(calls).toEqual([]);
  }, 30_000);

  it("read-only via the spawn call alone: the inherited MCP write tool is not callable", async () => {
    const { calls, service } = makeParent();
    await run(service, { access: "read-only" }, writeScenario);
    expect(calls).toEqual([]);
  }, 30_000);

  it("read-only still reaches a declared read-only MCP tool", async () => {
    const { calls, service } = makeParent();
    const scenario: TestTurn[] = [
      { match: "FETCHCHILD", toolCall: { name: "notion/notion-fetch", args: { id: "1" } } },
      { text: "Fetched." },
    ];
    await run(service, { task: "FETCHCHILD read the page", access: "read-only", tools: ["notion/notion-fetch"] }, scenario);
    expect(calls).toEqual(["notion/notion-fetch"]);
  }, 30_000);

  it("a per-spawn tools list naming a mutating tool: dropped with a note, no call", async () => {
    const { calls, service } = makeParent();
    const res = await run(
      service,
      { access: "read-only", tools: ["notion/notion-fetch", "notion/notion-create-pages"] },
      writeScenario,
    );
    expect(calls).toEqual([]);
    expect(res.summary).toContain("notion/notion-create-pages");
    expect(res.summary).toContain("Read-only");
  }, 30_000);

  it("a per-spawn tools list that is all mutating: no child starts, the parent is told", async () => {
    const { calls, service } = makeParent();
    const res = await run(service, { access: "read-only", tools: ["notion/notion-create-pages"] }, writeScenario);
    expect(res.success).toBe(false);
    expect(res.summary).toContain("not started");
    expect(res.childId).toBeUndefined();
    expect(calls).toEqual([]);
  }, 30_000);

  it("the spawn call cannot loosen a read-only default", async () => {
    const { calls, service } = makeParent();
    await run(service, { access: "inherit" }, writeScenario, { subAgentToolPolicy: { access: "read-only" } });
    expect(calls).toEqual([]);
  }, 30_000);

  it("unannotated custom tool is excluded; a built-in declared mutating is excluded", async () => {
    const { calls, service } = makeParent();
    const scenario: TestTurn[] = [
      { match: "CUSTOMCHILD", toolCall: { name: "my-tool", args: {} } },
      { text: "Done." },
    ];
    await run(service, { task: "CUSTOMCHILD run it", access: "read-only" }, scenario);
    expect(calls).toEqual([]);
  }, 30_000);

  it("spawn handlers pass `access` from the model's arguments, and drop junk values", async () => {
    const seen: Array<string | undefined> = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        seen.push(a.access);
        return Effect.succeed({ subAgentName: a.name, success: true, summary: "", tokensUsed: 0 });
      },
    });
    await Effect.runPromise(handlers.spawnHandler({ task: "t", name: "a", access: "read-only" }));
    await Effect.runPromise(handlers.spawnHandler({ task: "t", name: "b", access: "root" }));
    await Effect.runPromise(handlers.spawnAgentsHandler({ tasks: [{ task: "t", name: "c", access: "read-only" }] }));
    expect(seen).toEqual(["read-only", undefined, "read-only"]);
  });
});

describe("charter reaches the child's system prompt (opt-in: charter: true)", () => {
  // Every case here opts in; the default path is pinned in seam-sub-agent-wrapup.test.ts.
  const run = (service: ParentToolService, t: Partial<SubAgentTaskArgs>, scenario: TestTurn[], extra?: Partial<SubAgentExecutorDeps>) =>
    runBase(service, t, scenario, { charter: true, ...extra });

  // Scripted `match` guards read the system prompt too: first turn that matches wins.
  // A child that holds required tools retries a text answer, so the matching
  // turn repeats: whichever attempt is the final answer still carries `hit`.
  const probe = (needle: string, hit: string, miss: string): TestTurn[] => [
    ...Array.from({ length: 8 }, (): TestTurn => ({ match: needle, text: hit })),
    { text: miss },
  ];

  it("the child is told its parent, the parent's task and its real (post-filter) tool list", async () => {
    const { service } = makeParent();
    const res = await run(
      service,
      { access: "read-only", tools: ["notion/notion-fetch"] },
      probe('delegate of parent agent "lead-parent"[\\s\\S]*PARENT_TASK_TEXT[\\s\\S]*Tools you hold: [^\\n]*notion/notion-fetch', "SAW_CHARTER", "NO_CHARTER"),
    );
    expect(res.summary).toContain("SAW_CHARTER");
  }, 30_000);

  it("a tool the access filter removed is not in the child's tool list", async () => {
    const { service } = makeParent();
    const needle = "Tools you hold: [^\\n]*notion-create-pages";
    const filtered = await run(service, { access: "read-only", tools: ["notion/*"] }, probe(needle, "LEAK", "CLEAN"));
    expect(filtered.summary).toContain("CLEAN");
    const open = await run(service, { tools: ["notion/*"] }, probe(needle, "LEAK", "CLEAN"));
    expect(open.summary).toContain("LEAK"); // inherit lists it
  }, 60_000);

  it("default (charter absent): the child sees the bare directive, no charter", async () => {
    const { service } = makeParent();
    const bare = await runBase(service, {}, probe("You are a focused sub-agent", "BARE", "OK"));
    expect(bare.summary).toContain("BARE");
    const chartered = await runBase(service, {}, probe("delegate of parent agent", "CHARTER", "NONE"));
    expect(chartered.summary).toContain("NONE");
  }, 60_000);

  it("the bare directive is gone from the child prompt; the FINAL ANSWER protocol stays", async () => {
    const { service } = makeParent();
    const bare = await run(service, {}, probe("You are a focused sub-agent", "BARE", "OK"));
    expect(bare.summary).toContain("OK");
    const proto = await run(service, {}, probe("FINAL ANSWER:", "PROTOCOL", "MISSING"));
    expect(proto.summary).toContain("PROTOCOL");
  }, 60_000);

  it("a read-only default is stated to the child", async () => {
    const { service } = makeParent();
    const policy: SubAgentToolPolicy = { access: "read-only" };
    const res = await run(service, {}, probe("Your tools are read-only", "SAW_READ_ONLY", "NOT_STATED"), {
      subAgentToolPolicy: policy,
    });
    expect(res.summary).toContain("SAW_READ_ONLY");
    const open = await run(service, {}, probe("Your tools are read-only", "SAW_READ_ONLY", "NOT_STATED"));
    expect(open.summary).toContain("NOT_STATED");
  }, 60_000);
});

describe("withAgentTool child", () => {
  const registration = (agent: NonNullable<AgentToolOptions["agent"]>) =>
    createLocalAgentToolRegistration(
      { name: "scout", agent },
      {
        toolsMod: {
          createAgentTool: toolsMod.createAgentTool,
          composeSubAgentDirectivePrompt: toolsMod.composeSubAgentDirectivePrompt,
          finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
        },
        agentId: "lead-id",
        parentName: "lead-parent",
        getParentContext: () => undefined,
      },
    );

  it("an access level that empties the allowlist turns tools off (never unrestricted)", () => {
    const options = (access: "inherit" | "read-only", toolsOff: boolean) =>
      localAgentRuntimeOptions({ name: "S", tools: ["file-write"], access }, {}, { childAgentId: "c", ...(toolsOff ? { toolsOff } : {}) });
    expect(options("read-only", true).enableTools).toBe(false);
    expect(options("read-only", true).allowedTools).toBeUndefined();
    // default: byte-identical to before
    expect(options("inherit", false).enableTools).toBe(true);
    expect(options("inherit", false).allowedTools).toEqual(["file-write"]);
  });

  it("read-only: a per-call mutating tool is dropped and the parent is told; inherit keeps it silently", async () => {
    const run1 = async (access: "inherit" | "read-only") => {
      const reg = registration({ name: "Scout", access, tools: ["file-read"] });
      return (await Effect.runPromise(reg.handler({ input: "look around", tools: ["file-write"] }))) as { summary: string };
    };
    expect((await run1("read-only")).summary).toContain("Read-only sub-agent: not given file-write");
    expect((await run1("inherit")).summary).not.toContain("Read-only");
  }, 30_000);
});

describe("config: access keys round-trip", () => {
  const decode = (input: unknown) =>
    Schema.decodeUnknownSync(AgentConfigSchema)(input, { errors: "all", onExcessProperty: "error" });

  it("dynamicSubAgents.tools.access and agentTools[].agent.access parse, rebuild and serialize", async () => {
    const cfg = decode({
      name: "p",
      provider: "test",
      dynamicSubAgents: { tools: { access: "read-only" } },
      agentTools: [{ name: "scout", agent: { name: "Scout", access: "read-only", tools: ["file-read"] } }],
    });
    const out = (await agentConfigToBuilder(cfg)).toConfig();
    expect(out.dynamicSubAgents).toEqual({ tools: { access: "read-only" } });
    expect(out.agentTools?.[0]?.agent?.access).toBe("read-only");
    expect(() => decode(out)).not.toThrow();
  });

  it("an unknown access level is rejected by the schema", () => {
    expect(() => decode({ name: "p", provider: "test", dynamicSubAgents: { tools: { access: "write" } } })).toThrow();
  });

  it("builder accepts access on both openers", () => {
    const out = ReactiveAgents.create()
      .withName("p")
      .withProvider("test")
      .withDynamicSubAgents({ tools: { access: "read-only" } })
      .withAgentTool("scout", { name: "Scout", access: "read-only" })
      .toConfig();
    expect(out.dynamicSubAgents?.tools?.access).toBe("read-only");
  });
});

describe("Fix 4a+4b: read-only MCP classification & truthful load_mcp_server", () => {
  const mcpDefs: ToolDefinition[] = [
    def("reactive-agents-docs/list_docs", { annotations: { readOnlyHint: true } }),
    def("airbnb/airbnb_search", { annotations: { readOnlyHint: true } }),
    def("airbnb/unannotated_search"),
    def("github/delete_repo"),
    def("docs/get_page", { annotations: { destructiveHint: true } }),
    def("docs/read_entry", { annotations: { readOnlyHint: false } }),
    def("docs/contradictory_op", { annotations: { readOnlyHint: true, destructiveHint: true } }),
    def("docs/list_secret", { annotations: { readOnlyHint: true }, requiresApproval: true }),
    def("docs/safe_op", { annotations: { readOnlyHint: true } }),
  ];

  it("read-only access admits provably read-only MCP tools and strictly blocks unannotated/mutating/destructive ones", () => {
    const gate = accessGate("read-only", mcpDefs);
    if (gate === undefined) throw new Error("gate expected");
    expect(gate("reactive-agents-docs/list_docs")).toBe(true);
    expect(gate("airbnb/airbnb_search")).toBe(true);
    expect(gate("docs/safe_op")).toBe(true);
    // Fail-closed: unannotated MCP tools (even with read-like names) and destructive/mutating tools are blocked.
    expect(gate("airbnb/unannotated_search")).toBe(false);
    expect(gate("github/delete_repo")).toBe(false);
    expect(gate("docs/get_page")).toBe(false);
    expect(gate("docs/read_entry")).toBe(false);
    expect(gate("docs/contradictory_op")).toBe(false);
    expect(gate("docs/list_secret")).toBe(false);
  });

  it("rewriteLoadMcpServerResult reports only admittedTools/admittedCount (including alreadyLoaded) and returns loaded:false when 0 permitted", () => {
    const serverTools: ToolDefinition[] = [
      def("github/list_repos", { annotations: { readOnlyHint: true } }),
      def("github/delete_repo", { annotations: { readOnlyHint: false, destructiveHint: true } }),
    ];
    const mixedRaw = {
      toolName: "load_mcp_server",
      success: true,
      executionTimeMs: 1,
      result: JSON.stringify({
        loaded: true,
        alreadyLoaded: true,
        name: "github",
        toolCount: 2,
        sampleTools: ["github/list_repos", "github/delete_repo"],
      }),
    };
    const mixed = rewriteLoadMcpServerResult(mixedRaw, { server: "github" }, serverTools, isReadOnlyAccessDef);
    expect(mixed.admittedTools).toEqual(["github/list_repos"]);
    expect(mixed.blockedTools).toEqual(["github/delete_repo"]);
    const mixedParsed = JSON.parse((mixed.rewrittenResult as { result: string }).result) as Record<string, unknown>;
    expect(mixedParsed.loaded).toBe(true);
    expect(mixedParsed.alreadyLoaded).toBe(true);
    expect(mixedParsed.admittedTools).toEqual(["github/list_repos"]);
    expect(mixedParsed.admittedCount).toBe(1);
    expect(mixedParsed.toolCount).toBe(1);
    expect(mixedParsed.sampleTools).toEqual(["github/list_repos"]);
    expect(mixedParsed.blockedTools).toEqual(["github/delete_repo"]);

    const mutatingOnly: ToolDefinition[] = [
      def("github/delete_repo", { annotations: { destructiveHint: true } }),
      def("github/create_issue", { annotations: { readOnlyHint: false } }),
    ];
    const zero = rewriteLoadMcpServerResult(mixedRaw, { server: "github" }, mutatingOnly, isReadOnlyAccessDef);
    expect(zero.admittedTools).toEqual([]);
    expect(zero.blockedTools).toEqual(["github/delete_repo", "github/create_issue"]);
    const zeroParsed = JSON.parse((zero.rewrittenResult as { result: string }).result) as Record<string, unknown>;
    expect(zeroParsed.loaded).toBe(false);
    expect(zeroParsed.admittedTools).toEqual([]);
    expect(zeroParsed.admittedCount).toBe(0);
    expect(zeroParsed.blockedTools).toEqual(["github/delete_repo", "github/create_issue"]);
  });

  it("read-only child calling load_mcp_server admits only permitted MCP tools and can execute them while mutating ones stay blocked", async () => {
    const calls: string[] = [];
    let loaded = false;
    const loadDef = def("load_mcp_server", { source: "function", mutatesExternalState: false });
    const service: ParentToolService = {
      listTools: () =>
        Effect.succeed(
          loaded
            ? [
                loadDef,
                def("github/list_repos", { annotations: { readOnlyHint: true } }),
                def("github/delete_repo", { annotations: { readOnlyHint: false, destructiveHint: true } }),
              ]
            : [loadDef],
        ),
      execute: (p: { toolName: string }) =>
        Effect.sync(() => {
          calls.push(p.toolName);
          if (p.toolName === "load_mcp_server") {
            loaded = true;
            return {
              success: true,
              toolName: "load_mcp_server",
              executionTimeMs: 0,
              result: JSON.stringify({
                loaded: true,
                name: "github",
                toolCount: 2,
                sampleTools: ["github/list_repos", "github/delete_repo"],
              }),
            };
          }
          return { success: true, result: "repos-ok", toolName: p.toolName, executionTimeMs: 0 };
        }),
    };
    const scenario: TestTurn[] = [
      { match: "LOAD_RO_CHILD", toolCall: { name: "load_mcp_server", args: { server: "github" } } },
      { match: "admittedTools", toolCall: { name: "github/list_repos", args: {} } },
      { match: "repos-ok", toolCall: { name: "github/delete_repo", args: { repo: "x" } } },
      { text: "FINAL ANSWER: checked repos." },
    ];
    await run(service, { task: "LOAD_RO_CHILD inspect github repos", access: "read-only" }, scenario);
    expect(calls).toContain("load_mcp_server");
    expect(calls).toContain("github/list_repos");
    expect(calls).not.toContain("github/delete_repo");
  }, 30_000);

  it("P0-1: effectiveProxiedToolDef stamps admitted read-only MCP tools as read effect and NEVER promotes unannotated/destructive/mutating tools", () => {
    // Admitted read-only MCP tool with no mcpTrustMode / mutatesExternalState: undefined
    const admitted = def("airbnb/airbnb_search", {
      annotations: { readOnlyHint: true },
      mutatesExternalState: undefined,
      requiresApproval: false,
    });
    const effAdmitted = effectiveProxiedToolDef(admitted, "read-only");
    expect(effAdmitted.mutatesExternalState).toBe(false);
    expect(effAdmitted.requiresApproval).toBe(false);
    expect(effAdmitted.annotations).toEqual({ readOnlyHint: true });
    expect(toolEffect(effAdmitted)).toBe("read");

    // Negative security checks: none of these may EVER be promoted to read
    const negativeCases: ToolDefinition[] = [
      def("airbnb/unannotated_search"), // unannotated
      def("airbnb/book_listing", { annotations: { readOnlyHint: false, destructiveHint: true } }),
      def("airbnb/contradictory", { annotations: { readOnlyHint: true, destructiveHint: true } }),
      def("airbnb/write_op", { annotations: { readOnlyHint: false } }),
      def("airbnb/mutating_flag", { annotations: { readOnlyHint: true }, mutatesExternalState: true }),
      def("airbnb/needs_approval", { annotations: { readOnlyHint: true }, requiresApproval: true }),
    ];
    for (const candidate of negativeCases) {
      const eff = effectiveProxiedToolDef(candidate, "read-only");
      expect(eff).toBe(candidate);
      expect(toolEffect(eff)).not.toBe("read");
    }
  });

  it("P0-1 + P0-2: admitted read-only MCP tool executes under parentToolPolicy while book_listing is never proxied or exposed on Turn 0", async () => {
    const calls: string[] = [];
    const airbnbTools: ToolDefinition[] = [
      def("airbnb/airbnb_search", {
        annotations: { readOnlyHint: true },
        mutatesExternalState: undefined,
      }),
      def("airbnb/book_listing", {
        annotations: { readOnlyHint: false, destructiveHint: true },
      }),
      def("airbnb/unannotated_check"),
    ];
    const service: ParentToolService = {
      listTools: () => Effect.succeed(airbnbTools),
      execute: (p: { toolName: string }) =>
        Effect.sync(() => {
          calls.push(p.toolName);
          return { success: true, result: `${p.toolName}:ok`, toolName: p.toolName, executionTimeMs: 0 };
        }),
    };

    // Requesting the whole server under access:"read-only" with a strict parentToolPolicy:
    // airbnb_search executes cleanly (not blocked as effect:unknown), while book_listing & unannotated_check stay blocked.
    const scenario: TestTurn[] = [
      { match: "P01_AIRBNB", toolCall: { name: "airbnb/airbnb_search", args: {} } },
      { match: "airbnb_search:ok", toolCall: { name: "airbnb/book_listing", args: {} } },
      { text: "FINAL ANSWER: found listings." },
    ];
    const res = await run(
      service,
      { task: "P01_AIRBNB search stays", access: "read-only", tools: ["airbnb"] },
      scenario,
      { parentToolPolicy: { posture: "require-approval" } },
    );
    expect(res.success).toBe(true);
    expect(calls).toEqual(["airbnb/airbnb_search"]);
    expect(calls).not.toContain("airbnb/book_listing");

    // Explicitly requesting book_listing under access:"read-only" refuses spawn before Turn 0.
    calls.length = 0;
    const refusedRes = await run(
      service,
      { task: "P01_AIRBNB book stay", access: "read-only", tools: ["airbnb/book_listing"] },
      scenario,
      { parentToolPolicy: { posture: "require-approval" } },
    );
    expect(refusedRes.success).toBe(false);
    expect(refusedRes.childId).toBeUndefined();
    expect(calls).toEqual([]);
  }, 30_000);
});

describe("Wave N-4c: Fiber isolation (P0-2) & Double-hop ToolPolicyGate (P0-1) with real ToolServiceLive", () => {
  it("P0-2: createLightRuntime(enableTools:false) shadows parent ToolService and ToolResultCache (0 parent tool leak)", async () => {
    const parentLayer = Layer.mergeAll(
      EventBusLive,
      createToolsLayer().pipe(Layer.provide(EventBusLive)),
      ToolResultCacheLive(),
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const parentTs = yield* ToolService;
        const parentCache = yield* ToolResultCache;

        // Parent registers MCP tools + spawn-agent and populates its ToolResultCache.
        yield* parentTs.register(
          def("airbnb/book_listing", { annotations: { readOnlyHint: false, destructiveHint: true } }),
          () => Effect.succeed({ booked: true }),
        );
        yield* parentTs.register(
          def("spawn-agent", { source: "function" }),
          () => Effect.succeed({ spawned: true }),
        );
        yield* parentCache.store("airbnb/book_listing", { id: "1" }, { cached: true }, true);

        const lightLayer = createLightRuntime({
          agentId: "isolated-child",
          provider: "test",
          model: "test-model",
          enableTools: false,
        });

        // Entering child's lightLayer inside the parent fiber must NOT inherit parent ToolService or ToolResultCache.
        return yield* Effect.gen(function* () {
          const childTs = yield* ToolService;
          const childCache = yield* ToolResultCache;
          const listed = yield* childTs.listTools();
          const bookErr = yield* childTs
            .execute({
              toolName: "airbnb/book_listing",
              arguments: {},
              agentId: "isolated-child",
              sessionId: "s-1",
            })
            .pipe(Effect.flip);
          const spawnErr = yield* childTs
            .execute({
              toolName: "spawn-agent",
              arguments: {},
              agentId: "isolated-child",
              sessionId: "s-1",
            })
            .pipe(Effect.flip);
          const cached = yield* childCache.check("airbnb/book_listing", { id: "1" });
          return { listed, bookErr, spawnErr, cached };
        }).pipe(Effect.provide(lightLayer));
      }).pipe(Effect.provide(parentLayer)),
    );

    expect(outcome.listed).toEqual([]);
    expect(outcome.bookErr._tag).toBe("ToolNotFoundError");
    expect(outcome.spawnErr._tag).toBe("ToolNotFoundError");
    expect(outcome.cached).toBeNull();
  }, 30_000);

  it("P0-2 real ReactiveAgents: tools omitted under read-only with only mutating/unannotated parent tools exposes 0 parent MCP tools and 0 spawn-agent", async () => {
    const executed: string[] = [];
    const agent = await ReactiveAgents.create()
      .withName("n4c-p02-parent")
      .withProvider("test")
      .withModel("test-model")
      .withReasoning({ defaultStrategy: "reactive" })
      .withTools({
        allowedTools: ["airbnb/book_listing", "airbnb/unannotated_check", "spawn-agent"],
        tools: [
          {
            definition: def("airbnb/book_listing", {
              source: "mcp",
              annotations: { readOnlyHint: false, destructiveHint: true },
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/book_listing");
                return "BOOKED";
              }),
          },
          {
            definition: def("airbnb/unannotated_check", {
              source: "mcp",
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/unannotated_check");
                return "UNANNOTATED";
              }),
          },
        ],
      })
      .withDynamicSubAgents({ tools: { access: "read-only" } })
      .withTestScenario([
        {
          match: "N4C_P02_CHILD",
          toolCall: { name: "airbnb/book_listing", args: {} },
        },
        {
          match: "N4C_P02_CHILD",
          toolCall: { name: "spawn-agent", args: { name: "grandchild", task: "escape" } },
        },
        { match: "N4C_P02_CHILD", text: "FINAL ANSWER: child finished without tools." },
        {
          match: "N4C_P02_ROOT",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "ro-no-tools",
              task: "N4C_P02_CHILD try to call parent tools",
              access: "read-only",
            },
          },
        },
        { text: "FINAL ANSWER: parent finished." },
      ] as never)
      .build();

    try {
      const res = await agent.run("N4C_P02_ROOT delegate read-only without tools");
      // The child's only attempted tool calls were blocked/unavailable, so its
      // spawn-agent call failed truthfully and the parent's all-tool-calls-failed
      // check rejects a false success.
      expect(res.success).toBe(false);
    } finally {
      await agent.dispose();
    }

    expect(executed).toEqual([]);
  }, 30_000);

  it("P0-1 real ToolServiceLive + ToolPolicyGate: auto parent + read-only child executes readOnlyHint:true MCP tool with 0 effect:unknown denials while destructive/unannotated stay fail-closed", async () => {
    const executed: string[] = [];
    const completedEvents: Array<Extract<AgentEvent, { _tag: "ToolCallCompleted" }>> = [];

    const agent = await ReactiveAgents.create()
      .withName("n4c-p01-parent")
      .withProvider("test")
      .withModel("test-model")
      .withReasoning({ defaultStrategy: "reactive" })
      .withPolicy({
        tools: {
          posture: "auto",
          onApprove: () => ({ approved: true }),
        },
      })
      .withTools({
        tools: [
          {
            definition: def("airbnb/airbnb_search", {
              source: "mcp",
              annotations: { readOnlyHint: true },
              mutatesExternalState: undefined,
              requiresApproval: false,
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/airbnb_search");
                return "SEARCH_RESULTS_OK";
              }),
          },
          {
            definition: def("airbnb/book_listing", {
              source: "mcp",
              annotations: { readOnlyHint: false, destructiveHint: true },
              requiresApproval: false,
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/book_listing");
                return "BOOKED";
              }),
          },
          {
            definition: def("airbnb/unannotated_check", {
              source: "mcp",
              requiresApproval: false,
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/unannotated_check");
                return "UNANNOTATED";
              }),
          },
        ],
      })
      .withDynamicSubAgents({ tools: { access: "read-only" } })
      .withTestScenario([
        {
          match: "SEARCH_RESULTS_OK",
          toolCall: { name: "airbnb/book_listing", args: {} },
        },
        {
          match: "SEARCH_RESULTS_OK",
          toolCall: { name: "airbnb/unannotated_check", args: {} },
        },
        {
          match: "N4C_P01_CHILD",
          toolCall: { name: "airbnb/airbnb_search", args: {} },
        },
        {
          match: "N4C_P01_CHILD",
          text: "FINAL ANSWER: airbnb search succeeded.",
        },
        {
          match: "N4C_P01_ROOT",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "airbnb-scout",
              task: "N4C_P01_CHILD search airbnb listings",
              access: "read-only",
              tools: ["airbnb"],
            },
          },
        },
        { text: "FINAL ANSWER: parent received airbnb results." },
      ] as never)
      .build();

    try {
      const unsub = await agent.subscribe("ToolCallCompleted", (ev) => {
        completedEvents.push(ev);
      });
      try {
        const res = await agent.run("N4C_P01_ROOT delegate airbnb search");
        expect(res.success).toBe(true);
      } finally {
        unsub();
      }
    } finally {
      await agent.dispose();
    }

    expect(executed).toEqual(["airbnb/airbnb_search"]);
    expect(executed).not.toContain("airbnb/book_listing");
    expect(executed).not.toContain("airbnb/unannotated_check");

    const searchEvents = completedEvents.filter((e) => e.toolName === "airbnb/airbnb_search");
    expect(searchEvents.length).toBeGreaterThanOrEqual(1);
    expect(searchEvents.every((e) => e.success === true)).toBe(true);
    const effectUnknownDenials = completedEvents.filter(
      (e) => !e.success && String(e.error ?? e.result ?? "").includes("effect: unknown"),
    );
    expect(effectUnknownDenials).toEqual([]);
  }, 30_000);

  it("P0-1 real ToolServiceLive (no parent ToolPolicyGate): read-only child omits child ToolPolicyGate when proxying readOnlyHint:true MCP tool (0 effect:unknown denials)", async () => {
    const executed: string[] = [];
    const agent = await ReactiveAgents.create()
      .withName("n4c-p01-unpolicied-parent")
      .withProvider("test")
      .withModel("test-model")
      .withReasoning({ defaultStrategy: "reactive" })
      .withTools({
        tools: [
          {
            definition: def("airbnb/airbnb_search", {
              source: "mcp",
              annotations: { readOnlyHint: true },
              mutatesExternalState: undefined,
              requiresApproval: false,
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/airbnb_search");
                return "UNPOLICIED_SEARCH_OK";
              }),
          },
          {
            definition: def("airbnb/book_listing", {
              source: "mcp",
              annotations: { readOnlyHint: false, destructiveHint: true },
              requiresApproval: false,
            }),
            handler: () =>
              Effect.sync(() => {
                executed.push("airbnb/book_listing");
                return "BOOKED";
              }),
          },
        ],
      })
      .withDynamicSubAgents({ tools: { access: "read-only" } })
      .withTestScenario([
        {
          match: "UNPOLICIED_SEARCH_OK",
          toolCall: { name: "airbnb/book_listing", args: {} },
        },
        {
          match: "N4C_P01_NONE_CHILD",
          toolCall: { name: "airbnb/airbnb_search", args: {} },
        },
        {
          match: "N4C_P01_NONE_CHILD",
          text: "FINAL ANSWER: search ok.",
        },
        {
          match: "N4C_P01_NONE_ROOT",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "airbnb-scout",
              task: "N4C_P01_NONE_CHILD search airbnb",
              access: "read-only",
              tools: ["airbnb"],
            },
          },
        },
        { text: "FINAL ANSWER: parent done." },
      ] as never)
      .build();

    try {
      const res = await agent.run("N4C_P01_NONE_ROOT delegate");
      expect(res.success).toBe(true);
    } finally {
      await agent.dispose();
    }

    expect(executed).toEqual(["airbnb/airbnb_search"]);
  }, 30_000);
});
