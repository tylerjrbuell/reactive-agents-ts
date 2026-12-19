import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import {
  ToolPolicyGate,
  ToolService,
  type ToolDefinition,
} from "@reactive-agents/tools";
import {
  DefaultRoles,
  IdentityService,
  IdentityServiceLive,
} from "@reactive-agents/identity";
import {
  createRuntime,
  createLightRuntime,
  ReactiveAgents,
} from "../src/index.js";

function makeEchoDefinition(name: string, requiresApproval = false): ToolDefinition {
  return {
    name,
    description: `Test tool ${name}`,
    parameters: [
      {
        name: "value",
        type: "string",
        description: "Input value",
        required: true,
      },
    ],
    riskLevel: "low",
    timeoutMs: 5_000,
    requiresApproval,
    source: "function",
  };
}

describe("Tool policy runtime wiring (Arc 2 Slice 3)", () => {
  describe("1. Default / opt-in boundary", () => {
    it("unconfigured createRuntime does not provide ToolPolicyGate and executes tools unchanged", async () => {
      const runtime = createRuntime({
        agentId: "agent-unconfigured",
        provider: "test",
        enableTools: true,
      });

      let executions = 0;
      const program = Effect.gen(function* () {
        const gateOpt = yield* Effect.serviceOption(ToolPolicyGate);
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("echo_tool"), (args) => {
          executions += 1;
          return Effect.succeed({ echoed: args.value });
        });
        const out = yield* tools.execute({
          toolName: "echo_tool",
          arguments: { value: "hello" },
          agentId: "agent-unconfigured",
          sessionId: "sess-1",
        });
        return { gatePresent: Option.isSome(gateOpt), out };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.gatePresent).toBe(false);
      expect(res.out.success).toBe(true);
      expect(res.out.result).toEqual({ echoed: "hello" });
      expect(executions).toBe(1);
    });

    it("unconfigured createLightRuntime does not provide ToolPolicyGate", async () => {
      const runtime = createLightRuntime({
        agentId: "light-unconfigured",
        provider: "test",
        enableTools: true,
      });

      const gatePresent = await Effect.runPromise(
        Effect.serviceOption(ToolPolicyGate).pipe(
          Effect.map(Option.isSome),
          Effect.provide(runtime),
        ),
      );
      expect(gatePresent).toBe(false);
    });
  });

  describe("2. Allow rules", () => {
    it("allows explicitly permitted tool through createRuntime({ toolPolicy })", async () => {
      const runtime = createRuntime({
        agentId: "agent-allow",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          defaultAction: "deny",
          rules: {
            echo_tool: { action: "allow" },
          },
        },
      });

      const program = Effect.gen(function* () {
        const gateOpt = yield* Effect.serviceOption(ToolPolicyGate);
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("echo_tool"), (args) =>
          Effect.succeed({ echoed: args.value }),
        );
        const out = yield* tools.execute({
          toolName: "echo_tool",
          arguments: { value: "ok" },
          agentId: "agent-allow",
          sessionId: "sess-allow",
        });
        return { gatePresent: Option.isSome(gateOpt), out };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.gatePresent).toBe(true);
      expect(res.out.success).toBe(true);
      expect(res.out.result).toEqual({ echoed: "ok" });
    });
  });

  describe("3. Deny rules (explicit, wildcard, defaultAction)", () => {
    it("denies explicit tool rule with ToolAuthorizationError (policy-denied)", async () => {
      const runtime = createRuntime({
        agentId: "agent-deny",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: {
            blocked_tool: {
              action: "deny",
              reason: "blocked by security policy",
            },
          },
        },
      });

      let executions = 0;
      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("blocked_tool"), () => {
            executions += 1;
            return Effect.succeed("should not run");
          });
          return yield* tools.execute({
            toolName: "blocked_tool",
            arguments: { value: "x" },
            agentId: "agent-deny",
            sessionId: "sess-deny",
          });
        }).pipe(Effect.flip, Effect.provide(runtime)),
      );

      expect(err._tag).toBe("ToolAuthorizationError");
      if (err._tag === "ToolAuthorizationError") {
        expect(err.reason).toBe("policy-denied");
        expect(err.message).toContain("blocked by security policy");
      }
      expect(executions).toBe(0);
    });

    it("enforces wildcard deny rules and allows exact-match overrides", async () => {
      const runtime = createRuntime({
        agentId: "agent-wild",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: {
            "danger_*": { action: "deny", reason: "wildcard deny" },
            danger_safe: { action: "allow" },
          },
        },
      });

      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("danger_drop"), () =>
          Effect.succeed("dropped"),
        );
        yield* tools.register(makeEchoDefinition("danger_safe"), () =>
          Effect.succeed("safe"),
        );

        const denied = yield* tools
          .execute({
            toolName: "danger_drop",
            arguments: { value: "a" },
            agentId: "agent-wild",
            sessionId: "sess-w",
          })
          .pipe(Effect.flip);

        const allowed = yield* tools.execute({
          toolName: "danger_safe",
          arguments: { value: "b" },
          agentId: "agent-wild",
          sessionId: "sess-w",
        });

        return { denied, allowed };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.denied._tag).toBe("ToolAuthorizationError");
      if (res.denied._tag === "ToolAuthorizationError") {
        expect(res.denied.reason).toBe("policy-denied");
      }
      expect(res.allowed.success).toBe(true);
      expect(res.allowed.result).toBe("safe");
    });

    it("fails closed when defaultAction is deny and no rule matches", async () => {
      const runtime = createRuntime({
        agentId: "agent-default-deny",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          defaultAction: "deny",
          defaultReason: "default deny active",
        },
      });

      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("unlisted_tool"), () =>
            Effect.succeed("ok"),
          );
          return yield* tools.execute({
            toolName: "unlisted_tool",
            arguments: { value: "x" },
            agentId: "agent-default-deny",
            sessionId: "sess-dd",
          });
        }).pipe(Effect.flip, Effect.provide(runtime)),
      );

      expect(err._tag).toBe("ToolAuthorizationError");
      if (err._tag === "ToolAuthorizationError") {
        expect(err.reason).toBe("policy-denied");
        expect(err.message).toContain("default deny active");
      }
    });
  });

  describe("4. Require-approval escalation & budget rollback", () => {
    it("fails closed (approval-denied) when onApprove is absent and rolls back budget", async () => {
      const runtime = createRuntime({
        agentId: "agent-approval-absent",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: {
            sensitive_tool: { action: "require-approval", maxCalls: 1 },
          },
        },
      });

      let executions = 0;
      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("sensitive_tool"), () => {
          executions += 1;
          return Effect.succeed("ran");
        });

        // Two attempts without approval gate should both fail with approval-denied
        // (not budget-exceeded), proving the reserved budget was rolled back.
        const err1 = yield* tools
          .execute({
            toolName: "sensitive_tool",
            arguments: { value: "1" },
            agentId: "agent-approval-absent",
            sessionId: "sess-ap",
          })
          .pipe(Effect.flip);
        const err2 = yield* tools
          .execute({
            toolName: "sensitive_tool",
            arguments: { value: "2" },
            agentId: "agent-approval-absent",
            sessionId: "sess-ap",
          })
          .pipe(Effect.flip);

        return { err1, err2 };
      }).pipe(Effect.provide(runtime));

      const { err1, err2 } = await Effect.runPromise(program);
      expect(err1._tag).toBe("ToolAuthorizationError");
      expect(err2._tag).toBe("ToolAuthorizationError");
      if (err1._tag === "ToolAuthorizationError") {
        expect(err1.reason).toBe("approval-denied");
      }
      if (err2._tag === "ToolAuthorizationError") {
        expect(err2.reason).toBe("approval-denied");
      }
      expect(executions).toBe(0);
    });

    it("denies when onApprove returns { approved: false } and rolls back budget so later approval succeeds", async () => {
      let allowNext = false;
      const runtime = createRuntime({
        agentId: "agent-approval-toggle",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: {
            gated_tool: { action: "require-approval", maxCalls: 1 },
          },
          onApprove: () =>
            allowNext
              ? { approved: true }
              : { approved: false, reason: "human rejected" },
        },
      });

      let executions = 0;
      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("gated_tool"), () => {
          executions += 1;
          return Effect.succeed("approved-result");
        });

        const denied = yield* tools
          .execute({
            toolName: "gated_tool",
            arguments: { value: "1" },
            agentId: "agent-approval-toggle",
            sessionId: "sess-t",
          })
          .pipe(Effect.flip);

        allowNext = true;
        const approved = yield* tools.execute({
          toolName: "gated_tool",
          arguments: { value: "2" },
          agentId: "agent-approval-toggle",
          sessionId: "sess-t",
        });

        return { denied, approved };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.denied._tag).toBe("ToolAuthorizationError");
      if (res.denied._tag === "ToolAuthorizationError") {
        expect(res.denied.reason).toBe("approval-denied");
        expect(res.denied.message).toContain("human rejected");
      }
      expect(res.approved.success).toBe(true);
      expect(res.approved.result).toBe("approved-result");
      expect(executions).toBe(1);
    });

    it("supports async Promise and Effect onApprove callbacks", async () => {
      const runtimePromise = createRuntime({
        agentId: "agent-ap-promise",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: { async_tool: { action: "require-approval" } },
          onApprove: async (req) => ({
            approved: req.arguments.value === "yes",
          }),
        },
      });

      const outPromise = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("async_tool"), () =>
            Effect.succeed("ok-promise"),
          );
          return yield* tools.execute({
            toolName: "async_tool",
            arguments: { value: "yes" },
            agentId: "agent-ap-promise",
            sessionId: "sess-p",
          });
        }).pipe(Effect.provide(runtimePromise)),
      );
      expect(outPromise.result).toBe("ok-promise");

      const runtimeEffect = createRuntime({
        agentId: "agent-ap-effect",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: { effect_tool: { action: "require-approval" } },
          onApprove: () => Effect.succeed({ approved: true }),
        },
      });

      const outEffect = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("effect_tool"), () =>
            Effect.succeed("ok-effect"),
          );
          return yield* tools.execute({
            toolName: "effect_tool",
            arguments: { value: "yes" },
            agentId: "agent-ap-effect",
            sessionId: "sess-e",
          });
        }).pipe(Effect.provide(runtimeEffect)),
      );
      expect(outEffect.result).toBe("ok-effect");
    });

    it("fails closed (approval-denied) when onApprove throws or rejects", async () => {
      const runtimeThrow = createRuntime({
        agentId: "agent-ap-throw",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: { throw_tool: { action: "require-approval" } },
          onApprove: () => {
            throw "boom-sync";
          },
        },
      });

      const errThrow = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("throw_tool"), () =>
            Effect.succeed("nope"),
          );
          return yield* tools.execute({
            toolName: "throw_tool",
            arguments: { value: "x" },
            agentId: "agent-ap-throw",
            sessionId: "sess-th",
          });
        }).pipe(Effect.flip, Effect.provide(runtimeThrow)),
      );
      expect(errThrow._tag).toBe("ToolAuthorizationError");
      if (errThrow._tag === "ToolAuthorizationError") {
        expect(errThrow.reason).toBe("approval-denied");
      }

      const runtimeReject = createRuntime({
        agentId: "agent-ap-reject",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: { reject_tool: { action: "require-approval" } },
          onApprove: () => Promise.reject("boom-async"),
        },
      });

      const errReject = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("reject_tool"), () =>
            Effect.succeed("nope"),
          );
          return yield* tools.execute({
            toolName: "reject_tool",
            arguments: { value: "x" },
            agentId: "agent-ap-reject",
            sessionId: "sess-rj",
          });
        }).pipe(Effect.flip, Effect.provide(runtimeReject)),
      );
      expect(errReject._tag).toBe("ToolAuthorizationError");
      if (errReject._tag === "ToolAuthorizationError") {
        expect(errReject.reason).toBe("approval-denied");
      }
    });
  });

  describe("5. Per-tool call & cost budgets", () => {
    it("enforces maxCalls budget and fails closed with budget-exceeded", async () => {
      const runtime = createRuntime({
        agentId: "agent-calls",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: {
            limited_tool: { maxCalls: 2 },
          },
        },
      });

      let executions = 0;
      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("limited_tool"), () => {
          executions += 1;
          return Effect.succeed(`call-${executions}`);
        });

        const first = yield* tools.execute({
          toolName: "limited_tool",
          arguments: { value: "1" },
          agentId: "agent-calls",
          sessionId: "sess-c",
        });
        const second = yield* tools.execute({
          toolName: "limited_tool",
          arguments: { value: "2" },
          agentId: "agent-calls",
          sessionId: "sess-c",
        });
        const thirdErr = yield* tools
          .execute({
            toolName: "limited_tool",
            arguments: { value: "3" },
            agentId: "agent-calls",
            sessionId: "sess-c",
          })
          .pipe(Effect.flip);

        return { first, second, thirdErr };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.first.result).toBe("call-1");
      expect(res.second.result).toBe("call-2");
      expect(res.thirdErr._tag).toBe("ToolAuthorizationError");
      if (res.thirdErr._tag === "ToolAuthorizationError") {
        expect(res.thirdErr.reason).toBe("budget-exceeded");
      }
      expect(executions).toBe(2);
    });

    it("enforces maxCost + costPerCall budget and fails closed with budget-exceeded", async () => {
      const runtime = createRuntime({
        agentId: "agent-cost",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          rules: {
            paid_tool: { maxCost: 0.05, costPerCall: 0.03 },
          },
        },
      });

      let executions = 0;
      const program = Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("paid_tool"), () => {
          executions += 1;
          return Effect.succeed("paid-ok");
        });

        const first = yield* tools.execute({
          toolName: "paid_tool",
          arguments: { value: "1" },
          agentId: "agent-cost",
          sessionId: "sess-mc",
        });
        const secondErr = yield* tools
          .execute({
            toolName: "paid_tool",
            arguments: { value: "2" },
            agentId: "agent-cost",
            sessionId: "sess-mc",
          })
          .pipe(Effect.flip);

        return { first, secondErr };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.first.result).toBe("paid-ok");
      expect(res.secondErr._tag).toBe("ToolAuthorizationError");
      if (res.secondErr._tag === "ToolAuthorizationError") {
        expect(res.secondErr.reason).toBe("budget-exceeded");
      }
      expect(executions).toBe(1);
    });
  });

  describe("6. CostService.checkBudget integration", () => {
    it("fails closed with budget-exceeded when CostService rejects costPerCall", async () => {
      const runtime = createRuntime({
        agentId: "agent-cost-svc",
        provider: "test",
        enableTools: true,
        enableCostTracking: true,
        costTrackingOptions: {
          perRequest: 0.05,
          perSession: 0.1,
          daily: 1,
          monthly: 10,
        },
        toolPolicy: {
          rules: {
            expensive_tool: { costPerCall: 0.06 },
          },
        },
      });

      let executions = 0;
      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("expensive_tool"), () => {
            executions += 1;
            return Effect.succeed("should-not-run");
          });
          return yield* tools.execute({
            toolName: "expensive_tool",
            arguments: { value: "x" },
            agentId: "agent-cost-svc",
            sessionId: "sess-cs",
          });
        }).pipe(Effect.flip, Effect.provide(runtime)),
      );

      expect(err._tag).toBe("ToolAuthorizationError");
      if (err._tag === "ToolAuthorizationError") {
        expect(err.reason).toBe("budget-exceeded");
      }
      expect(executions).toBe(0);
    });

    it("allows execution when CostService is within budget", async () => {
      const runtime = createRuntime({
        agentId: "agent-cost-ok",
        provider: "test",
        enableTools: true,
        enableCostTracking: true,
        costTrackingOptions: {
          perRequest: 0.05,
          perSession: 0.1,
          daily: 1,
          monthly: 10,
        },
        toolPolicy: {
          rules: {
            cheap_tool: { costPerCall: 0.02 },
          },
        },
      });

      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("cheap_tool"), () =>
            Effect.succeed("within-budget"),
          );
          return yield* tools.execute({
            toolName: "cheap_tool",
            arguments: { value: "x" },
            agentId: "agent-cost-ok",
            sessionId: "sess-cok",
          });
        }).pipe(Effect.provide(runtime)),
      );

      expect(out.success).toBe(true);
      expect(out.result).toBe("within-budget");
    });

    it("fails closed (policy-denied) when cost: true is required but CostService is absent", async () => {
      const runtime = createRuntime({
        agentId: "agent-cost-missing",
        provider: "test",
        enableTools: true,
        enableCostTracking: false,
        toolPolicy: {
          cost: true,
          rules: {
            any_tool: { action: "allow" },
          },
        },
      });

      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("any_tool"), () =>
            Effect.succeed("nope"),
          );
          return yield* tools.execute({
            toolName: "any_tool",
            arguments: { value: "x" },
            agentId: "agent-cost-missing",
            sessionId: "sess-cm",
          });
        }).pipe(Effect.flip, Effect.provide(runtime)),
      );

      expect(err._tag).toBe("ToolAuthorizationError");
      if (err._tag === "ToolAuthorizationError") {
        expect(err.reason).toBe("policy-denied");
        expect(err.message).toContain("CostService is not provided");
      }
    });
  });

  describe("7. IdentityService.authorize integration", () => {
    it("allows execution when agent has DefaultRoles['agent-standard']", async () => {
      const runtime = createRuntime({
        agentId: "agent-id-ok",
        provider: "test",
        enableTools: true,
        extraLayers: IdentityServiceLive,
        toolPolicy: {
          identity: true,
          rules: {
            echo_tool: { action: "allow" },
          },
        },
      });

      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const identity = yield* IdentityService;
          yield* identity.assignRole("agent-id-ok", DefaultRoles["agent-standard"]!);
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("echo_tool"), () =>
            Effect.succeed("authorized"),
          );
          return yield* tools.execute({
            toolName: "echo_tool",
            arguments: { value: "hi" },
            agentId: "agent-id-ok",
            sessionId: "sess-id",
          });
        }).pipe(Effect.provide(runtime)),
      );

      expect(out.success).toBe(true);
      expect(out.result).toBe("authorized");
    });

    it("denies without role/permission and does NOT consume per-tool call budget", async () => {
      const runtime = createRuntime({
        agentId: "agent-id-deny",
        provider: "test",
        enableTools: true,
        extraLayers: IdentityServiceLive,
        toolPolicy: {
          identity: true,
          rules: {
            budgeted_tool: { maxCalls: 1 },
          },
        },
      });

      let executions = 0;
      const program = Effect.gen(function* () {
        const identity = yield* IdentityService;
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("budgeted_tool"), () => {
          executions += 1;
          return Effect.succeed("ran-after-grant");
        });

        // First call without role -> denied by identity, budget must remain 0/1
        const denied = yield* tools
          .execute({
            toolName: "budgeted_tool",
            arguments: { value: "1" },
            agentId: "agent-id-deny",
            sessionId: "sess-idd",
          })
          .pipe(Effect.flip);

        // Now grant role -> call should succeed because budget was not consumed
        yield* identity.assignRole("agent-id-deny", DefaultRoles["agent-standard"]!);
        const allowed = yield* tools.execute({
          toolName: "budgeted_tool",
          arguments: { value: "2" },
          agentId: "agent-id-deny",
          sessionId: "sess-idd",
        });

        return { denied, allowed };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.denied._tag).toBe("ToolAuthorizationError");
      if (res.denied._tag === "ToolAuthorizationError") {
        expect(res.denied.reason).toBe("policy-denied");
      }
      expect(res.allowed.success).toBe(true);
      expect(res.allowed.result).toBe("ran-after-grant");
      expect(executions).toBe(1);
    });

    it("fails closed (policy-denied) when identity: true is required but IdentityService is absent", async () => {
      const runtime = createRuntime({
        agentId: "agent-id-missing",
        provider: "test",
        enableTools: true,
        toolPolicy: {
          identity: true,
          rules: {
            echo_tool: { action: "allow" },
          },
        },
      });

      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeEchoDefinition("echo_tool"), () =>
            Effect.succeed("nope"),
          );
          return yield* tools.execute({
            toolName: "echo_tool",
            arguments: { value: "x" },
            agentId: "agent-id-missing",
            sessionId: "sess-idm",
          });
        }).pipe(Effect.flip, Effect.provide(runtime)),
      );

      expect(err._tag).toBe("ToolAuthorizationError");
      if (err._tag === "ToolAuthorizationError") {
        expect(err.reason).toBe("policy-denied");
        expect(err.message).toContain("IdentityService is not provided");
      }
    });

    it("supports custom resourceForTool and action", async () => {
      const runtime = createRuntime({
        agentId: "agent-id-custom",
        provider: "test",
        enableTools: true,
        extraLayers: IdentityServiceLive,
        toolPolicy: {
          identity: {
            enabled: true,
            action: "write",
            resourceForTool: (toolName) => `custom/${toolName}`,
          },
        },
      });

      const program = Effect.gen(function* () {
        const identity = yield* IdentityService;
        yield* identity.assignRole("agent-id-custom", {
          name: "custom-writer",
          description: "Custom writer role for write_record",
          permissions: [
            {
              resource: "custom/write_record",
              actions: ["write"],
            },
          ],
        });
        const tools = yield* ToolService;
        yield* tools.register(makeEchoDefinition("write_record"), () =>
          Effect.succeed("written"),
        );
        yield* tools.register(makeEchoDefinition("other_record"), () =>
          Effect.succeed("other"),
        );

        const allowed = yield* tools.execute({
          toolName: "write_record",
          arguments: { value: "ok" },
          agentId: "agent-id-custom",
          sessionId: "sess-c",
        });
        const denied = yield* tools
          .execute({
            toolName: "other_record",
            arguments: { value: "no" },
            agentId: "agent-id-custom",
            sessionId: "sess-c",
          })
          .pipe(Effect.flip);

        return { allowed, denied };
      }).pipe(Effect.provide(runtime));

      const res = await Effect.runPromise(program);
      expect(res.allowed.success).toBe(true);
      expect(res.allowed.result).toBe("written");
      expect(res.denied._tag).toBe("ToolAuthorizationError");
      if (res.denied._tag === "ToolAuthorizationError") {
        expect(res.denied.reason).toBe("policy-denied");
      }
    });
  });

  describe("8. End-to-end ReactiveAgent.run() with .withPolicy({ tools })", () => {
    it("allows permitted tool and blocks denied tool through ReactiveAgents.create().withPolicy()", async () => {
      let allowedCalls = 0;
      let deniedCalls = 0;

      const makeToolEntry = (name: string, onRun: () => void) => ({
        definition: makeEchoDefinition(name),
        handler: (args: Record<string, unknown>) => {
          onRun();
          return Effect.succeed({ echoed: args.value });
        },
      });

      const agent = await ReactiveAgents.create()
        .withName("policy-e2e")
        .withProvider("test")
        .withModel("test-model")
        .withTools({
          tools: [
            makeToolEntry("allowed_echo", () => {
              allowedCalls += 1;
            }),
            makeToolEntry("forbidden_echo", () => {
              deniedCalls += 1;
            }),
          ],
        })
        .withPolicy({
          tools: {
            rules: {
              allowed_echo: { action: "allow" },
              forbidden_echo: { action: "deny", reason: "forbidden by e2e policy" },
            },
          },
        })
        .withTestScenario([
          {
            toolCalls: [
              { name: "allowed_echo", args: { value: "ok" } },
              { name: "forbidden_echo", args: { value: "no" } },
            ],
          },
          { text: "FINAL ANSWER: done" },
        ])
        .build();

      try {
        const result = await agent.run("Call both tools and report.");
        expect(result.output).toContain("done");
        expect(allowedCalls).toBe(1);
        expect(deniedCalls).toBe(0);
      } finally {
        await agent.dispose();
      }
    });

    it("enforces maxCalls budget end-to-end in ReactiveAgent.run()", async () => {
      let meteredCalls = 0;

      const agent = await ReactiveAgents.create()
        .withName("policy-budget-e2e")
        .withProvider("test")
        .withModel("test-model")
        .withTools({
          tools: [
            {
              definition: makeEchoDefinition("metered_echo"),
              handler: (args: Record<string, unknown>) => {
                meteredCalls += 1;
                return Effect.succeed({ count: meteredCalls, value: args.value });
              },
            },
          ],
        })
        .withPolicy({
          tools: {
            rules: {
              metered_echo: { maxCalls: 1 },
            },
          },
        })
        .withTestScenario([
          {
            toolCalls: [
              { name: "metered_echo", args: { value: "first" } },
            ],
          },
          {
            toolCalls: [
              { name: "metered_echo", args: { value: "second" } },
            ],
          },
          { text: "FINAL ANSWER: budget-capped" },
        ])
        .build();

      try {
        const result = await agent.run("Call metered_echo twice.");
        expect(result.output).toContain("budget-capped");
        expect(meteredCalls).toBe(1);
      } finally {
        await agent.dispose();
      }
    });
  });
});
