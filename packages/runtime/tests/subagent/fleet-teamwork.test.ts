// Run: bun test packages/runtime/tests/subagent/fleet-teamwork.test.ts --timeout 15000
import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { deriveRunAssessment } from "@reactive-agents/core";
import {
  BotRoleSchema,
  DEFAULT_MAX_PARALLEL_LEGS,
  FleetDelegationError,
  FleetDelegationVerbSchema,
  FleetPeerContractSchema,
  FleetTeamConfigSchema,
  FleetTeamPatternSchema,
  checkPolicyEscalation,
  executeGovernedDelegationPlan,
  type FleetDelegationLegInput,
  type FleetPeerContract,
  type FleetTeamConfig,
} from "../../src/builder/build-effect/fleet-teamwork.js";
import * as RuntimeBarrel from "../../src/index.js";

const makeOkAssessment = (runId: string, tokens: number, costUsd: number) =>
  deriveRunAssessment({
    runId,
    trace: { outcome: "completed", iterations: 1, durationMs: 120 },
    receipt: { verdict: "tool-grounded", confidence: 0.95, toolCallsOk: 1, toolCallsFailed: 0 },
    btps: { totalBilledTokens: tokens, solvedTasks: 1, estimatedCostUsd: costUsd },
  });

const makeReport = (
  delegationId: string,
  childRunId: string,
  summary: string,
  reportedStatus: "completed" | "failed" | "aborted" | "partial" = "completed",
) => ({
  schemaVersion: "c5-delegation-report.v1" as const,
  delegationId,
  childRunId,
  reportedStatus,
  summary,
});

describe("fleet-teamwork schemas", () => {
  it("accepts valid BotRole, FleetTeamPattern, FleetPeerContract, and FleetTeamConfig", () => {
    expect(Schema.decodeUnknownSync(BotRoleSchema)("specialist")).toBe("specialist");
    expect(Schema.decodeUnknownSync(BotRoleSchema)("orchestrator")).toBe("orchestrator");

    expect(Schema.decodeUnknownSync(FleetTeamPatternSchema)("router")).toBe("router");
    expect(Schema.decodeUnknownSync(FleetTeamPatternSchema)("fanout-synthesis")).toBe("fanout-synthesis");
    expect(Schema.decodeUnknownSync(FleetTeamPatternSchema)("maker-checker")).toBe("maker-checker");

    expect(Schema.decodeUnknownSync(FleetDelegationVerbSchema)("ask_bot")).toBe("ask_bot");
    expect(Schema.decodeUnknownSync(FleetDelegationVerbSchema)("delegate_to_bot")).toBe("delegate_to_bot");
    expect(Schema.decodeUnknownSync(FleetDelegationVerbSchema)("run_team_fanout")).toBe("run_team_fanout");

    const peer: FleetPeerContract = Schema.decodeUnknownSync(FleetPeerContractSchema)({
      peerBotId: "researcher-bot",
      allowedVerbs: ["ask_bot", "delegate_to_bot"],
      maxCostUsd: 0.25,
      maxTokens: 4_000,
      maxIterations: 3,
      toolPolicy: { allow: ["file-read"], deny: ["shell-execute"], access: "read-only" },
      egressPolicy: { allowNetwork: false, allowFileWrite: false, allowShell: false },
      requireApproval: false,
    });
    expect(peer.peerBotId).toBe("researcher-bot");

    const config: FleetTeamConfig = Schema.decodeUnknownSync(FleetTeamConfigSchema)({
      pattern: "fanout-synthesis",
      peers: [peer],
    });
    expect(config.pattern).toBe("fanout-synthesis");
    expect(config.maxParallelLegs).toBeUndefined();
    expect(DEFAULT_MAX_PARALLEL_LEGS).toBeGreaterThan(0);
  });

  it("rejects invalid roles, patterns, verbs, empty peerBotId, negative budgets, and non-positive maxParallelLegs", () => {
    expect(() => Schema.decodeUnknownSync(BotRoleSchema)("admin")).toThrow();
    expect(() => Schema.decodeUnknownSync(FleetTeamPatternSchema)("swarm")).toThrow();
    expect(() => Schema.decodeUnknownSync(FleetDelegationVerbSchema)("shell_exec")).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(FleetPeerContractSchema)({
        peerBotId: "",
        allowedVerbs: ["ask_bot"],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(FleetPeerContractSchema)({
        peerBotId: "bot-a",
        allowedVerbs: ["ask_bot"],
        maxCostUsd: -0.01,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(FleetPeerContractSchema)({
        peerBotId: "bot-a",
        allowedVerbs: ["ask_bot"],
        maxTokens: Number.NaN,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(FleetTeamConfigSchema)({
        pattern: "router",
        peers: [],
        maxParallelLegs: 0,
      }),
    ).toThrow();
  });
});

describe("checkPolicyEscalation", () => {
  it("accepts subset policies and rejects tool allow, deny, access, and egress escalation", () => {
    const parent = {
      allow: ["file-read", "grep"],
      deny: ["shell-execute"],
      access: "read-only" as const,
      egress: { allowNetwork: false, allowFileWrite: false, allowShell: false },
    };

    expect(
      checkPolicyEscalation(parent, {
        allow: ["file-read"],
        access: "read-only",
        egress: { allowNetwork: false, allowFileWrite: false, allowShell: false },
      }).ok,
    ).toBe(true);

    const allowEscalation = checkPolicyEscalation(parent, { allow: ["file-read", "web-search"] });
    expect(allowEscalation.ok).toBe(false);

    const denyEscalation = checkPolicyEscalation(parent, { allow: ["shell-execute"] });
    expect(denyEscalation.ok).toBe(false);

    const accessEscalation = checkPolicyEscalation(parent, { access: "inherit" });
    expect(accessEscalation.ok).toBe(false);

    const egressEscalation = checkPolicyEscalation(parent, {
      egress: { allowNetwork: true, allowFileWrite: false, allowShell: false },
    });
    expect(egressEscalation.ok).toBe(false);
  });
});

describe("executeGovernedDelegationPlan", () => {
  const baseParentBudget = { maxTokens: 10_000, maxCostUsd: 1.0, maxIterations: 10 };
  const baseParentPolicy = {
    allow: ["file-read", "grep", "web-search"],
    deny: ["shell-execute"],
    access: "read-only" as const,
    egress: { allowNetwork: true, allowFileWrite: false, allowShell: false },
  };

  const peerA: FleetPeerContract = {
    peerBotId: "peer-a",
    allowedVerbs: ["ask_bot", "delegate_to_bot", "run_team_fanout"],
    maxTokens: 4_000,
    maxCostUsd: 0.4,
    maxIterations: 4,
    toolPolicy: { allow: ["file-read", "grep"], access: "read-only" },
    egressPolicy: { allowNetwork: false, allowFileWrite: false, allowShell: false },
  };

  const peerB: FleetPeerContract = {
    peerBotId: "peer-b",
    allowedVerbs: ["ask_bot", "delegate_to_bot", "run_team_fanout"],
    maxTokens: 4_000,
    maxCostUsd: 0.4,
    maxIterations: 4,
    toolPolicy: { allow: ["web-search"], access: "read-only" },
    egressPolicy: { allowNetwork: true, allowFileWrite: false, allowShell: false },
  };

  const checkerPeer: FleetPeerContract = {
    peerBotId: "checker-bot",
    allowedVerbs: ["ask_bot", "delegate_to_bot"],
    maxTokens: 2_000,
    maxCostUsd: 0.2,
    maxIterations: 2,
    toolPolicy: { allow: ["file-read"], access: "read-only" },
    egressPolicy: { allowNetwork: false, allowFileWrite: false, allowShell: false },
  };

  it("executes a single governed delegation happy path and rolls up parent + child totals", async () => {
    const leg: FleetDelegationLegInput = {
      delegationId: "del-single-1",
      peerBotId: "peer-a",
      verb: "ask_bot",
      objective: "Summarize module boundaries",
      requestedBudget: { maxTokens: 1_500, maxCostUsd: 0.15, maxIterations: 2 },
      requestedPolicy: { allow: ["file-read"] },
    };

    const result = await Effect.runPromise(
      executeGovernedDelegationPlan({
        parentTaskId: "parent-1",
        parentBudget: baseParentBudget,
        parentPolicy: baseParentPolicy,
        teamConfig: { pattern: "router", peers: [peerA] },
        legs: [leg],
        parentTokensUsed: 500,
        parentCostUsd: 0.05,
        executeLeg: (brief) => {
          expect(brief.policy.allow).toEqual(["file-read"]);
          expect(brief.policy.access).toBe("read-only");
          expect(brief.budget).toEqual({ maxTokens: 1_500, maxCostUsd: 0.15, maxIterations: 2 });
          return Effect.succeed({
            report: makeReport(brief.delegationId, "run-child-1", "Boundaries summarized."),
            assessment: makeOkAssessment("run-child-1", 800, 0.08),
          });
        },
      }),
    );

    expect(result.pattern).toBe("router");
    expect(result.status).toBe("completed");
    expect(result.legs).toHaveLength(1);
    expect(result.legs[0]!.verification?.verified).toBe(true);
    expect(result.totals.parentTokensUsed).toBe(500);
    expect(result.totals.childrenTokensUsed).toBe(800);
    expect(result.totals.totalTokensUsed).toBe(1_300);
    expect(result.totals.parentCostUsd).toBe(0.05);
    expect(result.totals.childrenCostUsd).toBe(0.08);
    expect(result.totals.totalCostUsd).toBe(0.13);
    expect(result.remainingParentBudget).toEqual({
      maxTokens: 8_500,
      maxCostUsd: 0.85,
      maxIterations: 8,
    });
  });

  it("executes parallel fanout-synthesis happy path and rolls up all verified legs", async () => {
    const result = await Effect.runPromise(
      executeGovernedDelegationPlan({
        parentTaskId: "parent-fanout",
        parentBudget: baseParentBudget,
        parentPolicy: baseParentPolicy,
        teamConfig: { pattern: "fanout-synthesis", peers: [peerA, peerB], maxParallelLegs: 2 },
        legs: [
          {
            delegationId: "del-a",
            peerBotId: "peer-a",
            verb: "run_team_fanout",
            objective: "Read local docs",
            requestedBudget: { maxTokens: 2_000, maxCostUsd: 0.2, maxIterations: 2 },
          },
          {
            delegationId: "del-b",
            peerBotId: "peer-b",
            verb: "run_team_fanout",
            objective: "Search upstream notes",
            requestedBudget: { maxTokens: 2_000, maxCostUsd: 0.2, maxIterations: 2 },
          },
        ],
        parentTokensUsed: 300,
        parentCostUsd: 0.03,
        synthesize: (verified) => verified.map((l) => `${l.peerBotId}:${l.report?.summary ?? ""}`).join(" | "),
        executeLeg: (brief) =>
          Effect.succeed({
            report: makeReport(brief.delegationId, `run-${brief.delegationId}`, `ok-${brief.childName}`),
            assessment: makeOkAssessment(`run-${brief.delegationId}`, 600, 0.06),
          }),
      }),
    );

    expect(result.status).toBe("completed");
    expect(result.synthesizedSummary).toBe("peer-a:ok-peer-a | peer-b:ok-peer-b");
    expect(result.totals.childrenTokensUsed).toBe(1_200);
    expect(result.totals.totalTokensUsed).toBe(1_500);
    expect(result.totals.childrenCostUsd).toBe(0.12);
    expect(result.totals.totalCostUsd).toBe(0.15);
  });

  it("rolls up partial leg failure in fanout-synthesis while synthesizing verified legs", async () => {
    const result = await Effect.runPromise(
      executeGovernedDelegationPlan({
        parentTaskId: "parent-partial",
        parentBudget: baseParentBudget,
        parentPolicy: baseParentPolicy,
        teamConfig: { pattern: "fanout-synthesis", peers: [peerA, peerB], maxParallelLegs: 2 },
        legs: [
          {
            delegationId: "del-ok",
            peerBotId: "peer-a",
            verb: "run_team_fanout",
            objective: "Local check",
            requestedBudget: { maxTokens: 1_500, maxCostUsd: 0.15, maxIterations: 2 },
          },
          {
            delegationId: "del-fail",
            peerBotId: "peer-b",
            verb: "run_team_fanout",
            objective: "External check",
            requestedBudget: { maxTokens: 1_500, maxCostUsd: 0.15, maxIterations: 2 },
          },
        ],
        parentTokensUsed: 100,
        parentCostUsd: 0.01,
        executeLeg: (brief) =>
          brief.delegationId === "del-fail"
            ? Effect.fail(
                new FleetDelegationError({
                  code: "execution-failed",
                  message: "peer-b timed out",
                  delegationId: brief.delegationId,
                  peerBotId: brief.childName,
                }),
              )
            : Effect.succeed({
                report: makeReport(brief.delegationId, "run-ok", "peer-a succeeded"),
                assessment: makeOkAssessment("run-ok", 400, 0.04),
              }),
      }),
    );

    expect(result.status).toBe("partial");
    expect(result.legs).toHaveLength(2);
    expect(result.legs[0]!.status).toBe("completed");
    expect(result.legs[1]!.status).toBe("failed");
    expect(result.legs[1]!.error).toContain("timed out");
    expect(result.synthesizedSummary).toContain("peer-a succeeded");
    expect(result.totals.totalTokensUsed).toBe(500);
    expect(result.totals.totalCostUsd).toBe(0.05);
  });

  it("executes maker-checker verified pipeline and rejects when checker rejects output", async () => {
    const makerLeg: FleetDelegationLegInput = {
      delegationId: "del-maker",
      peerBotId: "peer-a",
      verb: "delegate_to_bot",
      objective: "Draft release summary",
      requestedBudget: { maxTokens: 2_000, maxCostUsd: 0.2, maxIterations: 2 },
    };
    const checkerLeg: FleetDelegationLegInput = {
      delegationId: "del-checker",
      peerBotId: "checker-bot",
      verb: "ask_bot",
      objective: "Audit release summary against exit gate",
      requestedBudget: { maxTokens: 1_000, maxCostUsd: 0.1, maxIterations: 1 },
    };

    const approved = await Effect.runPromise(
      executeGovernedDelegationPlan({
        parentTaskId: "parent-mc-ok",
        parentBudget: baseParentBudget,
        parentPolicy: baseParentPolicy,
        teamConfig: { pattern: "maker-checker", peers: [peerA, checkerPeer] },
        legs: [makerLeg],
        checkerLeg,
        executeLeg: (brief) =>
          Effect.succeed({
            report: makeReport(brief.delegationId, `run-${brief.delegationId}`, `${brief.childName} ok`),
            assessment: makeOkAssessment(`run-${brief.delegationId}`, 500, 0.05),
          }),
      }),
    );
    expect(approved.status).toBe("completed");
    expect(approved.legs).toHaveLength(2);

    const rejectedErr = await Effect.runPromise(
      Effect.flip(
        executeGovernedDelegationPlan({
          parentTaskId: "parent-mc-reject",
          parentBudget: baseParentBudget,
          parentPolicy: baseParentPolicy,
          teamConfig: { pattern: "maker-checker", peers: [peerA, checkerPeer] },
          legs: [makerLeg],
          checkerLeg,
          executeLeg: (brief) =>
            brief.delegationId === "del-checker"
              ? Effect.succeed({
                  report: makeReport(
                    brief.delegationId,
                    "run-del-checker",
                    "Missing verification evidence.",
                    "failed",
                  ),
                  assessment: deriveRunAssessment({
                    runId: "run-del-checker",
                    trace: { outcome: "failed", iterations: 1 },
                    receipt: { verdict: "failed", toolCallsOk: 1, toolCallsFailed: 0 },
                    btps: { totalBilledTokens: 300, estimatedCostUsd: 0.03 },
                  }),
                })
              : Effect.succeed({
                  report: makeReport(brief.delegationId, "run-del-maker", "Draft ready"),
                  assessment: makeOkAssessment("run-del-maker", 500, 0.05),
                }),
        }),
      ),
    );

    expect(rejectedErr._tag).toBe("FleetDelegationError");
    expect(rejectedErr.code).toBe("checker-rejected");
    expect(rejectedErr.message).toContain("Missing verification evidence.");
  });

  it("fails closed on budget exhaustion during carveChildBudget", async () => {
    const err = await Effect.runPromise(
      Effect.flip(
        executeGovernedDelegationPlan({
          parentTaskId: "parent-budget-deny",
          parentBudget: { maxTokens: 1_000, maxCostUsd: 0.1, maxIterations: 2 },
          parentPolicy: baseParentPolicy,
          teamConfig: { pattern: "fanout-synthesis", peers: [peerA, peerB] },
          legs: [
            {
              delegationId: "del-1",
              peerBotId: "peer-a",
              verb: "run_team_fanout",
              objective: "Leg 1",
              requestedBudget: { maxTokens: 700, maxCostUsd: 0.07, maxIterations: 1 },
            },
            {
              delegationId: "del-2",
              peerBotId: "peer-b",
              verb: "run_team_fanout",
              objective: "Leg 2",
              requestedBudget: { maxTokens: 500, maxCostUsd: 0.05, maxIterations: 1 },
            },
          ],
          executeLeg: (brief) =>
            Effect.succeed({
              report: makeReport(brief.delegationId, `run-${brief.delegationId}`, "should not run"),
              assessment: makeOkAssessment(`run-${brief.delegationId}`, 100, 0.01),
            }),
        }),
      ),
    );

    expect(err._tag).toBe("FleetDelegationError");
    expect(err.code).toBe("budget-denied");
    expect(err.dimension).toBe("tokens");
  });

  it("fails closed on privilege escalation (child not subset of parent)", async () => {
    const err = await Effect.runPromise(
      Effect.flip(
        executeGovernedDelegationPlan({
          parentTaskId: "parent-escalation",
          parentBudget: baseParentBudget,
          parentPolicy: baseParentPolicy,
          teamConfig: { pattern: "router", peers: [peerA] },
          legs: [
            {
              delegationId: "del-esc",
              peerBotId: "peer-a",
              verb: "delegate_to_bot",
              objective: "Try shell escalation",
              requestedBudget: { maxTokens: 500, maxCostUsd: 0.05, maxIterations: 1 },
              requestedPolicy: {
                allow: ["file-read", "shell-execute"],
                egress: { allowNetwork: false, allowFileWrite: true, allowShell: true },
              },
            },
          ],
          executeLeg: (brief) =>
            Effect.succeed({
              report: makeReport(brief.delegationId, "run-esc", "should not run"),
              assessment: makeOkAssessment("run-esc", 100, 0.01),
            }),
        }),
      ),
    );

    expect(err._tag).toBe("FleetDelegationError");
    expect(err.code).toBe("privilege-escalation");
  });

  it("fails closed on child Receipt mismatch", async () => {
    const err = await Effect.runPromise(
      Effect.flip(
        executeGovernedDelegationPlan({
          parentTaskId: "parent-receipt-mismatch",
          parentBudget: baseParentBudget,
          parentPolicy: baseParentPolicy,
          teamConfig: { pattern: "router", peers: [peerA] },
          legs: [
            {
              delegationId: "del-bad-receipt",
              peerBotId: "peer-a",
              verb: "ask_bot",
              objective: "Claim fake completion",
              requestedBudget: { maxTokens: 500, maxCostUsd: 0.05, maxIterations: 1 },
            },
          ],
          executeLeg: (brief) =>
            Effect.succeed({
              report: makeReport(brief.delegationId, "run-forged", "All done!"),
              assessment: deriveRunAssessment({
                runId: "run-forged",
                trace: { outcome: "failed", iterations: 1 },
                receipt: { verdict: "failed", toolCallsOk: 0, toolCallsFailed: 1 },
                btps: { totalBilledTokens: 200, estimatedCostUsd: 0.02 },
              }),
            }),
        }),
      ),
    );

    expect(err._tag).toBe("FleetDelegationError");
    expect(err.code).toBe("receipt-verification-failed");
    expect(err.verification?.verified).toBe(false);
    expect(err.verification?.mismatches.map((m) => m.code)).toContain("status-contradicts-outcome");
  });

  it("re-exports fleet-teamwork schemas and helpers from packages/runtime barrel", () => {
    expect(Schema.isSchema(RuntimeBarrel.BotRoleSchema)).toBe(true);
    expect(Schema.isSchema(RuntimeBarrel.FleetTeamPatternSchema)).toBe(true);
    expect(Schema.isSchema(RuntimeBarrel.FleetDelegationVerbSchema)).toBe(true);
    expect(Schema.isSchema(RuntimeBarrel.FleetPeerContractSchema)).toBe(true);
    expect(Schema.isSchema(RuntimeBarrel.FleetTeamConfigSchema)).toBe(true);
    expect(typeof RuntimeBarrel.executeGovernedDelegationPlan).toBe("function");
    expect(typeof RuntimeBarrel.checkPolicyEscalation).toBe("function");
    expect(typeof RuntimeBarrel.DEFAULT_MAX_PARALLEL_LEGS).toBe("number");
    expect(RuntimeBarrel.FleetDelegationError).toBe(FleetDelegationError);
  });
});
