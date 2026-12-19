import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import { ToolApprovalGate } from "../src/governance/tool-approval-gate.js";
import {
  ToolPolicyGate,
  makeToolPolicyGate,
  makeToolPolicyGateLayer,
  matchToolPolicyPattern,
  type ToolPolicyDecision,
} from "../src/governance/tool-policy-gate.js";
import type { ToolDefinition } from "../src/types.js";
import type { ToolAuthorizationError } from "../src/errors.js";

const makeDef = (
  name: string,
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition => ({
  name,
  description: `test tool ${name}`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function",
  ...overrides,
});

const baseLayer = ToolServiceLive.pipe(Layer.provide(EventBusLive));

const runWith = <A, E>(
  eff: Effect.Effect<A, E, ToolService>,
  ...extraLayers: ReadonlyArray<Layer.Layer<ToolPolicyGate | ToolApprovalGate>>
) => {
  const layer = extraLayers.reduce<Layer.Layer<ToolService | ToolPolicyGate | ToolApprovalGate>>(
    (acc, next) => Layer.provideMerge(acc, next),
    baseLayer,
  );
  return Effect.runPromise(eff.pipe(Effect.provide(layer)) as Effect.Effect<A, E, never>);
};

describe("matchToolPolicyPattern", () => {
  test("matches exact names, wildcard segments, and escapes regex metacharacters", () => {
    expect(matchToolPolicyPattern("web-search", "web-search")).toBe(true);
    expect(matchToolPolicyPattern("web-search", "web-fetch")).toBe(false);
    expect(matchToolPolicyPattern("mcp/*", "mcp/github.create_issue")).toBe(true);
    expect(matchToolPolicyPattern("mcp/github.*", "mcp/github.create_issue")).toBe(true);
    expect(matchToolPolicyPattern("mcp/github.*", "mcp/githubXcreate_issue")).toBe(false);
    expect(matchToolPolicyPattern("*-delete", "db-delete")).toBe(true);
    expect(matchToolPolicyPattern("db+query", "db+query")).toBe(true);
    expect(matchToolPolicyPattern("db+query", "dbbbquery")).toBe(false);
  });
});

describe("ToolPolicyGate enforcement — happy path", () => {
  test("unprovided ToolPolicyGate preserves existing execution behavior", async () => {
    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("safe-tool"), () => Effect.succeed("ok"));
        return yield* svc.execute({
          toolName: "safe-tool",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
    );
    expect(out.success).toBe(true);
    expect(out.result).toBe("ok");
  }, 15_000);

  test("defaultAction allow permits unmatched tools and records usage", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({
          rules: { "other-tool": { action: "deny" } },
        });
        const gateLayer = Layer.succeed(ToolPolicyGate, gate);
        const layer = Layer.provideMerge(baseLayer, gateLayer);
        return yield* Effect.gen(function* () {
          const svc = yield* ToolService;
          yield* svc.register(makeDef("allowed-tool"), () => Effect.succeed("ran"));
          const res = yield* svc.execute({
            toolName: "allowed-tool",
            arguments: {},
            agentId: "a1",
            sessionId: "s1",
          });
          const usage = yield* gate.getUsage({
            toolName: "allowed-tool",
            agentId: "a1",
            sessionId: "s1",
          });
          return { res, usage };
        }).pipe(Effect.provide(layer));
      }),
    );
    expect(out.res.success).toBe(true);
    expect(out.usage).toEqual({ calls: 1, cost: 0 });
  }, 15_000);

  test("rule precedence: exact match beats more-specific wildcard beats broad wildcard", async () => {
    const policyLayer = makeToolPolicyGateLayer({
      rules: {
        "mcp/*": { action: "deny", reason: "broad wildcard deny" },
        "mcp/github.*": { action: "allow" },
        "mcp/github.delete": { action: "deny", reason: "exact delete deny" },
      },
    });

    const allowed = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("mcp/github.list"), () => Effect.succeed("listed"));
        return yield* svc.execute({
          toolName: "mcp/github.list",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      policyLayer,
    );
    expect(allowed.success).toBe(true);

    const deniedExact = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("mcp/github.delete"), () => Effect.succeed("deleted"));
        return yield* svc.execute({
          toolName: "mcp/github.delete",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }).pipe(Effect.flip),
      policyLayer,
    )) as ToolAuthorizationError;
    expect(deniedExact._tag).toBe("ToolAuthorizationError");
    expect(deniedExact.reason).toBe("policy-denied");
    expect(deniedExact.message).toContain("exact delete deny");

    const deniedBroad = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("mcp/slack.post"), () => Effect.succeed("posted"));
        return yield* svc.execute({
          toolName: "mcp/slack.post",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }).pipe(Effect.flip),
      policyLayer,
    )) as ToolAuthorizationError;
    expect(deniedBroad._tag).toBe("ToolAuthorizationError");
    expect(deniedBroad.reason).toBe("policy-denied");
    expect(deniedBroad.message).toContain("broad wildcard deny");
  }, 15_000);
});

describe("ToolPolicyGate enforcement — deny", () => {
  test("explicit deny blocks execution with reason=policy-denied and skips handler & approval gate", async () => {
    let handlerCalls = 0;
    let approvalCalls = 0;
    const policyLayer = makeToolPolicyGateLayer({
      rules: { "danger-op": { action: "deny", reason: "forbidden by policy" } },
    });
    const approvalLayer = Layer.succeed(ToolApprovalGate, {
      authorize: () => {
        approvalCalls += 1;
        return Effect.succeed({ approved: true });
      },
    });

    const err = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(
          makeDef("danger-op", { requiresApproval: true }),
          () => {
            handlerCalls += 1;
            return Effect.succeed("never");
          },
        );
        return yield* svc.execute({
          toolName: "danger-op",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }).pipe(Effect.flip),
      policyLayer,
      approvalLayer,
    )) as ToolAuthorizationError;

    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.reason).toBe("policy-denied");
    expect(err.message).toContain("forbidden by policy");
    expect(handlerCalls).toBe(0);
    expect(approvalCalls).toBe(0);
  }, 15_000);

  test("defaultAction deny blocks unmatched tools while permitting explicitly allowed tools", async () => {
    const policyLayer = makeToolPolicyGateLayer({
      defaultAction: "deny",
      defaultReason: "default deny-all active",
      rules: { "read-only": { action: "allow" } },
    });

    const denied = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("unlisted-op"), () => Effect.succeed("no"));
        return yield* svc.execute({
          toolName: "unlisted-op",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }).pipe(Effect.flip),
      policyLayer,
    )) as ToolAuthorizationError;
    expect(denied._tag).toBe("ToolAuthorizationError");
    expect(denied.reason).toBe("policy-denied");
    expect(denied.message).toContain("default deny-all active");

    const allowed = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("read-only"), () => Effect.succeed("yes"));
        return yield* svc.execute({
          toolName: "read-only",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      policyLayer,
    );
    expect(allowed.success).toBe(true);
  }, 15_000);
});

describe("ToolPolicyGate enforcement — require-approval escalation & rollback", () => {
  test("require-approval escalates to ToolApprovalGate and executes when approved", async () => {
    let approvalCalls = 0;
    const policyLayer = makeToolPolicyGateLayer({
      rules: { "deploy-op": { action: "require-approval", maxCalls: 2 } },
    });
    const approvalLayer = Layer.succeed(ToolApprovalGate, {
      authorize: () => {
        approvalCalls += 1;
        return Effect.succeed({ approved: true });
      },
    });

    const out = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(
          makeDef("deploy-op", { requiresApproval: false }),
          () => Effect.succeed("deployed"),
        );
        return yield* svc.execute({
          toolName: "deploy-op",
          arguments: {},
          agentId: "a1",
          sessionId: "s1",
        });
      }),
      policyLayer,
      approvalLayer,
    );
    expect(out.success).toBe(true);
    expect(out.result).toBe("deployed");
    expect(approvalCalls).toBe(1);
  }, 15_000);

  test("require-approval fails closed when ToolApprovalGate is absent and rolls back budget", async () => {
    let handlerCalls = 0;
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({
          rules: { "deploy-op": { action: "require-approval", maxCalls: 1 } },
        });
        const layer = Layer.provideMerge(baseLayer, Layer.succeed(ToolPolicyGate, gate));
        const err = (yield* Effect.gen(function* () {
          const svc = yield* ToolService;
          yield* svc.register(makeDef("deploy-op"), () => {
            handlerCalls += 1;
            return Effect.succeed("never");
          });
          return yield* svc.execute({
            toolName: "deploy-op",
            arguments: {},
            agentId: "a1",
            sessionId: "s1",
          });
        })
          .pipe(Effect.flip)
          .pipe(Effect.provide(layer))) as ToolAuthorizationError;
        const usage = yield* gate.getUsage({
          toolName: "deploy-op",
          agentId: "a1",
          sessionId: "s1",
        });
        return { err, usage };
      }),
    );

    expect(res.err._tag).toBe("ToolAuthorizationError");
    expect(res.err.reason).toBe("approval-denied");
    expect(res.err.message).toContain("fail-closed");
    expect(handlerCalls).toBe(0);
    expect(res.usage).toEqual({ calls: 0, cost: 0 });
  }, 15_000);

  test("approval denial rolls back policy budget reservation so subsequent approved call succeeds", async () => {
    let shouldApprove = false;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({
          rules: { "deploy-op": { action: "require-approval", maxCalls: 1, maxCost: 5, costPerCall: 5 } },
        });
        const approvalLayer = Layer.succeed(ToolApprovalGate, {
          authorize: () =>
            Effect.succeed(
              shouldApprove
                ? { approved: true }
                : { approved: false, reason: "human rejected" },
            ),
        });
        const layer = Layer.provideMerge(
          Layer.provideMerge(baseLayer, Layer.succeed(ToolPolicyGate, gate)),
          approvalLayer,
        );

        return yield* Effect.gen(function* () {
          const svc = yield* ToolService;
          yield* svc.register(makeDef("deploy-op"), () => Effect.succeed("deployed"));

          const firstErr = (yield* svc
            .execute({
              toolName: "deploy-op",
              arguments: {},
              agentId: "a1",
              sessionId: "s1",
            })
            .pipe(Effect.flip)) as ToolAuthorizationError;

          const usageAfterDeny = yield* gate.getUsage({
            toolName: "deploy-op",
            agentId: "a1",
            sessionId: "s1",
          });

          shouldApprove = true;
          const secondOut = yield* svc.execute({
            toolName: "deploy-op",
            arguments: {},
            agentId: "a1",
            sessionId: "s1",
          });

          const usageAfterApprove = yield* gate.getUsage({
            toolName: "deploy-op",
            agentId: "a1",
            sessionId: "s1",
          });

          return { firstErr, usageAfterDeny, secondOut, usageAfterApprove };
        }).pipe(Effect.provide(layer));
      }),
    );

    expect(result.firstErr._tag).toBe("ToolAuthorizationError");
    expect(result.firstErr.reason).toBe("approval-denied");
    expect(result.usageAfterDeny).toEqual({ calls: 0, cost: 0 });
    expect(result.secondOut.success).toBe(true);
    expect(result.usageAfterApprove).toEqual({ calls: 1, cost: 5 });
  }, 15_000);
});

describe("ToolPolicyGate enforcement — budget-exceed", () => {
  test("maxCalls enforces exact call count limit and returns reason=budget-exceeded", async () => {
    let handlerCalls = 0;
    const policyLayer = makeToolPolicyGateLayer({
      rules: { "search-op": { maxCalls: 2 } },
    });

    const outcome = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("search-op"), () => {
          handlerCalls += 1;
          return Effect.succeed(`call-${handlerCalls}`);
        });
        const r1 = yield* svc.execute({ toolName: "search-op", arguments: {}, agentId: "a1", sessionId: "s1" });
        const r2 = yield* svc.execute({ toolName: "search-op", arguments: {}, agentId: "a1", sessionId: "s1" });
        const e3 = (yield* svc
          .execute({ toolName: "search-op", arguments: {}, agentId: "a1", sessionId: "s1" })
          .pipe(Effect.flip)) as ToolAuthorizationError;
        return { r1, r2, e3 };
      }),
      policyLayer,
    );

    expect(outcome.r1.success).toBe(true);
    expect(outcome.r2.success).toBe(true);
    expect(outcome.e3._tag).toBe("ToolAuthorizationError");
    expect(outcome.e3.reason).toBe("budget-exceeded");
    expect(handlerCalls).toBe(2);
  }, 15_000);

  test("maxCost with fractional costPerCall handles IEEE-754 boundary (0.1 * 3 === 0.3)", async () => {
    const policyLayer = makeToolPolicyGateLayer({
      rules: { "paid-api": { maxCost: 0.3, costPerCall: 0.1 } },
    });

    const outcome = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("paid-api"), () => Effect.succeed("ok"));
        const r1 = yield* svc.execute({ toolName: "paid-api", arguments: {}, agentId: "a1", sessionId: "s1" });
        const r2 = yield* svc.execute({ toolName: "paid-api", arguments: {}, agentId: "a1", sessionId: "s1" });
        const r3 = yield* svc.execute({ toolName: "paid-api", arguments: {}, agentId: "a1", sessionId: "s1" });
        const e4 = (yield* svc
          .execute({ toolName: "paid-api", arguments: {}, agentId: "a1", sessionId: "s1" })
          .pipe(Effect.flip)) as ToolAuthorizationError;
        return { r1, r2, r3, e4 };
      }),
      policyLayer,
    );

    expect(outcome.r1.success).toBe(true);
    expect(outcome.r2.success).toBe(true);
    expect(outcome.r3.success).toBe(true);
    expect(outcome.e4._tag).toBe("ToolAuthorizationError");
    expect(outcome.e4.reason).toBe("budget-exceeded");
  }, 15_000);

  test("maxCost defaults costPerCall to 1 when omitted", async () => {
    const policyLayer = makeToolPolicyGateLayer({
      rules: { "unit-cost": { maxCost: 2 } },
    });

    const outcome = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("unit-cost"), () => Effect.succeed("ok"));
        const r1 = yield* svc.execute({ toolName: "unit-cost", arguments: {}, agentId: "a1", sessionId: "s1" });
        const r2 = yield* svc.execute({ toolName: "unit-cost", arguments: {}, agentId: "a1", sessionId: "s1" });
        const e3 = (yield* svc
          .execute({ toolName: "unit-cost", arguments: {}, agentId: "a1", sessionId: "s1" })
          .pipe(Effect.flip)) as ToolAuthorizationError;
        return { r1, r2, e3 };
      }),
      policyLayer,
    );

    expect(outcome.r1.success).toBe(true);
    expect(outcome.r2.success).toBe(true);
    expect(outcome.e3.reason).toBe("budget-exceeded");
  }, 15_000);
});

describe("ToolPolicyGate enforcement — fail-closed", () => {
  test("synchronous throw inside evaluate yields ToolAuthorizationError and never runs handler", async () => {
    let handlerCalls = 0;
    const throwingGate = Layer.succeed(ToolPolicyGate, {
      evaluate: () => {
        throw new Error("policy engine crashed");
      },
    });

    const err = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("op"), () => {
          handlerCalls += 1;
          return Effect.succeed("never");
        });
        return yield* svc.execute({ toolName: "op", arguments: {}, agentId: "a1", sessionId: "s1" });
      }).pipe(Effect.flip),
      throwingGate,
    )) as ToolAuthorizationError;

    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.reason).toBe("policy-denied");
    expect(err.message).toContain("fail-closed");
    expect(handlerCalls).toBe(0);
  }, 15_000);

  test("Effect.die defect inside evaluate yields ToolAuthorizationError and never runs handler", async () => {
    let handlerCalls = 0;
    const defectGate = Layer.succeed(ToolPolicyGate, {
      evaluate: () => Effect.die(new Error("unhandled policy defect")),
    });

    const err = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("op"), () => {
          handlerCalls += 1;
          return Effect.succeed("never");
        });
        return yield* svc.execute({ toolName: "op", arguments: {}, agentId: "a1", sessionId: "s1" });
      }).pipe(Effect.flip),
      defectGate,
    )) as ToolAuthorizationError;

    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.reason).toBe("policy-denied");
    expect(err.message).toContain("fail-closed");
    expect(handlerCalls).toBe(0);
  }, 15_000);

  test("evaluate exceeding timeoutMs fails closed and never runs handler", async () => {
    let handlerCalls = 0;
    const slowGate = Layer.succeed(ToolPolicyGate, {
      timeoutMs: 30,
      evaluate: () =>
        Effect.sleep("500 millis").pipe(
          Effect.as<ToolPolicyDecision>({ decision: "allow" }),
        ),
    });

    const err = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("op"), () => {
          handlerCalls += 1;
          return Effect.succeed("never");
        });
        return yield* svc.execute({ toolName: "op", arguments: {}, agentId: "a1", sessionId: "s1" });
      }).pipe(Effect.flip),
      slowGate,
    )) as ToolAuthorizationError;

    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.reason).toBe("policy-denied");
    expect(err.message).toContain("timed out");
    expect(handlerCalls).toBe(0);
  }, 15_000);

  test("malformed / nullish decision fails closed and never runs handler", async () => {
    let handlerCalls = 0;
    const malformed: ToolPolicyDecision = JSON.parse('{"decision":"maybe"}');
    const invalidGate = Layer.succeed(ToolPolicyGate, {
      evaluate: () => Effect.succeed(malformed),
    });

    const err = (await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("op"), () => {
          handlerCalls += 1;
          return Effect.succeed("never");
        });
        return yield* svc.execute({ toolName: "op", arguments: {}, agentId: "a1", sessionId: "s1" });
      }).pipe(Effect.flip),
      invalidGate,
    )) as ToolAuthorizationError;

    expect(err._tag).toBe("ToolAuthorizationError");
    expect(err.reason).toBe("policy-denied");
    expect(err.message).toContain("invalid decision");
    expect(handlerCalls).toBe(0);
  }, 15_000);
});

describe("ToolPolicyGate enforcement — boundary, scope, reset, concurrency", () => {
  test("zero, negative, NaN, and Infinity limits behave safely (0=budget-exceeded, invalid=fail-closed)", async () => {
    const policyLayer = makeToolPolicyGateLayer({
      rules: {
        "zero-calls": { maxCalls: 0 },
        "zero-cost-default": { maxCost: 0 },
        "zero-cost-free": { maxCost: 0, costPerCall: 0 },
        "neg-calls": { maxCalls: -1 },
        "nan-calls": { maxCalls: Number.NaN },
        "inf-cost": { maxCost: Number.POSITIVE_INFINITY },
        "neg-cpc": { maxCost: 10, costPerCall: -1 },
      },
    });

    const outcome = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        for (const name of [
          "zero-calls",
          "zero-cost-default",
          "zero-cost-free",
          "neg-calls",
          "nan-calls",
          "inf-cost",
          "neg-cpc",
        ]) {
          yield* svc.register(makeDef(name), () => Effect.succeed("ok"));
        }
        const call = (toolName: string) =>
          svc.execute({ toolName, arguments: {}, agentId: "a1", sessionId: "s1" });

        return {
          zeroCalls: (yield* call("zero-calls").pipe(Effect.flip)) as ToolAuthorizationError,
          zeroCostDefault: (yield* call("zero-cost-default").pipe(Effect.flip)) as ToolAuthorizationError,
          zeroCostFree: yield* call("zero-cost-free"),
          negCalls: (yield* call("neg-calls").pipe(Effect.flip)) as ToolAuthorizationError,
          nanCalls: (yield* call("nan-calls").pipe(Effect.flip)) as ToolAuthorizationError,
          infCost: (yield* call("inf-cost").pipe(Effect.flip)) as ToolAuthorizationError,
          negCpc: (yield* call("neg-cpc").pipe(Effect.flip)) as ToolAuthorizationError,
        };
      }),
      policyLayer,
    );

    expect(outcome.zeroCalls.reason).toBe("budget-exceeded");
    expect(outcome.zeroCostDefault.reason).toBe("budget-exceeded");
    expect(outcome.zeroCostFree.success).toBe(true);
    expect(outcome.negCalls.reason).toBe("policy-denied");
    expect(outcome.nanCalls.reason).toBe("policy-denied");
    expect(outcome.infCost.reason).toBe("policy-denied");
    expect(outcome.negCpc.reason).toBe("policy-denied");
  }, 15_000);

  test("scope isolation: session vs agent vs global", async () => {
    const policyLayer = makeToolPolicyGateLayer({
      rules: {
        "session-op": { maxCalls: 1, scope: "session" },
        "agent-op": { maxCalls: 1, scope: "agent" },
        "global-op": { maxCalls: 1, scope: "global" },
      },
    });

    const outcome = await runWith(
      Effect.gen(function* () {
        const svc = yield* ToolService;
        yield* svc.register(makeDef("session-op"), () => Effect.succeed("ok"));
        yield* svc.register(makeDef("agent-op"), () => Effect.succeed("ok"));
        yield* svc.register(makeDef("global-op"), () => Effect.succeed("ok"));

        // session scope: same agent, different session -> both succeed
        const s1 = yield* svc.execute({ toolName: "session-op", arguments: {}, agentId: "a1", sessionId: "s1" });
        const s2 = yield* svc.execute({ toolName: "session-op", arguments: {}, agentId: "a1", sessionId: "s2" });

        // agent scope: same agent, different session -> second fails; different agent -> succeeds
        const a1s1 = yield* svc.execute({ toolName: "agent-op", arguments: {}, agentId: "a1", sessionId: "s1" });
        const a1s2Err = (yield* svc
          .execute({ toolName: "agent-op", arguments: {}, agentId: "a1", sessionId: "s2" })
          .pipe(Effect.flip)) as ToolAuthorizationError;
        const a2s1 = yield* svc.execute({ toolName: "agent-op", arguments: {}, agentId: "a2", sessionId: "s1" });

        // global scope: different agent & session -> second fails
        const g1 = yield* svc.execute({ toolName: "global-op", arguments: {}, agentId: "a1", sessionId: "s1" });
        const g2Err = (yield* svc
          .execute({ toolName: "global-op", arguments: {}, agentId: "a2", sessionId: "s2" })
          .pipe(Effect.flip)) as ToolAuthorizationError;

        return { s1, s2, a1s1, a1s2Err, a2s1, g1, g2Err };
      }),
      policyLayer,
    );

    expect(outcome.s1.success).toBe(true);
    expect(outcome.s2.success).toBe(true);
    expect(outcome.a1s1.success).toBe(true);
    expect(outcome.a1s2Err.reason).toBe("budget-exceeded");
    expect(outcome.a2s1.success).toBe(true);
    expect(outcome.g1.success).toBe(true);
    expect(outcome.g2Err.reason).toBe("budget-exceeded");
  }, 15_000);

  test("reset supports filtered (sessionId / agentId / toolName) and full reset", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({
          rules: {
            "tool-a": { maxCalls: 1, scope: "session" },
            "tool-b": { maxCalls: 1, scope: "session" },
          },
        });
        const layer = Layer.provideMerge(baseLayer, Layer.succeed(ToolPolicyGate, gate));

        return yield* Effect.gen(function* () {
          const svc = yield* ToolService;
          yield* svc.register(makeDef("tool-a"), () => Effect.succeed("ok"));
          yield* svc.register(makeDef("tool-b"), () => Effect.succeed("ok"));

          yield* svc.execute({ toolName: "tool-a", arguments: {}, agentId: "a1", sessionId: "s1" });
          yield* svc.execute({ toolName: "tool-a", arguments: {}, agentId: "a1", sessionId: "s2" });
          yield* svc.execute({ toolName: "tool-b", arguments: {}, agentId: "a1", sessionId: "s1" });

          // Reset only session s1 for tool-a
          yield* gate.reset({ sessionId: "s1", toolName: "tool-a" });
          const s1aAfterPartial = yield* gate.getUsage({ toolName: "tool-a", agentId: "a1", sessionId: "s1" });
          const s2aAfterPartial = yield* gate.getUsage({ toolName: "tool-a", agentId: "a1", sessionId: "s2" });
          const s1bAfterPartial = yield* gate.getUsage({ toolName: "tool-b", agentId: "a1", sessionId: "s1" });

          // Now s1/tool-a can execute again
          const rerun = yield* svc.execute({ toolName: "tool-a", arguments: {}, agentId: "a1", sessionId: "s1" });

          // Full reset clears everything
          yield* gate.reset();
          const s2aAfterFull = yield* gate.getUsage({ toolName: "tool-a", agentId: "a1", sessionId: "s2" });
          const s1bAfterFull = yield* gate.getUsage({ toolName: "tool-b", agentId: "a1", sessionId: "s1" });

          return {
            s1aAfterPartial,
            s2aAfterPartial,
            s1bAfterPartial,
            rerun,
            s2aAfterFull,
            s1bAfterFull,
          };
        }).pipe(Effect.provide(layer));
      }),
    );

    expect(res.s1aAfterPartial).toEqual({ calls: 0, cost: 0 });
    expect(res.s2aAfterPartial).toEqual({ calls: 1, cost: 0 });
    expect(res.s1bAfterPartial).toEqual({ calls: 1, cost: 0 });
    expect(res.rerun.success).toBe(true);
    expect(res.s2aAfterFull).toEqual({ calls: 0, cost: 0 });
    expect(res.s1bAfterFull).toEqual({ calls: 0, cost: 0 });
  }, 15_000);

  test("concurrent race safety: 20 concurrent executions against maxCalls=5 allow strictly 5", async () => {
    let handlerCalls = 0;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({
          rules: { "racy-op": { maxCalls: 5 } },
        });
        const layer = Layer.provideMerge(baseLayer, Layer.succeed(ToolPolicyGate, gate));

        return yield* Effect.gen(function* () {
          const svc = yield* ToolService;
          yield* svc.register(makeDef("racy-op"), () =>
            Effect.sleep("5 millis").pipe(
              Effect.tap(() => Effect.sync(() => { handlerCalls += 1; })),
              Effect.as("ok"),
            ),
          );

          const calls = Array.from({ length: 20 }, () =>
            svc
              .execute({
                toolName: "racy-op",
                arguments: {},
                agentId: "a1",
                sessionId: "s1",
              })
              .pipe(Effect.either),
          );
          const outcomes = yield* Effect.all(calls, { concurrency: "unbounded" });
          const usage = yield* gate.getUsage({
            toolName: "racy-op",
            agentId: "a1",
            sessionId: "s1",
          });
          return { outcomes, usage };
        }).pipe(Effect.provide(layer));
      }),
    );

    const successes = result.outcomes.filter((o) => o._tag === "Right");
    const failures = result.outcomes.filter((o) => o._tag === "Left");
    expect(successes.length).toBe(5);
    expect(failures.length).toBe(15);
    for (const f of failures) {
      if (f._tag === "Left") {
        expect((f.left as ToolAuthorizationError)._tag).toBe("ToolAuthorizationError");
        expect((f.left as ToolAuthorizationError).reason).toBe("budget-exceeded");
      }
    }
    expect(handlerCalls).toBe(5);
    expect(result.usage).toEqual({ calls: 5, cost: 0 });
  }, 15_000);
});
