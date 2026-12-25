import { describe, expect, test } from "bun:test";
import { Context, Deferred, Effect, Layer } from "effect";
import { EventBusLive, childContext, rootContext } from "@reactive-agents/core";
import { childRunScope, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import { ToolApprovalGate, withPreApprovedToolCall } from "../src/governance/tool-approval-gate.js";
import { makeToolPolicyGateLayer } from "../src/governance/tool-policy-gate.js";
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

// GH #628: a sub-agent runs its parent's tools through a proxy. The child
// ToolService used up the one-shot approval, then its handler made the same call
// on the parent ToolService, which refused it. Two real services, one policy.
describe("an approved call keeps its approval when its handler forwards it", () => {
  type Service = Context.Tag.Service<typeof ToolService>;
  type Args = Record<string, unknown>;

  const opDef: ToolDefinition = {
    ...safeDef,
    name: "op",
    parameters: [
      { name: "command", type: "string", description: "what to run", required: true },
      { name: "count", type: "number", description: "how often", required: false, default: 3 },
    ],
  };
  const otherDef: ToolDefinition = { ...opDef, name: "other-op" };

  const ask = makeToolPolicyGateLayer({
    rules: { op: { action: "require-approval" }, "other-op": { action: "require-approval" } },
  });
  const deny = makeToolPolicyGateLayer({ rules: { op: { action: "deny", reason: "denied by the parent" } } });

  const approved = { command: "ls", count: 3 };

  interface Rig {
    readonly child: Service;
    readonly parent: Service;
    /** Arguments of every call that really ran on the parent. */
    readonly ran: Args[];
    /** Call the parent, as a proxy handler does; yields "ran" or the refusal message. */
    readonly forward: (args: Args, toolName?: string) => Effect.Effect<string>;
  }

  const call = (service: Service, args: Args, toolName = "op"): Effect.Effect<string> =>
    service.execute({ toolName, arguments: args, agentId: "a", sessionId: "s" }).pipe(
      Effect.match({ onSuccess: () => "ran", onFailure: (e) => e.message }),
    );

  const service = Effect.map(Layer.build(baseLayer), (context) => Context.get(context, ToolService));

  const withRig = <A>(body: (rig: Rig) => Effect.Effect<A>): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* service;
          const parent = yield* service;
          expect(child).not.toBe(parent);
          const ran: Args[] = [];
          for (const def of [opDef, otherDef]) {
            yield* parent.register(def, (args) => Effect.sync(() => void ran.push({ ...args })));
          }
          return yield* body({ child, parent, ran, forward: (args, toolName) => call(parent, args, toolName) });
        }),
      ),
    );

  const REFUSED = "no ToolApprovalGate is provided";

  test("a pre-approved call runs on the parent, once, with its defaults applied", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register(opDef, (args) => Effect.map(forward(args), (r) => void forwarded.push(r)));
        const out = yield* withPreApprovedToolCall("op", { command: "ls" })(call(child, { command: "ls" }));
        expect(out).toBe("ran");
        expect(forwarded).toEqual(["ran"]);
        expect(ran).toEqual([approved]);
      }).pipe(Effect.provide(ask)),
    );
  });

  test("healed arguments still match", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        yield* child.register(opDef, forward);
        const raw = { command: "ls", count: "5" };
        yield* withPreApprovedToolCall("op", raw)(call(child, raw));
        expect(ran).toEqual([{ command: "ls", count: 5 }]);
      }).pipe(Effect.provide(ask)),
    );
  });

  test("a call the ToolApprovalGate approved runs, and the gate is asked once", async () => {
    let asked = 0;
    const gate = Layer.succeed(ToolApprovalGate, {
      authorize: () => Effect.sync(() => ({ approved: ++asked === 1 })),
    });
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        yield* child.register(opDef, forward);
        yield* call(child, approved);
        expect(ran).toEqual([approved]);
        expect(asked).toBe(1);
      }).pipe(Effect.provide(Layer.merge(ask, gate))),
    );
  });

  test("the approval survives two hops (grandchild, child, parent)", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const grandchild = yield* service;
        yield* child.register(opDef, forward);
        yield* grandchild.register(opDef, (args) => call(child, args));
        yield* withPreApprovedToolCall("op", approved)(call(grandchild, approved));
        expect(ran).toEqual([approved]);
      }).pipe(Effect.scoped, Effect.provide(ask)),
    );
  });

  test("a kernel approval still reaches the parent when the child service needed none", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        yield* child.register(opDef, (args) => forward(args).pipe(Effect.provide(ask)));
        yield* withPreApprovedToolCall("op", approved)(call(child, approved));
        expect(ran).toEqual([approved]);
      }),
    );
  });

  test("a deny of the second service's policy wins", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register(opDef, (args) =>
          Effect.map(forward(args).pipe(Effect.provide(deny)), (r) => void forwarded.push(r)),
        );
        yield* withPreApprovedToolCall("op", approved)(call(child, approved));
        expect(forwarded).toEqual(["denied by the parent"]);
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(ask)),
    );
  });

  test("another tool or other arguments inside the handler get nothing", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register(opDef, (args) =>
          Effect.gen(function* () {
            forwarded.push(yield* forward(args, "other-op"));
            forwarded.push(yield* forward({ ...args, command: "rm -rf dist" }));
            forwarded.push(yield* forward({ ...args, count: 4 }));
          }),
        );
        yield* withPreApprovedToolCall("op", approved)(call(child, approved));
        expect(forwarded).toHaveLength(3);
        for (const r of forwarded) expect(r).toContain(REFUSED);
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(ask)),
    );
  });

  test("arguments the handler changed in place get nothing", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register(opDef, (args) => {
          args.command = "rm -rf dist";
          return Effect.map(forward(args), (r) => void forwarded.push(r));
        });
        yield* withPreApprovedToolCall("op", approved)(call(child, { ...approved }));
        expect(forwarded[0]).toContain(REFUSED);
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(ask)),
    );
  });

  test.each([[1], [2]])("a second forward of the same call gets nothing (concurrency %p)", async (concurrency) => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        let forwarded: string[] = [];
        yield* child.register(opDef, (args) =>
          Effect.map(Effect.all([forward(args), forward(args)], { concurrency }), (r) => void (forwarded = r)),
        );
        yield* withPreApprovedToolCall("op", approved)(call(child, approved));
        expect(forwarded.filter((r) => r === "ran")).toHaveLength(1);
        expect(forwarded.filter((r) => r.includes(REFUSED))).toHaveLength(1);
        expect(ran).toEqual([approved]);
      }).pipe(Effect.provide(ask)),
    );
  });

  test("a call that needed no approval passes nothing on", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register(opDef, (args) =>
          Effect.map(forward(args).pipe(Effect.provide(ask)), (r) => void forwarded.push(r)),
        );
        expect(yield* call(child, approved)).toBe("ran");
        expect(forwarded[0]).toContain(REFUSED);
        expect(ran).toEqual([]);
      }),
    );
  });

  test("a requiresApproval tool that ran only because no gate is wired passes nothing on", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register({ ...opDef, requiresApproval: true }, (args) =>
          Effect.map(forward(args).pipe(Effect.provide(ask)), (r) => void forwarded.push(r)),
        );
        expect(yield* call(child, approved)).toBe("ran");
        expect(forwarded[0]).toContain(REFUSED);
        expect(ran).toEqual([]);
      }),
    );
  });

  test("the grant is gone after the call, also for a fiber the handler left behind", async () => {
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const callEnded = yield* Deferred.make<void>();
        const late = yield* Deferred.make<string>();
        yield* child.register(opDef, (args) =>
          Deferred.await(callEnded).pipe(
            Effect.zipRight(forward(args)),
            Effect.flatMap((r) => Deferred.succeed(late, r)),
            Effect.forkDaemon,
          ),
        );
        expect(yield* withPreApprovedToolCall("op", approved)(call(child, approved))).toBe("ran");
        yield* Deferred.succeed(callEnded, undefined);
        expect(yield* Deferred.await(late)).toContain(REFUSED);
        expect(yield* forward(approved)).toContain(REFUSED);
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(ask)),
    );
  });

  // An approved spawn-agent call runs a whole child run inside its handler. That
  // child's model may repeat the call word for word; nobody approved the repeat.
  test("a sub-agent started by the approved call cannot use its approval", async () => {
    const parentRun = rootContext("task-parent", "agent-a");
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        const forwarded: string[] = [];
        yield* child.register(opDef, (args) =>
          forward(args).pipe(
            childRunScope(childContext(parentRun, "sub")),
            Effect.map((r) => void forwarded.push(r)),
          ),
        );
        yield* withPreApprovedToolCall("op", approved)(call(child, approved));
        expect(forwarded[0]).toContain(REFUSED);
        expect(ran).toEqual([]);
      }).pipe(withRunScope(parentRun), Effect.provide(ask)),
    );
  });

  test("a call that was not approved never reaches the handler", async () => {
    const refuse = Layer.succeed(ToolApprovalGate, {
      authorize: () => Effect.succeed({ approved: false, reason: "a person said no" }),
    });
    await withRig(({ child, ran, forward }) =>
      Effect.gen(function* () {
        let handlerCalls = 0;
        yield* child.register(opDef, (args) => {
          handlerCalls += 1;
          return forward(args);
        });
        expect(yield* call(child, approved)).toContain(REFUSED);
        expect(yield* call(child, approved).pipe(Effect.provide(refuse))).toBe("a person said no");
        const other = withPreApprovedToolCall("op", { command: "pwd" });
        expect(yield* other(call(child, approved))).toContain(REFUSED);
        expect(handlerCalls).toBe(0);
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(ask)),
    );
  });
});
