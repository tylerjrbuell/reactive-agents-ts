import { Effect, Layer } from "effect";
import { describe, it, expect, beforeEach, afterEach } from "bun:test";

import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import {
  ToolPolicyGate,
  makeToolPolicyGateLayer,
} from "../src/governance/tool-policy-gate.js";
import { ToolApprovalGate } from "../src/governance/tool-approval-gate.js";

/** Mock streamable-http MCP server that counts `initialize` handshakes. */
const createCountingMcpServer = () => {
  const counts = { initialize: 0, calls: 0 };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 5,
    async fetch(req) {
      if (req.method !== "POST") return new Response("Not Found", { status: 404 });
      const body = (await req.json()) as { id?: number; method: string };
      if (body.method === "initialize") {
        counts.initialize += 1;
        // Widen the race window so concurrent cold calls overlap.
        await new Promise((r) => setTimeout(r, 40));
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "lazy-mcp", version: "1.0.0" },
          },
        });
      }
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              { name: "echo", description: "Echo", inputSchema: { type: "object" } },
              { name: "get_page", description: "Get a page", inputSchema: { type: "object" } },
            ],
          },
        });
      }
      if (body.method === "tools/call") {
        counts.calls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "echoed" }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
    },
  });
  return { server, counts };
};

const call = (toolName: string) => ({
  toolName,
  arguments: {},
  agentId: "agent-1",
  sessionId: "session-1",
});

const baseLayer = ToolServiceLive.pipe(Layer.provide(EventBusLive));

describe("ToolService.execute — cold lazy MCP auto-hydrate", () => {
  let mock: ReturnType<typeof createCountingMcpServer>;
  const lazyConfig = () => ({
    name: "lazy",
    transport: "streamable-http" as const,
    endpoint: `http://localhost:${mock.server.port}/mcp`,
  });

  beforeEach(() => {
    mock = createCountingMcpServer();
  });
  afterEach(() => {
    mock.server.stop(true);
  });

  it("hydrates a cold lazy server and runs the tool on the first call", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      expect(yield* tools.listLazyMCPServers!()).toEqual(["lazy"]);
      expect(yield* tools.listMCPServers()).toHaveLength(0);
      const out = yield* tools.execute(call("lazy/echo"));
      expect(out.success).toBe(true);
      expect(out.toolName).toBe("lazy/echo");
      expect(mock.counts.initialize).toBe(1);
      expect(mock.counts.calls).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("does not reconnect on the second call", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      yield* tools.execute(call("lazy/echo"));
      yield* tools.execute(call("lazy/echo"));
      expect(mock.counts.initialize).toBe(1);
      expect(mock.counts.calls).toBe(2);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("coalesces concurrent cold calls to a single connect", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const outs = yield* Effect.all(
        [1, 2, 3, 4].map(() => tools.execute(call("lazy/echo"))),
        { concurrency: "unbounded" },
      );
      expect(outs.every((o) => o.success)).toBe(true);
      expect(mock.counts.initialize).toBe(1);
      expect(mock.counts.calls).toBe(4);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("fails with ToolNotFoundError for an unregistered server", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const err = yield* Effect.flip(tools.execute(call("other/echo")));
      expect(err._tag).toBe("ToolNotFoundError");
      expect(mock.counts.initialize).toBe(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("fails with ToolExecutionError (cause MCPConnectionError) when connect fails, then retries", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
      const deadPort = dead.port;
      dead.stop(true);
      yield* tools.registerLazyMCPServer!({
        name: "lazy",
        transport: "streamable-http",
        endpoint: `http://localhost:${deadPort}/mcp`,
      });
      const err = yield* Effect.flip(tools.execute(call("lazy/echo")));
      expect(err._tag).toBe("ToolExecutionError");
      if (err._tag === "ToolExecutionError") {
        expect((err.cause as { _tag?: string })._tag).toBe("MCPConnectionError");
      }
      // Failure is not cached: re-registering a reachable config then succeeds.
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const out = yield* tools.execute(call("lazy/echo"));
      expect(out.success).toBe(true);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("fails with ToolNotFoundError naming server and tool when the tool is missing after hydration", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const err = yield* Effect.flip(tools.execute(call("lazy/missing")));
      expect(err._tag).toBe("ToolNotFoundError");
      expect(err.message).toContain("lazy");
      expect(err.message).toContain("missing");
      // A repeat miss does not reconnect the already-live server.
      yield* Effect.flip(tools.execute(call("lazy/missing")));
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("a cold call to a typo of a real tool never runs that tool", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      // Concurrent, so one call connects and the other joins its connect.
      const results = yield* Effect.all(
        ["lazy/echos", "lazy/get_pages"].map((name) => Effect.either(tools.execute(call(name)))),
        { concurrency: "unbounded" },
      );
      expect(mock.counts.initialize).toBe(1);
      expect(mock.counts.calls).toBe(0);
      const errors = results.map((r) =>
        r._tag === "Left" ? { tag: r.left._tag, message: r.left.message } : r.right.toolName,
      );
      expect(errors).toEqual([
        { tag: "ToolNotFoundError", message: expect.stringContaining("lazy/echos") },
        { tag: "ToolNotFoundError", message: expect.stringContaining("lazy/get_pages") },
      ]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("a cold call that differs only in separators or case still runs the tool", async () => {
    for (const name of ["lazy/get-page", "lazy/Get_Page"]) {
      const before = mock.counts.calls;
      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.registerLazyMCPServer!(lazyConfig());
        const out = yield* tools.execute(call(name));
        expect(out.success).toBe(true);
        expect(out.toolName).toBe("lazy/get_page");
        expect(mock.counts.calls).toBe(before + 1);
      });
      await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
    }
  });

  it("a typo is still healed once the server is connected", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      yield* tools.execute(call("lazy/echo"));
      const out = yield* tools.execute(call("lazy/echos"));
      expect(out.toolName).toBe("lazy/echo");
      expect(mock.counts.calls).toBe(2);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  });

  it("a ToolPolicyGate deny on '<server>/*' stops the call before any connect", async () => {
    const layer = ToolServiceLive.pipe(
      Layer.provideMerge(makeToolPolicyGateLayer({ rules: { "lazy/*": { action: "deny" } } })),
      Layer.provide(EventBusLive),
    );
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const err = yield* Effect.flip(tools.execute(call("lazy/echo")));
      expect(err._tag).toBe("ToolAuthorizationError");
      expect(mock.counts.initialize).toBe(0);
      expect(yield* tools.listMCPServers()).toHaveLength(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  });

  it("require-approval policy is still enforced after hydration (fail-closed without a gate)", async () => {
    const layer = ToolServiceLive.pipe(
      Layer.provideMerge(
        makeToolPolicyGateLayer({ rules: { "lazy/*": { action: "require-approval" } } }),
      ),
      Layer.provide(EventBusLive),
    );
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const err = yield* Effect.flip(tools.execute(call("lazy/echo")));
      expect(err._tag).toBe("ToolAuthorizationError");
      expect(mock.counts.calls).toBe(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  });

  it("require-approval policy consults the ToolApprovalGate and a denial blocks the handler", async () => {
    let asked = 0;
    const gateLayer = Layer.succeed(ToolApprovalGate, {
      authorize: () => {
        asked += 1;
        return Effect.succeed({ approved: false, reason: "nope" });
      },
    });
    const layer = ToolServiceLive.pipe(
      Layer.provideMerge(
        makeToolPolicyGateLayer({ rules: { "lazy/*": { action: "require-approval" } } }),
      ),
      Layer.provideMerge(gateLayer),
      Layer.provide(EventBusLive),
    );
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const err = yield* Effect.flip(tools.execute(call("lazy/echo")));
      expect(err._tag).toBe("ToolAuthorizationError");
      expect(mock.counts.calls).toBe(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(asked).toBe(1);
  });
});

describe("ToolService.hydrateLazyMCPServer", () => {
  let mock: ReturnType<typeof createCountingMcpServer>;
  const lazyConfig = () => ({
    name: "lazy",
    transport: "streamable-http" as const,
    endpoint: `http://localhost:${mock.server.port}/mcp`,
  });

  beforeEach(() => {
    mock = createCountingMcpServer();
  });
  afterEach(() => {
    mock.server.stop(true);
  });

  it("connects a registered lazy server once and registers its tools", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      expect(yield* tools.listMCPServers()).toHaveLength(0);

      const server = yield* tools.hydrateLazyMCPServer!("lazy", {
        agentId: "agent-1",
        sessionId: "session-1",
      });
      expect(server.name).toBe("lazy");
      expect(server.tools).toEqual(["echo", "get_page"]);
      expect(mock.counts.initialize).toBe(1);

      const mcpTools = yield* tools.listTools({ source: "mcp" });
      expect(mcpTools.map((t) => t.name).sort()).toEqual(["lazy/echo", "lazy/get_page"]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  }, 15000);

  it("returns an already-connected server without reconnecting", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());

      const first = yield* tools.hydrateLazyMCPServer!("lazy");
      const second = yield* tools.hydrateLazyMCPServer!("lazy");
      expect(first.name).toBe("lazy");
      expect(second.name).toBe("lazy");
      expect(second.tools).toEqual(first.tools);
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  }, 15000);

  it("coalesces concurrent hydrateLazyMCPServer calls into one connect", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());

      const servers = yield* Effect.all(
        [1, 2, 3, 4].map(() => tools.hydrateLazyMCPServer!("lazy")),
        { concurrency: "unbounded" },
      );
      expect(servers).toHaveLength(4);
      expect(servers.every((s) => s.name === "lazy")).toBe(true);
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  }, 15000);

  it("fails with ToolNotFoundError for an unregistered server", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());

      const err = yield* Effect.flip(tools.hydrateLazyMCPServer!("unknown-server"));
      expect(err._tag).toBe("ToolNotFoundError");
      expect(mock.counts.initialize).toBe(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  }, 15000);

  it("fails with ToolAuthorizationError without connecting when ToolPolicyGate denies", async () => {
    const layer = ToolServiceLive.pipe(
      Layer.provideMerge(makeToolPolicyGateLayer({ rules: { "lazy/*": { action: "deny" } } })),
      Layer.provide(EventBusLive),
    );
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());

      const err = yield* Effect.flip(
        tools.hydrateLazyMCPServer!("lazy", { agentId: "agent-1", sessionId: "session-1" }),
      );
      expect(err._tag).toBe("ToolAuthorizationError");
      expect(mock.counts.initialize).toBe(0);
      expect(yield* tools.listMCPServers()).toHaveLength(0);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  }, 15000);

  it("allows hydration under posture: auto unless explicitly denied, and respects explicit deny", async () => {
    const autoLayer = ToolServiceLive.pipe(
      Layer.provideMerge(makeToolPolicyGateLayer({ posture: "auto" })),
      Layer.provide(EventBusLive),
    );
    const allowedProgram = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const server = yield* tools.hydrateLazyMCPServer!("lazy", {
        agentId: "agent-1",
        sessionId: "session-1",
      });
      expect(server.name).toBe("lazy");
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(allowedProgram.pipe(Effect.provide(autoLayer)));

    const deniedLayer = ToolServiceLive.pipe(
      Layer.provideMerge(
        makeToolPolicyGateLayer({
          posture: "auto",
          rules: { "lazy/*": { action: "deny" } },
        }),
      ),
      Layer.provide(EventBusLive),
    );
    const deniedProgram = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const err = yield* Effect.flip(
        tools.hydrateLazyMCPServer!("lazy", { agentId: "agent-1", sessionId: "session-1" }),
      );
      expect(err._tag).toBe("ToolAuthorizationError");
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(deniedProgram.pipe(Effect.provide(deniedLayer)));
  }, 15000);

  it("surfaces MCPConnectionError when connect fails and allows retry", async () => {
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
      const deadPort = dead.port;
      dead.stop(true);

      yield* tools.registerLazyMCPServer!({
        name: "lazy",
        transport: "streamable-http",
        endpoint: `http://localhost:${deadPort}/mcp`,
      });
      const err = yield* Effect.flip(tools.hydrateLazyMCPServer!("lazy"));
      expect(err._tag).toBe("MCPConnectionError");

      yield* tools.registerLazyMCPServer!(lazyConfig());
      const server = yield* tools.hydrateLazyMCPServer!("lazy");
      expect(server.name).toBe("lazy");
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(baseLayer)));
  }, 15000);

  it("performs a budget-neutral policy pre-check (rolls back when inspect is absent)", async () => {
    let evaluated = 0;
    let rolledBack = 0;
    const gateLayer = Layer.succeed(ToolPolicyGate, {
      evaluate: () => {
        evaluated += 1;
        return Effect.succeed({ decision: "allow" as const });
      },
      rollback: () => {
        rolledBack += 1;
        return Effect.void;
      },
    });
    const layer = ToolServiceLive.pipe(
      Layer.provideMerge(gateLayer),
      Layer.provide(EventBusLive),
    );
    const program = Effect.gen(function* () {
      const tools = yield* ToolService;
      yield* tools.registerLazyMCPServer!(lazyConfig());
      const server = yield* tools.hydrateLazyMCPServer!("lazy", {
        agentId: "agent-1",
        sessionId: "session-1",
      });
      expect(server.name).toBe("lazy");
      expect(mock.counts.initialize).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(evaluated).toBe(1);
    expect(rolledBack).toBe(1);
  }, 15000);
});
