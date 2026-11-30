// Run: bun test packages/runtime/tests/mcp-connect-failure-surface.test.ts --timeout 20000
//
// A failed HTTP MCP connect surfaces at build, typed. Before the fix the tool
// init layer (where MCP servers connect) was built lazily by ManagedRuntime:
// `build()` resolved, every `run()` rejected with a FiberFailure wrapper, and
// `dispose()` rejected again with the same late connect error. Now
// `builder/build-effect/mcp-connect-at-build.ts` builds the runtime inside
// `build()` / `buildEffect()` for an agent with MCP servers, and `build()`
// rethrows the raw `MCPConnectionError` (serverName, status, reason).
//
// RED-ON-CUT: drop the `connectMcpAtBuild(...)` call in
// `builder/build/build-effect.ts` (return the instantiated agent) and every
// case below fails: build resolves instead of rejecting.
import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Either } from "effect";
import { ReactiveAgents } from "../src/builder.js";

type Server = ReturnType<typeof Bun.serve>;
let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.stop(true);
  servers = [];
});

/** A local HTTP server that answers every request 401 (a sign-in is needed). */
const start401 = (): string => {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("unauthorized", { status: 401 }),
  });
  servers.push(s);
  return `http://127.0.0.1:${s.port}/mcp`;
};

/** A 127.0.0.1 URL nothing listens on (port taken, then released). */
const unreachableUrl = (): string => {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = s.port;
  s.stop(true);
  return `http://127.0.0.1:${port}/mcp`;
};

const builder = (name: string, endpoint: string) =>
  ReactiveAgents.create()
    .withName("mcp-connect-failure")
    .withProvider("test")
    .withMCP({ name, transport: "streamable-http", endpoint })
    .withTestScenario([{ text: "Done." }]);

interface ConnectFailure {
  readonly _tag?: string;
  readonly serverName?: string;
  readonly status?: number;
  readonly reason?: string;
}

const rejectionOf = async (p: Promise<unknown>): Promise<ConnectFailure> => {
  try {
    const agent = await p;
    // Built after all: release it so the test does not leak a runtime.
    await (agent as { dispose(): Promise<void> }).dispose().catch(() => undefined);
  } catch (e) {
    return e as ConnectFailure;
  }
  return expect.unreachable("expected build() to reject");
};

describe("MCP connect failure surfaces at build", () => {
  it("a 401 server: build() rejects with the raw MCPConnectionError, auth-required", async () => {
    const err = await rejectionOf(builder("locked", start401()).build());
    expect(err._tag).toBe("MCPConnectionError");
    expect(err.serverName).toBe("locked");
    expect(err.status).toBe(401);
    expect(err.reason).toBe("auth-required");
  });

  it("an unreachable URL: build() rejects with MCPConnectionError naming the server", async () => {
    const err = await rejectionOf(builder("gone", unreachableUrl()).build());
    expect(err._tag).toBe("MCPConnectionError");
    expect(err.serverName).toBe("gone");
    expect(err.reason).toBeUndefined();
  });

  it("buildEffect() fails in its typed channel with the same MCPConnectionError", async () => {
    const either = await Effect.runPromise(Effect.either(builder("locked", start401()).buildEffect()));
    expect(Either.isLeft(either)).toBe(true);
    if (Either.isRight(either)) {
      await either.right.dispose();
      return;
    }
    const err = either.left as ConnectFailure;
    expect(err._tag).toBe("MCPConnectionError");
    expect(err.serverName).toBe("locked");
    expect(err.reason).toBe("auth-required");
  });
});
