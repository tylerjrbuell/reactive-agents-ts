// Run: bun test packages/runtime/tests/seam-mcp-allowlist-glob.test.ts --timeout 30000
//
// Seam pin: a `<server>/*` entry in `allowedTools` grants that MCP server's
// tools at every runtime site that compares names with the list. It used to be
// compared as an exact string, so it marked the server restricted and matched
// none of its tools: a server loaded mid-run was hidden and refused.
//
// RED-ON-CUT: in mcp-allowlist.ts skip every tool of a restricted server
// (drop the matchesAllowedTool check) and the engine test fails.
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Effect, Ref, Schema } from "effect";
import { EventBusLive, rootContext } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { currentDiscoveredToolsStore, defineTool, ToolService, type ToolDefinition } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import { computeExposedToolNames } from "../src/builder/contract-tool-set.js";
import { discoveredToolsBinding, pruneDiscoveredTools } from "../src/chat/discovered-tools-carry.js";
import { mergeBehavioralContractIntoConfig } from "../src/engine/phases/agent-loop/behavioral-contract-bridge.js";
import { withAttachedMcpTools } from "../src/engine/phases/agent-loop/setup/mcp-allowlist.js";
import { prepareReasoningToolSchemas } from "../src/engine/phases/agent-loop/setup/tool-schemas.js";
import { checkAllowedToolsMismatch } from "../src/engine/util.js";
import { buildToolsLayer } from "../src/runtime-tools-layer.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";

/** Real stdio server with two tools: `echo` (answers `echo:<text>`) and `shout`. */
const MATRIX = {
  name: "matrix",
  transport: "stdio" as const,
  command: "bun",
  args: [join(import.meta.dir, "fixtures", "echo-stdio-mcp-server.ts")],
};

type Service = ToolService["Type"];

const call = (ts: Service, toolName: string) =>
  Effect.either(ts.execute({ toolName, arguments: { text: "hi" }, agentId: "a", sessionId: "s" }));

/** Run `body` against the filtered ToolService the runtime builds for `opts`. */
const withService = <A>(
  opts: { allowedTools: string[]; forbiddenTools?: string[] },
  body: (ts: Service) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const layer = buildToolsLayer({ enableTools: true, ...opts }, EventBusLive);
  if (!layer) return Promise.reject("tools layer disabled");
  return Effect.runPromise(ToolService.pipe(Effect.flatMap(body), Effect.provide(layer), Effect.scoped));
};

/** One run that loads the server mid-run, then calls `toolName`. */
async function loadThenCall(allowedTools: readonly string[], toolName: string) {
  const live: { connect?: () => Promise<unknown> } = {};
  const loader = defineTool({
    name: "load_mcp_server",
    description: "Connect one registered MCP server.",
    input: Schema.Struct({ server: Schema.String }),
    handler: async () => {
      await live.connect?.();
      return JSON.stringify({ loaded: true, name: "matrix" });
    },
  });
  const agent = await ReactiveAgents.create()
    .withName("mcp-allowlist-glob")
    .withProvider("test")
    .withTestScenario([
      { toolCall: { name: "load_mcp_server", args: { server: "matrix" } } },
      { toolCall: { name: toolName, args: { text: "hello" } } },
      { text: "Done." },
    ])
    .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
    .withRequiredTools({ adaptive: false })
    .withTools({ tools: [loader], allowedTools: [...allowedTools] })
    .withMaxIterations(5)
    .build();
  const onService = <A>(body: (ts: Service) => Effect.Effect<A, unknown>): Promise<A> =>
    agent.runtime.runPromise(Effect.flatMap(ToolService, body));
  live.connect = () => onService((ts) => ts.connectMCPServer(MATRIX));
  try {
    const results: string[] = [];
    // The task names no tool, so no task-name pin can mask a missing refresh.
    for await (const e of agent.runStream("Load the server and send it a greeting.", { density: "full" })) {
      if (e._tag === "ToolCallCompleted" && e.toolName === toolName && e.success) results.push(e.result ?? "");
    }
    const listed = await onService((ts) => ts.listTools().pipe(Effect.map((d) => d.map((t) => t.name))));
    return { results, listed };
  } finally {
    await agent.dispose();
  }
}

describe("a server loaded mid-run (real engine, real stdio server)", () => {
  it("'<server>/*' lists its tools and the call reaches the server", async () => {
    const { results, listed } = await loadThenCall(["load_mcp_server", "matrix/*"], "matrix/echo");
    expect(listed).toContain("matrix/echo");
    expect(listed).toContain("matrix/shout");
    expect(results.join()).toContain("echo:hello");
  }, 60_000);

  it("an exact entry alone still hides and blocks the server's other tools", async () => {
    const { results, listed } = await loadThenCall(["load_mcp_server", "matrix/echo"], "matrix/shout");
    expect(listed).toContain("matrix/echo");
    expect(listed).not.toContain("matrix/shout");
    expect(results).toEqual([]);
  }, 60_000);
});

describe("filtered ToolService", () => {
  it("whitespace-padded '<server>/*' lists, describes and runs the tools", async () => {
    const out = await withService({ allowedTools: ["  matrix/* "] }, (ts) =>
      Effect.gen(function* () {
        yield* ts.connectMCPServer(MATRIX);
        const fc = (yield* ts.toFunctionCallingFormat()).map((t) => t.name);
        return { fc, def: (yield* ts.getTool("matrix/echo")).name, res: yield* call(ts, "matrix/echo") };
      }),
    );
    expect(out.fc).toContain("matrix/shout");
    expect(out.def).toBe("matrix/echo");
    expect(JSON.stringify(out.res)).toContain("echo:hi");
  }, 30_000);

  it("a forbidden tool under '<server>/*' stays hidden and refused, also by a near-miss name", async () => {
    const out = await withService({ allowedTools: ["matrix/*"], forbiddenTools: ["matrix/shout"] }, (ts) =>
      Effect.gen(function* () {
        yield* ts.connectMCPServer(MATRIX);
        return {
          names: (yield* ts.listTools()).map((t) => t.name),
          exact: yield* call(ts, "matrix/shout"),
          // The registry heals these to matrix/shout.
          typo: yield* call(ts, "matrix/shouts"),
          variant: yield* Effect.either(ts.getTool("matrix/Shout")),
          healed: yield* call(ts, "matrix/Echo"),
        };
      }),
    );
    expect(out.names).toContain("matrix/echo");
    expect(out.names).not.toContain("matrix/shout");
    expect([out.exact._tag, out.typo._tag, out.variant._tag]).toEqual(["Left", "Left", "Left"]);
    expect(out.healed._tag).toBe("Right");
  }, 30_000);

  it("a cold call to a lazily registered server connects it when an entry matches", async () => {
    for (const entry of ["matrix/*", "matrix/echo"]) {
      const res = await withService({ allowedTools: [entry] }, (ts) =>
        Effect.gen(function* () {
          yield* ts.registerLazyMCPServer!(MATRIX);
          return yield* call(ts, "matrix/echo");
        }),
      );
      expect(JSON.stringify(res)).toContain("echo:hi");
    }
  }, 30_000);

  it("a cold tool with no matching entry, or a forbidden one, is refused and never connects", async () => {
    const arms = [
      { allowedTools: ["matrix/echo"] },
      { allowedTools: ["file-read"] },
      { allowedTools: ["matrix/*"], forbiddenTools: ["matrix/shout"] },
      { allowedTools: ["matrix/shout"], forbiddenTools: ["matrix/shout"] },
    ];
    for (const arm of arms) {
      const out = await withService(arm, (ts) =>
        Effect.gen(function* () {
          yield* ts.registerLazyMCPServer!(MATRIX);
          return { res: yield* call(ts, "matrix/shout"), servers: yield* ts.listMCPServers() };
        }),
      );
      expect(out.res._tag).toBe("Left");
      expect(out.servers).toEqual([]);
    }
  }, 30_000);
});

describe("other sites that compare names with the list", () => {
  const defs = ["matrix/echo", "matrix/shout", "github/issue"].map(
    (name): ToolDefinition => ({
      name,
      description: name,
      parameters: [],
      riskLevel: "low",
      timeoutMs: 1_000,
      requiresApproval: false,
      source: "mcp",
    }),
  );

  it("withAttachedMcpTools: '<server>/*' grants the server's tools minus forbidden and keeps the entry", () => {
    expect(withAttachedMcpTools(["matrix/*"], defs, ["matrix/shout"])).toEqual(["matrix/*", "matrix/echo", "github/issue"]);
    expect(withAttachedMcpTools(["matrix/echo"], defs, undefined)).toEqual(["matrix/echo", "github/issue"]);
  });

  it("prepareReasoningToolSchemas: visible and exposed sets honor the entry", async () => {
    const schemas = defs.map((d) => ({ name: d.name, description: d.description, parameters: [] }));
    const out = await Effect.runPromise(
      prepareReasoningToolSchemas({
        config: { ...defaultReactiveAgentsConfig("a"), forbiddenTools: ["matrix/shout"] },
        task: { input: "hi" } as never,
        availableToolSchemas: schemas,
        availableToolNames: schemas.map((s) => s.name),
        effectiveAllowedTools: ["matrix/*"],
        effectiveFocusedTools: [],
        effectiveRequiredTools: undefined,
        classifiedRelevantTools: undefined,
        resolvedCalibration: undefined,
        obs: null,
        isNormal: false,
      }),
    );
    expect(out.availableToolSchemas.map((t) => t.name)).toEqual(["matrix/echo"]);
    expect(out.exposedToolSchemas.map((t) => t.name)).toEqual(["matrix/echo"]);
  });

  it("checkAllowedToolsMismatch: '<server>/*' is never reported, a missing exact name still is", () => {
    expect(checkAllowedToolsMismatch([" matrix/* ", "later/*", "matrix/nope"], defs)).toEqual(["matrix/nope"]);
  });

  it("computeExposedToolNames: a custom tool under the prefix survives", () => {
    const custom = (name: string) =>
      defineTool({ name, description: name, input: Schema.Struct({}), handler: async () => "ok" });
    expect(
      computeExposedToolNames({ tools: [custom("matrix/echo"), custom("other")], allowedTools: ["matrix/*"] }),
    ).toEqual(["matrix/echo"]);
  });

  it("behavioral contract: the intersection keeps the narrower entry in either order", () => {
    const merge = (config: string[], contract: string[]) =>
      mergeBehavioralContractIntoConfig(
        { ...defaultReactiveAgentsConfig("a"), allowedTools: config },
        { allowedTools: contract },
      ).allowedTools;
    expect(merge(["matrix/*"], ["matrix/echo"])).toEqual(["matrix/echo"]);
    expect(merge(["matrix/echo"], ["matrix/*"])).toEqual(["matrix/echo"]);
    expect(merge(["matrix/*", "a"], [" matrix/* ", "b"])).toEqual(["matrix/*"]);
  });

  it("pruneDiscoveredTools: a carried tool under the prefix stays, others go", async () => {
    const kept = await Effect.runPromise(
      Effect.gen(function* () {
        yield* pruneDiscoveredTools({
          registered: new Set(defs.map((d) => d.name)),
          allowed: ["matrix/*"],
          forbidden: ["matrix/shout"],
        });
        return [...(yield* Ref.get(yield* currentDiscoveredToolsStore))];
      }).pipe(withRunScope(rootContext("prune-glob", "agent"), ...discoveredToolsBinding(defs.map((d) => d.name)))),
    );
    expect(kept).toEqual(["matrix/echo"]);
  });
});
