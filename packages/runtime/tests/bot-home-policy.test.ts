import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import {
  ToolService,
  type ToolDefinition,
} from "@reactive-agents/tools";
import {
  DefaultRoles,
  IdentityService,
  IdentityServiceLive,
} from "@reactive-agents/identity";
import { DEFAULT_BUDGET_LIMITS } from "@reactive-agents/cost";
import {
  BOT_HOME_SCHEMA_VERSION,
  BotHomePolicyCompileError,
  compileBotHomePolicy,
  createRuntime,
  ReactiveAgents,
} from "../src/index.js";

function makeToolDef(name: string, requiresApproval = false): ToolDefinition {
  return {
    name,
    description: `BotHome test tool ${name}`,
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

describe("BotHome policy compiler (Train 4 Slice 1)", () => {
  describe("1. Happy path compilation & determinism", () => {
    it("compiles a full BotHome manifest deterministically with sorted rules and fail-closed defaultAction", async () => {
      const manifest = {
        schemaVersion: BOT_HOME_SCHEMA_VERSION,
        id: "bot-ops-1",
        name: "Ops Bot",
        description: "Autonomous ops assistant",
        identity: {
          principalId: "principal-ops-1",
          type: "worker" as const,
          role: "agent-standard",
          action: "execute" as const,
          resourcePrefix: "tools/ops/",
        },
        autonomy: {
          defaultReason: "Unlisted tools are blocked by BotHome policy",
          timeoutMs: 2500,
          tools: {
            allow: ["zeta_read", "alpha_read"],
            deny: ["shell_*"],
            requireApproval: ["deploy_prod"],
            rules: {
              beta_write: {
                action: "allow" as const,
                maxCalls: 3,
                maxCost: 0.15,
                costPerCall: 0.05,
                scope: "agent" as const,
              },
            },
          },
          budgets: {
            cost: {
              enabled: true,
              defaultEstimatedCost: 0.01,
              limits: {
                perRequest: 0.25,
                daily: 10,
              },
            },
            toolDefaults: {
              maxCalls: 10,
              scope: "session" as const,
            },
          },
          quietHours: {
            start: "22:00",
            end: "06:30",
            timezone: "America/Chicago",
            policy: "defer" as const,
          },
          wake: {
            mode: "hybrid" as const,
            debounceMs: 500,
            cooldownMs: 30_000,
            maxConsecutiveSkips: 5,
            silenceToken: "NO_OP",
          },
        },
        models: {
          workModel: {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
          },
        },
      };

      const compiled = await Effect.runPromise(compileBotHomePolicy(manifest));

      expect(compiled.manifest.id).toBe("bot-ops-1");
      expect(compiled.policy.tools.defaultAction).toBe("deny");
      expect(compiled.policy.tools.defaultReason).toBe(
        "Unlisted tools are blocked by BotHome policy",
      );
      expect(compiled.policy.tools.defaultScope).toBe("session");
      expect(compiled.policy.tools.timeoutMs).toBe(2500);

      // Deterministic lexicographical rule key ordering
      const ruleKeys = Object.keys(compiled.policy.tools.rules ?? {});
      expect(ruleKeys).toEqual([
        "alpha_read",
        "beta_write",
        "deploy_prod",
        "shell_*",
        "zeta_read",
      ]);

      // Shorthand rules inherit toolDefaults; deny rules do not
      expect(compiled.policy.tools.rules?.alpha_read).toEqual({
        action: "allow",
        maxCalls: 10,
        scope: "session",
      });
      expect(compiled.policy.tools.rules?.beta_write).toEqual({
        action: "allow",
        maxCalls: 3,
        maxCost: 0.15,
        costPerCall: 0.05,
        scope: "agent",
      });
      expect(compiled.policy.tools.rules?.deploy_prod).toEqual({
        action: "require-approval",
        maxCalls: 10,
        scope: "session",
      });
      expect(compiled.policy.tools.rules?.["shell_*"]).toEqual({
        action: "deny",
      });

      // Identity compilation
      expect(compiled.identity).toEqual({
        principalId: "principal-ops-1",
        type: "worker",
        role: "agent-standard",
        action: "execute",
        resourcePrefix: "tools/ops",
        required: true,
      });
      expect(typeof compiled.policy.tools.identity).toBe("object");
      if (
        typeof compiled.policy.tools.identity === "object" &&
        compiled.policy.tools.identity !== null
      ) {
        expect(compiled.policy.tools.identity.enabled).toBe(true);
        expect(compiled.policy.tools.identity.action).toBe("execute");
        expect(compiled.policy.tools.identity.resourceForTool?.("alpha_read")).toBe(
          "tools/ops/alpha_read",
        );
      }

      // Cost compilation with DEFAULT_BUDGET_LIMITS fallback
      expect(compiled.cost).toEqual({
        enabled: true,
        defaultEstimatedCost: 0.01,
        budgetLimits: {
          perRequest: 0.25,
          perSession: DEFAULT_BUDGET_LIMITS.perSession,
          daily: 10,
          monthly: DEFAULT_BUDGET_LIMITS.monthly,
        },
      });
      expect(compiled.policy.tools.cost).toEqual({
        enabled: true,
        defaultEstimatedCost: 0.01,
      });

      // Quiet hours & wake
      expect(compiled.quietHours).toEqual({
        enabled: true,
        start: "22:00",
        end: "06:30",
        timezone: "America/Chicago",
        policy: "defer",
      });
      expect(compiled.wake).toEqual({
        enabled: true,
        mode: "hybrid",
        debounceMs: 500,
        cooldownMs: 30_000,
        maxConsecutiveSkips: 5,
        silenceToken: "NO_OP",
      });

      // Models (default-off triage)
      expect(compiled.models).toEqual({
        triageEnabled: false,
        workModel: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      });
    });

    it("defaults defaultAction to deny even for minimal manifest", async () => {
      const compiled = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "minimal-bot",
          name: "Minimal",
          autonomy: {},
        }),
      );

      expect(compiled.policy.tools.defaultAction).toBe("deny");
      expect(compiled.policy.tools.rules).toEqual({});
      expect(compiled.identity).toBeUndefined();
      expect(compiled.cost).toBeUndefined();
      expect(compiled.quietHours).toBeUndefined();
      expect(compiled.wake).toBeUndefined();
      expect(compiled.models).toEqual({ triageEnabled: false });
    });
  });

  describe("2. Fail-closed invalid manifest, excess properties & conflicting rules", () => {
    it("rejects unknown top-level and nested properties fail-closed", async () => {
      const topErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {},
          unexpectedField: true,
        }).pipe(Effect.flip),
      );
      expect(topErr).toBeInstanceOf(BotHomePolicyCompileError);
      expect(topErr.reason).toBe("invalid-manifest");

      const nestedErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              allow: ["read_file"],
              unknownRuleKey: ["x"],
            },
          },
        }).pipe(Effect.flip),
      );
      expect(nestedErr.reason).toBe("invalid-manifest");
    });

    it("rejects unsupported schemaVersion and invalid rule action", async () => {
      const versionErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 2,
          id: "bot-1",
          name: "Bot",
          autonomy: {},
        }).pipe(Effect.flip),
      );
      expect(versionErr.reason).toBe("invalid-manifest");

      const actionErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              rules: {
                foo: { action: "ask-later" },
              },
            },
          },
        }).pipe(Effect.flip),
      );
      expect(actionErr.reason).toBe("invalid-manifest");
    });

    it("rejects empty or whitespace-padded tool patterns with invalid-rule", async () => {
      const emptyErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              allow: ["   "],
            },
          },
        }).pipe(Effect.flip),
      );
      expect(emptyErr.reason).toBe("invalid-rule");

      const paddedErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              rules: {
                " echo_tool ": { action: "allow" },
              },
            },
          },
        }).pipe(Effect.flip),
      );
      expect(paddedErr.reason).toBe("invalid-rule");
    });

    it("rejects conflicting actions across allow, deny, requireApproval, and rules", async () => {
      const allowDenyErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              allow: ["send_email"],
              deny: ["send_email"],
            },
          },
        }).pipe(Effect.flip),
      );
      expect(allowDenyErr.reason).toBe("conflicting-rules");

      const allowApproveErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              allow: ["send_email"],
              requireApproval: ["send_email"],
            },
          },
        }).pipe(Effect.flip),
      );
      expect(allowApproveErr.reason).toBe("conflicting-rules");

      const shorthandVsRulesErr = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            tools: {
              deny: ["send_email"],
              rules: {
                send_email: { action: "allow" },
              },
            },
          },
        }).pipe(Effect.flip),
      );
      expect(shorthandVsRulesErr.reason).toBe("conflicting-rules");
    });

    it("rejects negative, NaN, Infinity, or fractional maxCalls budgets with invalid-budget", async () => {
      for (const badRule of [
        { action: "allow", maxCalls: -1 },
        { action: "allow", maxCalls: 1.5 },
        { action: "allow", maxCalls: Number.NaN },
        { action: "allow", maxCost: -0.01 },
        { action: "allow", maxCost: Number.POSITIVE_INFINITY },
        { action: "allow", costPerCall: -1 },
      ]) {
        const err = await Effect.runPromise(
          compileBotHomePolicy({
            schemaVersion: 1,
            id: "bot-1",
            name: "Bot",
            autonomy: {
              tools: {
                rules: {
                  metered: badRule,
                },
              },
            },
          }).pipe(Effect.flip),
        );
        expect(err.reason).toBe("invalid-budget");
      }

      const badCostLimit = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            budgets: {
              cost: {
                limits: {
                  daily: -5,
                },
              },
            },
          },
        }).pipe(Effect.flip),
      );
      expect(badCostLimit.reason).toBe("invalid-budget");
    });

    it("rejects invalid HH:MM quietHours and non-positive timeoutMs", async () => {
      const badStart = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            quietHours: {
              start: "24:00",
              end: "06:00",
            },
          },
        }).pipe(Effect.flip),
      );
      expect(badStart.reason).toBe("invalid-manifest");

      const badEnd = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            quietHours: {
              start: "22:00",
              end: "25:00",
            },
          },
        }).pipe(Effect.flip),
      );
      expect(badEnd.reason).toBe("invalid-manifest");

      // 24:00 is valid for end
      const validEnd24 = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            quietHours: {
              start: "22:00",
              end: "24:00",
            },
          },
        }),
      );
      expect(validEnd24.quietHours?.end).toBe("24:00");

      const badTimeout = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-1",
          name: "Bot",
          autonomy: {
            timeoutMs: 0,
          },
        }).pipe(Effect.flip),
      );
      expect(badTimeout.reason).toBe("invalid-manifest");
    });
  });

  describe("3. Require-approval compilation & onApprove wiring", () => {
    it("compiles shorthand and detailed require-approval rules and wires onApprove fail-closed", async () => {
      const seenTools: string[] = [];
      const compiled = await Effect.runPromise(
        compileBotHomePolicy(
          {
            schemaVersion: 1,
            id: "bot-approval",
            name: "Approval Bot",
            autonomy: {
              tools: {
                requireApproval: ["send_slack"],
                rules: {
                  send_email: {
                    action: "require-approval",
                    maxCalls: 2,
                    reason: "Needs human sign-off",
                  },
                },
              },
            },
          },
          {
            onApprove: (req) => {
              seenTools.push(req.toolName);
              return req.arguments.value === "approved"
                ? { approved: true }
                : { approved: false, reason: "operator declined" };
            },
          },
        ),
      );

      expect(compiled.policy.tools.rules?.send_slack).toEqual({
        action: "require-approval",
      });
      expect(compiled.policy.tools.rules?.send_email).toEqual({
        action: "require-approval",
        maxCalls: 2,
        reason: "Needs human sign-off",
      });

      const runtime = createRuntime({
        agentId: "bot-approval",
        provider: "test",
        enableTools: true,
        toolPolicy: compiled.policy.tools,
      });

      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeToolDef("send_slack"), (args) =>
            Effect.succeed({ sent: args.value }),
          );

          const denied = yield* tools
            .execute({
              toolName: "send_slack",
              arguments: { value: "rejected" },
              agentId: "bot-approval",
              sessionId: "sess-ap",
            })
            .pipe(Effect.flip);

          const allowed = yield* tools.execute({
            toolName: "send_slack",
            arguments: { value: "approved" },
            agentId: "bot-approval",
            sessionId: "sess-ap",
          });

          return { denied, allowed };
        }).pipe(Effect.provide(runtime)),
      );

      expect(seenTools).toEqual(["send_slack", "send_slack"]);
      expect(res.denied._tag).toBe("ToolAuthorizationError");
      if (res.denied._tag === "ToolAuthorizationError") {
        expect(res.denied.reason).toBe("approval-denied");
        expect(res.denied.message).toContain("operator declined");
      }
      expect(res.allowed.success).toBe(true);
      expect(res.allowed.result).toEqual({ sent: "approved" });
    });

    it("fails closed when require-approval has no onApprove callback", async () => {
      const compiled = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-no-approver",
          name: "No Approver Bot",
          autonomy: {
            tools: {
              requireApproval: ["delete_record"],
            },
          },
        }),
      );

      const runtime = createRuntime({
        agentId: "bot-no-approver",
        provider: "test",
        enableTools: true,
        toolPolicy: compiled.policy.tools,
      });

      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* ToolService;
          yield* tools.register(makeToolDef("delete_record"), () =>
            Effect.succeed("should-not-run"),
          );
          return yield* tools.execute({
            toolName: "delete_record",
            arguments: { value: "1" },
            agentId: "bot-no-approver",
            sessionId: "sess-na",
          });
        }).pipe(Effect.flip, Effect.provide(runtime)),
      );

      expect(err._tag).toBe("ToolAuthorizationError");
      if (err._tag === "ToolAuthorizationError") {
        expect(err.reason).toBe("approval-denied");
      }
    });
  });

  describe("4. Budget & Identity compilation into runtime services", () => {
    it("enforces compiled CostService budget limits and IdentityService authorization", async () => {
      const compiled = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-budget-id",
          name: "Budgeted Identity Bot",
          identity: {
            principalId: "bot-budget-id",
            role: "agent-standard",
            action: "execute",
            resourcePrefix: "tools",
          },
          autonomy: {
            tools: {
              rules: {
                cheap_op: { action: "allow", costPerCall: 0.02 },
                pricey_op: { action: "allow", costPerCall: 0.1 },
              },
            },
            budgets: {
              cost: {
                enabled: true,
                limits: {
                  perRequest: 0.05,
                  perSession: 0.2,
                  daily: 1,
                  monthly: 10,
                },
              },
            },
          },
        }),
      );

      const runtime = createRuntime({
        agentId: "bot-budget-id",
        provider: "test",
        enableTools: true,
        enableCostTracking: true,
        costTrackingOptions: compiled.cost?.budgetLimits,
        extraLayers: IdentityServiceLive,
        toolPolicy: compiled.policy.tools,
      });

      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const identity = yield* IdentityService;
          const tools = yield* ToolService;
          yield* tools.register(makeToolDef("cheap_op"), () => Effect.succeed("ok-cheap"));
          yield* tools.register(makeToolDef("pricey_op"), () => Effect.succeed("ok-pricey"));

          // Without role -> denied by IdentityService
          const unauthErr = yield* tools
            .execute({
              toolName: "cheap_op",
              arguments: { value: "1" },
              agentId: "bot-budget-id",
              sessionId: "sess-bi",
            })
            .pipe(Effect.flip);

          // Grant role -> cheap_op succeeds, pricey_op blocked by CostService
          yield* identity.assignRole("bot-budget-id", DefaultRoles["agent-standard"]!);

          const cheapOut = yield* tools.execute({
            toolName: "cheap_op",
            arguments: { value: "2" },
            agentId: "bot-budget-id",
            sessionId: "sess-bi",
          });

          const priceyErr = yield* tools
            .execute({
              toolName: "pricey_op",
              arguments: { value: "3" },
              agentId: "bot-budget-id",
              sessionId: "sess-bi",
            })
            .pipe(Effect.flip);

          return { unauthErr, cheapOut, priceyErr };
        }).pipe(Effect.provide(runtime)),
      );

      expect(res.unauthErr._tag).toBe("ToolAuthorizationError");
      if (res.unauthErr._tag === "ToolAuthorizationError") {
        expect(res.unauthErr.reason).toBe("policy-denied");
      }
      expect(res.cheapOut.success).toBe(true);
      expect(res.cheapOut.result).toBe("ok-cheap");
      expect(res.priceyErr._tag).toBe("ToolAuthorizationError");
      if (res.priceyErr._tag === "ToolAuthorizationError") {
        expect(res.priceyErr.reason).toBe("budget-exceeded");
      }
    });
  });

  describe("5. Opt-in default-off triageModel seam", () => {
    it("keeps triageEnabled false and omits triageModel unless enableTriage is true", async () => {
      const compiled = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-triage-off",
          name: "Triage Off Bot",
          autonomy: {},
          models: {
            workModel: { provider: "openai", model: "gpt-4o" },
            triageModel: { provider: "openai", model: "gpt-4o-mini" },
          },
        }),
      );

      expect(compiled.models.triageEnabled).toBe(false);
      expect(compiled.models.triageModel).toBeUndefined();
      expect(compiled.models.workModel).toEqual({
        provider: "openai",
        model: "gpt-4o",
      });
    });

    it("fails closed with invalid-triage-config when enableTriage is true without triageModel", async () => {
      const err = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-triage-bad",
          name: "Triage Bad Bot",
          autonomy: {},
          models: {
            enableTriage: true,
          },
        }).pipe(Effect.flip),
      );

      expect(err).toBeInstanceOf(BotHomePolicyCompileError);
      expect(err.reason).toBe("invalid-triage-config");
    });

    it("activates triageModel only when both enableTriage: true and triageModel are provided", async () => {
      const compiled = await Effect.runPromise(
        compileBotHomePolicy({
          schemaVersion: 1,
          id: "bot-triage-on",
          name: "Triage On Bot",
          autonomy: {},
          models: {
            enableTriage: true,
            workModel: { provider: "anthropic", model: "claude-sonnet-4-6" },
            triageModel: { provider: "anthropic", model: "claude-haiku-4-5" },
          },
        }),
      );

      expect(compiled.models).toEqual({
        triageEnabled: true,
        workModel: { provider: "anthropic", model: "claude-sonnet-4-6" },
        triageModel: { provider: "anthropic", model: "claude-haiku-4-5" },
      });
    });
  });

  describe("6. End-to-end round-trip into ReactiveAgents.create().withPolicy(compiled.policy)", () => {
    it("enforces allow, deny, require-approval, and maxCalls end-to-end in ReactiveAgent.run()", async () => {
      let allowedCalls = 0;
      let deniedCalls = 0;
      let approvedCalls = 0;
      const approvalRequests: string[] = [];

      const compiled = await Effect.runPromise(
        compileBotHomePolicy(
          {
            schemaVersion: 1,
            id: "bot-e2e",
            name: "BotHome E2E",
            autonomy: {
              tools: {
                rules: {
                  allowed_tool: { action: "allow", maxCalls: 1 },
                  approval_tool: { action: "require-approval", maxCalls: 1 },
                },
                deny: ["blocked_tool"],
              },
            },
          },
          {
            onApprove: (req) => {
              approvalRequests.push(req.toolName);
              return { approved: true };
            },
          },
        ),
      );

      const agent = await ReactiveAgents.create()
        .withName("bot-home-e2e")
        .withProvider("test")
        .withModel("test-model")
        .withTools({
          tools: [
            {
              definition: makeToolDef("allowed_tool"),
              handler: (args) => {
                allowedCalls += 1;
                return Effect.succeed({ ok: args.value, count: allowedCalls });
              },
            },
            {
              definition: makeToolDef("blocked_tool"),
              handler: () => {
                deniedCalls += 1;
                return Effect.succeed({ blocked: true });
              },
            },
            {
              definition: makeToolDef("approval_tool"),
              handler: (args) => {
                approvedCalls += 1;
                return Effect.succeed({ approved: args.value });
              },
            },
          ],
        })
        .withPolicy(compiled.policy)
        .withTestScenario([
          {
            toolCalls: [
              { name: "allowed_tool", args: { value: "first" } },
              { name: "blocked_tool", args: { value: "nope" } },
              { name: "approval_tool", args: { value: "yes" } },
            ],
          },
          {
            toolCalls: [
              { name: "allowed_tool", args: { value: "second-over-budget" } },
            ],
          },
          { text: "FINAL ANSWER: bothome-policy-enforced" },
        ])
        .build();

      try {
        const result = await agent.run("Exercise BotHome compiled policy.");
        expect(result.output).toContain("bothome-policy-enforced");
        expect(allowedCalls).toBe(1);
        expect(deniedCalls).toBe(0);
        expect(approvedCalls).toBe(1);
        expect(approvalRequests).toEqual(["approval_tool"]);
      } finally {
        await agent.dispose();
      }
    });
  });
});
