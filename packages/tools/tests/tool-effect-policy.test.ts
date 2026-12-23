import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import {
  ToolPolicyGate,
  makeToolPolicyGate,
  makeToolPolicyGateLayer,
  type ToolPolicyConfig,
  type ToolPolicyRequest,
} from "../src/governance/tool-policy-gate.js";
import { resolveToolEffect, toolEffect } from "../src/read-only.js";
import { classifyMCPToolMutation } from "../src/mcp/read-only-classification.js";
import type { ToolDefinition } from "../src/types.js";

const makeDef = (name: string, overrides: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `test tool ${name}`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function",
  ...overrides,
});

const req = (toolName: string, effect?: ToolPolicyRequest["effect"]): ToolPolicyRequest => ({
  toolName,
  riskLevel: "low",
  requiresApproval: false,
  arguments: {},
  agentId: "a",
  sessionId: "s",
  ...(effect !== undefined ? { effect } : {}),
});

const evalWith = (config: ToolPolicyConfig, r: ToolPolicyRequest) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* makeToolPolicyGate(config);
      return yield* gate.evaluate(r);
    }),
  );

describe("toolEffect / resolveToolEffect", () => {
  test("destructive marker yields 'destructive' before read/write", () => {
    expect(toolEffect({ destructive: true, mutatesExternalState: true, requiresApproval: false })).toBe("destructive");
    expect(toolEffect({ destructive: true, mutatesExternalState: false, requiresApproval: false })).toBe("destructive");
  });

  test("unannotated stays unknown; existing mapping unchanged", () => {
    expect(toolEffect(makeDef("x"))).toBe("unknown");
    expect(toolEffect(makeDef("x", { mutatesExternalState: false }))).toBe("read");
    expect(toolEffect(makeDef("x", { mutatesExternalState: true }))).toBe("write");
  });

  test("effectOf(args) overrides the static effect per call", () => {
    const def = makeDef("shell", {
      mutatesExternalState: true,
      effectOf: (args) => (args.command === "ls" ? "read" : "destructive"),
    });
    expect(resolveToolEffect(def, { command: "ls" })).toBe("read");
    expect(resolveToolEffect(def, { command: "rm -rf /" })).toBe("destructive");
  });

  test("no effectOf falls back to the static effect", () => {
    expect(resolveToolEffect(makeDef("w", { mutatesExternalState: true }), {})).toBe("write");
  });

  test("MCP destructiveHint still classifies as mutating (semantics kept)", () => {
    expect(classifyMCPToolMutation({ readOnly: true, trustAnnotations: true }, "t", { destructiveHint: true })).toBe(true);
  });
});

describe("ToolPolicyGate effects rules", () => {
  const effects: ToolPolicyConfig["effects"] = {
    write: { action: "require-approval" },
    destructive: { action: "deny", reason: "no destructive" },
  };

  test("effects unset: decision identical, carries no effect key", async () => {
    const d = await evalWith({}, req("t", "destructive"));
    expect(d).toEqual({ decision: "allow" });
  });

  test("effects rule applies when no name rule matched", async () => {
    const d = await evalWith({ effects }, req("t", "write"));
    expect(d.decision).toBe("require-approval");
    expect(d.effect).toBe("write");
    const x = await evalWith({ effects }, req("t", "destructive"));
    expect(x.decision).toBe("deny");
    expect(x.reason).toBe("no destructive");
    expect(x.effect).toBe("destructive");
  });

  test("effect without an effects rule falls to defaultAction", async () => {
    const d = await evalWith({ effects, defaultAction: "deny" }, req("t", "read"));
    expect(d.decision).toBe("deny");
    const a = await evalWith({ effects }, req("t", "read"));
    expect(a.decision).toBe("allow");
  });

  test("effects.unknown applies to unannotated tools", async () => {
    const d = await evalWith({ effects: { unknown: { action: "deny" } } }, req("t", "unknown"));
    expect(d.decision).toBe("deny");
    expect(d.reason).toContain("unknown");
  });

  test("exact name beats effects rule", async () => {
    const d = await evalWith(
      { rules: { t: { action: "allow" } }, effects },
      req("t", "destructive"),
    );
    expect(d.decision).toBe("allow");
  });

  test("most specific glob beats effects rule", async () => {
    const d = await evalWith(
      { rules: { "fs-*": { action: "allow" }, "*": { action: "allow" } }, effects },
      req("fs-rm", "destructive"),
    );
    expect(d.decision).toBe("allow");
  });

  test("effects rule beats defaultAction", async () => {
    const d = await evalWith({ effects: { read: { action: "allow" } }, defaultAction: "deny" }, req("t", "read"));
    expect(d.decision).toBe("allow");
  });

  test("effects rule budget is enforced and rolled back consistently", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({ effects: { write: { maxCalls: 1 } } });
        const r = req("t", "write");
        const first = yield* gate.evaluate(r);
        const second = yield* gate.evaluate(r);
        yield* gate.rollback(r);
        const usage = yield* gate.getUsage({ toolName: "t", agentId: "a", sessionId: "s" });
        const third = yield* gate.evaluate(r);
        return { first, second, usage, third };
      }),
    );
    expect(result.first.decision).toBe("allow");
    expect(result.second.decision).toBe("deny");
    expect(result.second.kind).toBe("budget-exceeded");
    expect(result.usage).toEqual({ calls: 0, cost: 0 });
    expect(result.third.decision).toBe("allow");
  });
});

describe("MCP destructiveHint registers effect 'destructive'", () => {
  const TOOLS = [
    { name: "wipe", annotations: { readOnlyHint: true, destructiveHint: true } },
    { name: "plain" },
  ].map((t) => ({ ...t, description: t.name, inputSchema: { type: "object", properties: {} } }));

  test("destructiveHint beats readOnly declaration; unannotated read-only stays read", async () => {
    const server = Bun.serve({
      port: 0,
      idleTimeout: 5,
      fetch(r) {
        if (r.method !== "POST") return new Response("Not Found", { status: 404 });
        return r.json().then((body: { id: unknown; method: string }) => {
          if (body.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "stub", version: "1.0.0" },
              },
            });
          }
          if (body.method === "tools/list") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: TOOLS } });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
        });
      },
    });
    try {
      const effects = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.connectMCPServer({
            name: "s",
            transport: "streamable-http",
            endpoint: `http://localhost:${server.port}/mcp`,
            readOnly: true,
            trustAnnotations: true,
          });
          const wipe = yield* tools.getTool("s/wipe");
          const plain = yield* tools.getTool("s/plain");
          return [resolveToolEffect(wipe, {}), resolveToolEffect(plain, {})];
        }).pipe(Effect.provide(ToolServiceLive.pipe(Layer.provide(EventBusLive)))),
      );
      expect(effects).toEqual(["destructive", "read"]);
    } finally {
      server.stop(true);
    }
  });
});

describe("ToolService.execute resolves effect per call", () => {
  const run = (config: ToolPolicyConfig, def: ToolDefinition, args: Record<string, unknown>) => {
    const layer = Layer.provideMerge(
      ToolServiceLive.pipe(Layer.provide(EventBusLive)),
      makeToolPolicyGateLayer(config),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(def, () => Effect.succeed("ran"));
        return yield* svc
          .execute({ toolName: def.name, arguments: args, agentId: "a", sessionId: "s" })
          .pipe(Effect.either);
      }).pipe(Effect.provide(layer)) as Effect.Effect<unknown, never, never>,
    );
  };

  test("effectOf drives the effects rule per call", async () => {
    const def = makeDef("shell", {
      parameters: [{ name: "command", type: "string", description: "cmd", required: true }],
      effectOf: (a) => (a.command === "ls" ? "read" : "destructive"),
    });
    const cfg: ToolPolicyConfig = { effects: { destructive: { action: "deny", reason: "blocked-destructive" } } };
    const ok = (await run(cfg, def, { command: "ls" })) as { _tag: string };
    expect(ok._tag).toBe("Right");
    const bad = (await run(cfg, def, { command: "rm x" })) as { _tag: string; left?: { message: string } };
    expect(bad._tag).toBe("Left");
    expect(bad.left?.message).toBe("blocked-destructive");
  });

  test("gate sees the resolved effect on the request", async () => {
    const seen: Array<ToolPolicyRequest["effect"]> = [];
    const gateLayer = Layer.succeed(ToolPolicyGate, {
      evaluate: (r: ToolPolicyRequest) => {
        seen.push(r.effect);
        return Effect.succeed({ decision: "allow" as const });
      },
    });
    const layer = Layer.provideMerge(ToolServiceLive.pipe(Layer.provide(EventBusLive)), gateLayer);
    await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("d", { destructive: true }), () => Effect.succeed("ran"));
        yield* svc.execute({ toolName: "d", arguments: {}, agentId: "a", sessionId: "s" });
      }).pipe(Effect.provide(layer)) as Effect.Effect<void, unknown, never>,
    );
    expect(seen).toEqual(["destructive"]);
  });
});
