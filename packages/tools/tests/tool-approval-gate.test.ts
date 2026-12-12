import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import { ToolApprovalGate } from "../src/governance/tool-approval-gate.js";
import type { ToolDefinition } from "../src/types.js";

// Hotfix 0.5-3 (2026-07-07): ToolService.execute never enforced
// requiresApproval — only the kernel HITL gate did, and only on its path.
// The ToolApprovalGate is the service-layer choke every execute path shares;
// opt-in (serviceOption), so unprovided = today's documented no-enforcement
// contract (see requires-approval-enforcement.test.ts).

const handler = () => Effect.succeed("executed");

const approvalDef: ToolDefinition = {
  name: "danger-op",
  description: "a tool that needs approval",
  parameters: [],
  riskLevel: "high",
  timeoutMs: 5_000,
  requiresApproval: true,
  source: "function",
};

const safeDef: ToolDefinition = {
  name: "safe-op",
  description: "no approval needed",
  parameters: [],
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function",
};

const baseLayer = ToolServiceLive.pipe(Layer.provide(EventBusLive));

const run = <A, E>(
  eff: Effect.Effect<A, E, ToolService>,
  gateLayer?: Layer.Layer<ToolApprovalGate>,
) => {
  const layer = gateLayer ? Layer.provideMerge(baseLayer, gateLayer) : baseLayer;
  return Effect.runPromise(eff.pipe(Effect.provide(layer)) as Effect.Effect<A, E, never>);
};

const register = Effect.gen(function* () {
  const svc = yield* ToolService;
  yield* svc.register(approvalDef, handler);
  yield* svc.register(safeDef, handler);
  return svc;
});

describe("ToolApprovalGate enforcement", () => {
  test("no gate provided → requiresApproval tool executes (contract preserved)", async () => {
    const out = await run(
      Effect.gen(function* () {
        const svc = yield* register;
        return yield* svc.execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" });
      }),
    );
    expect(out.success).toBe(true);
  });

  test("gate denies → ToolAuthorizationError", async () => {
    const denyGate = Layer.succeed(ToolApprovalGate, {
      authorize: () => Effect.succeed({ approved: false, reason: "policy: high-risk denied" }),
    });
    const result = await run(
      Effect.gen(function* () {
        const svc = yield* register;
        return yield* svc
          .execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" })
          .pipe(Effect.either);
      }),
      denyGate,
    );
    expect(result._tag).toBe("Left");
    if (result._tag === "Left") {
      expect((result.left as { _tag: string })._tag).toBe("ToolAuthorizationError");
    }
  });

  test("gate approves → tool executes", async () => {
    const allowGate = Layer.succeed(ToolApprovalGate, {
      authorize: () => Effect.succeed({ approved: true }),
    });
    const out = await run(
      Effect.gen(function* () {
        const svc = yield* register;
        return yield* svc.execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" });
      }),
      allowGate,
    );
    expect(out.success).toBe(true);
  });

  test("gate is NOT consulted for tools that do not require approval", async () => {
    const denyGate = Layer.succeed(ToolApprovalGate, {
      authorize: () => Effect.succeed({ approved: false, reason: "should not be consulted" }),
    });
    const out = await run(
      Effect.gen(function* () {
        const svc = yield* register;
        return yield* svc.execute({ toolName: "safe-op", arguments: {}, agentId: "a", sessionId: "s" });
      }),
      denyGate,
    );
    expect(out.success).toBe(true);
  }, 15_000);

  test("FAIL-CLOSED: synchronous throw inside gate.authorize yields ToolAuthorizationError and never runs handler", async () => {
    let handlerCalls = 0;
    const throwingGate = Layer.succeed(ToolApprovalGate, {
      authorize: () => {
        throw new Error("policy engine crashed");
      },
    });
    const err = await run(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(approvalDef, () => {
          handlerCalls += 1;
          return Effect.succeed("should-never-run");
        });
        return yield* svc.execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" });
      }).pipe(Effect.flip),
      throwingGate,
    );
    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.message).toContain("fail-closed");
    expect(handlerCalls).toBe(0);
  }, 15_000);

  test("FAIL-CLOSED: Effect.die defect inside gate.authorize yields ToolAuthorizationError and never runs handler", async () => {
    let handlerCalls = 0;
    const defectGate = Layer.succeed(ToolApprovalGate, {
      authorize: () => Effect.die(new Error("unhandled defect")),
    });
    const err = await run(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(approvalDef, () => {
          handlerCalls += 1;
          return Effect.succeed("should-never-run");
        });
        return yield* svc.execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" });
      }).pipe(Effect.flip),
      defectGate,
    );
    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.message).toContain("fail-closed");
    expect(handlerCalls).toBe(0);
  }, 15_000);

  test("FAIL-CLOSED: gate.authorize exceeding timeoutMs yields ToolAuthorizationError and never runs handler", async () => {
    let handlerCalls = 0;
    const slowGate = Layer.succeed(ToolApprovalGate, {
      timeoutMs: 30,
      authorize: () => Effect.sleep("500 millis").pipe(Effect.as({ approved: true })),
    });
    const err = await run(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(approvalDef, () => {
          handlerCalls += 1;
          return Effect.succeed("should-never-run");
        });
        return yield* svc.execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" });
      }).pipe(Effect.flip),
      slowGate,
    );
    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.message).toContain("timed out");
    expect(handlerCalls).toBe(0);
  }, 15_000);

  test("gate.authorize completing within timeoutMs executes the tool", async () => {
    const fastGate = Layer.succeed(ToolApprovalGate, {
      timeoutMs: 500,
      authorize: () => Effect.succeed({ approved: true }),
    });
    const out = await run(
      Effect.gen(function* () {
        const svc = yield* register;
        return yield* svc.execute({ toolName: "danger-op", arguments: {}, agentId: "a", sessionId: "s" });
      }),
      fastGate,
    );
    expect(out.success).toBe(true);
  }, 15_000);
});
