// Run: bun run repo test packages/reasoning/tests/kernel/act/trust-grant-batch-coalesce.test.ts
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option } from "effect";
import {
  EventBusLive,
  TrustGrantStore,
  makeTrustGrantStoreLayer,
  rootContext,
  type RunControllerLike,
  type TrustGrant,
} from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import {
  SPAWN_AGENTS_TOOL_NAME,
  SPAWN_AGENT_TOOL_NAME,
  ToolService,
  ToolServiceLive,
  makeToolPolicyGateLayer,
  type ToolDefinition,
} from "@reactive-agents/tools";
import {
  decideCallApproval,
  resolveBlockApproval,
  type ResolvedApprovalPolicy,
} from "../../../src/kernel/capabilities/act/approval-gate.js";
import { gateDetachRound } from "../../../src/kernel/capabilities/act/detach-gate.js";
import { recordGrantRevoked } from "../../../src/kernel/ledger/emit.js";
import { entriesOfKind } from "../../../src/kernel/ledger/run-ledger.js";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { deserializeKernelState } from "../../../src/kernel/state/kernel-codec.js";
import type { KernelInput, KernelState, ToolServiceInstance } from "../../../src/kernel/state/kernel-state.js";
import { makeKernelInput, makeKernelRunOptions } from "../../../src/testing/kernel-fixtures.js";

const TASK_ID = "trust-grant-batch-coalesce";
const SESSION_ID = "s1";
const AGENT_ID = "agent-1";

const toKernelToolService = (
  ts: Effect.Effect.Success<typeof ToolService>,
): ToolServiceInstance => ({
  execute: (req) => ts.execute(req),
  getTool: (name) => ts.getTool(name),
  listTools: (filter) => ts.listTools(filter),
});

const mcpToolDef = (
  name: string,
  extra: Partial<ToolDefinition> = {},
): ToolDefinition => ({
  name,
  description: `MCP tool ${name}`,
  parameters: [{ name: "q", type: "string", description: "query", required: false }],
  riskLevel: "medium",
  timeoutMs: 5000,
  requiresApproval: false,
  source: "mcp",
  mcpServer: name.includes("/") ? name.slice(0, name.indexOf("/")) : "docs",
  ...extra,
});

interface HarnessOpts {
  readonly tools: readonly ToolDefinition[];
  readonly posture?: "auto" | "require-approval" | "read-only";
  readonly rules?: Readonly<Record<string, { readonly action: "allow" | "deny" | "require-approval"; readonly reason?: string }>>;
  readonly initialGrants?: readonly TrustGrant[];
  readonly approvalPolicy?: ResolvedApprovalPolicy;
}

function makeDurableGrantHarness(opts: HarnessOpts) {
  const executed: string[] = [];
  const rows = new Map<number, string>();
  const controller: RunControllerLike = {
    checkpoint: () => Promise.resolve(undefined),
    onCheckpoint: (serialized: string, iteration: number) => {
      rows.set(iteration, serialized);
    },
  };

  const storeLayer = makeTrustGrantStoreLayer(opts.initialGrants);
  const policyLayer = makeToolPolicyGateLayer({
    posture: opts.posture ?? "auto",
    ...(opts.rules !== undefined ? { rules: opts.rules } : {}),
  }).pipe(Layer.provide(storeLayer));

  const baseLayer = Layer.mergeAll(
    EventBusLive,
    storeLayer,
    policyLayer,
    ToolServiceLive.pipe(Layer.provide(EventBusLive), Layer.provide(policyLayer)),
  );

  const schemas = opts.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));

  const policy: ResolvedApprovalPolicy = opts.approvalPolicy ?? {
    mode: "detach",
    tools: new Set<string>(),
  };

  let sharedRuntime: {
    readonly store: Effect.Effect.Success<typeof TrustGrantStore>;
    readonly toolSvc: Effect.Effect.Success<typeof ToolService>;
    readonly layer: Layer.Layer<ToolService | TrustGrantStore | typeof EventBusLive extends Layer.Layer<infer A> ? A : never>;
  } | undefined;

  const init = Effect.gen(function* () {
    const ts = yield* ToolService;
    for (const def of opts.tools) {
      yield* ts.register(def, (args) =>
        Effect.sync(() => {
          executed.push(def.name);
          return { tool: def.name, args };
        }),
      );
    }
    const store = yield* TrustGrantStore;
    return { ts, store };
  });

  const runLegs = <A>(
    body: (env: {
      readonly ts: Effect.Effect.Success<typeof ToolService>;
      readonly store: Effect.Effect.Success<typeof TrustGrantStore>;
      readonly leg: (turns: TestTurn[], overrides?: Partial<KernelInput>) => Effect.Effect<KernelState, never>;
      readonly latest: () => KernelState;
    }) => Effect.Effect<A, never>,
  ): Promise<A> => {
    void sharedRuntime;
    return Effect.runPromise(
      Effect.gen(function* () {
        const { ts, store } = yield* init;
        const latest = (): KernelState => {
          const maxIter = Math.max(...rows.keys());
          return deserializeKernelState(rows.get(maxIter)!);
        };
        const leg = (
          turns: TestTurn[],
          overrides: Partial<KernelInput> = {},
        ): Effect.Effect<KernelState, never> =>
          runKernel(
            reactKernel,
            makeKernelInput({
              task: "Run the MCP tools and report results.",
              agentId: AGENT_ID,
              sessionId: SESSION_ID,
              availableToolSchemas: schemas,
              allToolSchemas: schemas,
              approvalPolicy: policy,
              ...overrides,
            }),
            makeKernelRunOptions({ maxIterations: 8, taskId: TASK_ID }),
          ).pipe(
            withRunScope(rootContext(TASK_ID, AGENT_ID), bindRun(runControllerSlot, controller)),
            Effect.provide(
              Layer.mergeAll(
                TestLLMServiceLayer(turns),
                Layer.succeed(ToolService, ts),
                Layer.succeed(TrustGrantStore, store),
                policyLayer,
                EventBusLive,
              ),
            ),
          );
        return yield* body({ ts, store, leg, latest });
      }).pipe(Effect.provide(baseLayer)),
    );
  };

  return { executed, runLegs, policyLayer, storeLayer, baseLayer };
}

describe("Wave A — TrustGrant batch coalescing, ledger provenance & atomic resume", () => {
  it("coalesces 5 parallel unannotated MCP calls into 1 PendingApprovalBatch pause with pauseReasonKind", async () => {
    const toolNames = [
      "docs/search",
      "docs/get",
      "docs/list",
      "docs/read",
      "docs/index",
    ];
    const harness = makeDurableGrantHarness({
      tools: toolNames.map((n) => mcpToolDef(n)),
      posture: "auto",
    });

    const paused = await harness.runLegs(({ leg }) =>
      leg([
        {
          toolCalls: toolNames.map((name, i) => ({
            id: `call-${i + 1}`,
            name,
            args: { q: `item-${i + 1}` },
          })),
        },
      ]),
    );

    expect(harness.executed).toEqual([]);
    expect(paused.meta.terminatedBy).toBe("awaiting-approval");
    const gate = paused.meta.awaitingApprovalFor;
    expect(gate).toBeDefined();
    expect(gate?.pauseReasonKind).toBe("mcp-unannotated");
    expect(gate?.batch).toBeDefined();
    expect(gate?.batch?.items).toHaveLength(5);
    expect(gate?.batch?.items[0]?.gateId).toBe(gate?.gateId);
    expect(gate?.batch?.items.map((item) => item.toolName)).toEqual(toolNames);
    for (const item of gate?.batch?.items ?? []) {
      expect(item.pauseReasonKind).toBe("mcp-unannotated");
    }
  }, 15000);

  it("resuming a 5-call batch with a session grant persists 1 grant, executes all 5 calls in 1 resume, and records grant-created + grant-matched on RunLedger", async () => {
    const toolNames = [
      "docs/search",
      "docs/get",
      "docs/list",
      "docs/read",
      "docs/index",
    ];
    const harness = makeDurableGrantHarness({
      tools: toolNames.map((n) => mcpToolDef(n)),
      posture: "auto",
    });

    const outcome = await harness.runLegs(({ leg, latest, store }) =>
      Effect.gen(function* () {
        const paused = yield* leg([
          {
            toolCalls: toolNames.map((name, i) => ({
              id: `call-${i + 1}`,
              name,
              args: { q: `item-${i + 1}` },
            })),
          },
        ]);
        expect(paused.meta.terminatedBy).toBe("awaiting-approval");
        expect(paused.meta.awaitingApprovalFor?.batch?.items).toHaveLength(5);

        const checkpoint = latest();
        const done = yield* leg(
          [{ text: "FINAL ANSWER: All 5 docs calls succeeded." }],
          {
            resumeState: checkpoint,
            approvalDecision: {
              gateId: checkpoint.meta.awaitingApprovalFor!.gateId,
              status: "approved",
              grant: {
                scope: "session",
                scopeOwnerId: SESSION_ID,
                target: "mcp:docs:*",
              },
            },
          },
        );
        const grants = yield* store.list();
        return { done, grants };
      }),
    );

    expect(outcome.grants).toHaveLength(1);
    expect(outcome.grants[0]?.target).toBe("mcp:docs:*");
    expect(outcome.done.status).toBe("done");
    expect(outcome.done.meta.terminatedBy).not.toBe("awaiting-approval");
    expect(harness.executed).toEqual(toolNames);

    const created = entriesOfKind(outcome.done.ledger, "grant-created");
    const matched = entriesOfKind(outcome.done.ledger, "grant-matched");
    expect(created).toHaveLength(1);
    expect(created[0]?.grantId).toBe(outcome.grants[0]?.id);
    expect(created[0]?.scope).toBe("session");
    expect(created[0]?.target).toBe("mcp:docs:*");
    expect(matched.length).toBeGreaterThanOrEqual(4);
    for (const m of matched) {
      expect(m.grantId).toBe(outcome.grants[0]?.id);
      expect(m.scope).toBe("session");
      expect(m.target).toBe("mcp:docs:*");
    }
  }, 15000);

  it("mixed 3-call batch (2 safe MCP + 1 destructive): approving mcp:docs:* runs the 2 safe calls and STILL pauses on the destructive Safe Floor call", async () => {
    const tools: ToolDefinition[] = [
      mcpToolDef("docs/search"),
      mcpToolDef("docs/get"),
      mcpToolDef("docs/drop", {
        destructive: true,
        annotations: { destructiveHint: true },
      }),
    ];
    const harness = makeDurableGrantHarness({ tools, posture: "auto" });

    const outcome = await harness.runLegs(({ leg, latest }) =>
      Effect.gen(function* () {
        const paused1 = yield* leg([
          {
            toolCalls: [
              { id: "c1", name: "docs/search", args: { q: "a" } },
              { id: "c2", name: "docs/get", args: { q: "b" } },
              { id: "c3", name: "docs/drop", args: { q: "all" } },
            ],
          },
        ]);
        expect(paused1.meta.terminatedBy).toBe("awaiting-approval");
        expect(paused1.meta.awaitingApprovalFor?.batch?.items).toHaveLength(3);

        const cp1 = latest();
        const paused2 = yield* leg(
          [{ text: "FINAL ANSWER: Done." }],
          {
            resumeState: cp1,
            approvalDecision: {
              gateId: cp1.meta.awaitingApprovalFor!.gateId,
              status: "approved",
              grant: {
                scope: "session",
                scopeOwnerId: SESSION_ID,
                target: "mcp:docs:*",
              },
            },
          },
        );
        return { paused1, paused2 };
      }),
    );

    expect(harness.executed).toEqual(["docs/search", "docs/get"]);
    expect(outcome.paused2.meta.terminatedBy).toBe("awaiting-approval");
    expect(outcome.paused2.meta.awaitingApprovalFor?.toolName).toBe("docs/drop");
    expect(outcome.paused2.meta.awaitingApprovalFor?.pauseReasonKind).toBe("destructive");
  }, 15000);

  it("exhausted grant (maxCalls: 1) records grant-expired on RunLedger and sets pauseReasonKind: grant-expired", async () => {
    const harness = makeDurableGrantHarness({
      tools: [mcpToolDef("docs/search")],
      posture: "auto",
    });

    const outcome = await harness.runLegs(({ leg, store }) =>
      Effect.gen(function* () {
        const created = yield* store.upsert({
          scope: "session",
          scopeOwnerId: SESSION_ID,
          target: "mcp:docs:*",
          maxCalls: 1,
        });
        yield* store.recordUsage(created.id);

        const paused = yield* leg([
          {
            toolCalls: [{ id: "c-exp", name: "docs/search", args: { q: "after-limit" } }],
          },
        ]);
        return { created, paused };
      }),
    );

    expect(harness.executed).toEqual([]);
    expect(outcome.paused.meta.terminatedBy).toBe("awaiting-approval");
    expect(outcome.paused.meta.awaitingApprovalFor?.pauseReasonKind).toBe("grant-expired");
    expect(outcome.paused.meta.awaitingApprovalFor?.expiredGrant?.id).toBe(outcome.created.id);

    const expiredEntries = entriesOfKind(outcome.paused.ledger, "grant-expired");
    expect(expiredEntries).toHaveLength(1);
    expect(expiredEntries[0]?.grantId).toBe(outcome.created.id);
    expect(expiredEntries[0]?.expiredReason).toBe("max-calls");
    expect(expiredEntries[0]?.callsUsed).toBe(1);
    expect(expiredEntries[0]?.maxCalls).toBe(1);
  }, 15000);

  it("spawn-agent (incl. background: true) and spawn-agents do NOT pause under posture: auto, pause under Explicit Ask, and deny under read-only", async () => {
    const spawnDefs: ToolDefinition[] = [
      {
        name: SPAWN_AGENT_TOOL_NAME,
        description: "Spawn sub-agent",
        parameters: [{ name: "task", type: "string", description: "task", required: true }],
        riskLevel: "medium",
        timeoutMs: 5000,
        requiresApproval: false,
        source: "builtin",
      },
      {
        name: SPAWN_AGENTS_TOOL_NAME,
        description: "Spawn multiple sub-agents",
        parameters: [{ name: "tasks", type: "array", description: "tasks", required: true }],
        riskLevel: "medium",
        timeoutMs: 5000,
        requiresApproval: false,
        source: "builtin",
      },
    ];
    const calls = [
      { id: "s1", name: SPAWN_AGENT_TOOL_NAME, arguments: { task: "research", background: true } },
      { id: "s2", name: SPAWN_AGENTS_TOOL_NAME, arguments: { tasks: ["a", "b"] } },
    ];
    const detachPolicy: ResolvedApprovalPolicy = { mode: "detach", tools: new Set<string>() };

    const evalWithPosture = (
      posture: "auto" | "read-only",
      rules?: Readonly<Record<string, { readonly action: "allow" | "deny" | "require-approval" }>>,
    ) => {
      const policyLayer = makeToolPolicyGateLayer({
        posture,
        ...(rules !== undefined ? { rules } : {}),
      });
      const layer = Layer.mergeAll(
        EventBusLive,
        policyLayer,
        ToolServiceLive.pipe(Layer.provide(EventBusLive), Layer.provide(policyLayer)),
      );
      return Effect.runPromise(
        Effect.gen(function* () {
          const ts = yield* ToolService;
          for (const def of spawnDefs) {
            yield* ts.register(def, () => Effect.succeed({ ok: true }));
          }
          const kts = Option.some(toKernelToolService(ts));
          const round = yield* gateDetachRound(calls, detachPolicy, 0, kts, {
            agentId: AGENT_ID,
            sessionId: SESSION_ID,
          });
          const v0 = yield* decideCallApproval(calls[0]!.name, calls[0]!.arguments, detachPolicy, {
            iteration: 0,
            toolService: kts,
            agentId: AGENT_ID,
            sessionId: SESSION_ID,
          });
          const v1 = yield* decideCallApproval(calls[1]!.name, calls[1]!.arguments, detachPolicy, {
            iteration: 0,
            toolService: kts,
            agentId: AGENT_ID,
            sessionId: SESSION_ID,
          });
          return { round, v0, v1 };
        }).pipe(Effect.provide(layer)),
      );
    };

    const autoRes = await evalWithPosture("auto");
    expect(autoRes.round.pause).toBeUndefined();
    expect(autoRes.round.runnable).toHaveLength(2);
    expect(autoRes.v0.action).toBe("allow");
    expect(autoRes.v1.action).toBe("allow");

    const askRes = await evalWithPosture("auto", {
      [SPAWN_AGENT_TOOL_NAME]: { action: "require-approval" },
    });
    expect(askRes.round.pause?.name).toBe(SPAWN_AGENT_TOOL_NAME);
    expect(askRes.v0.action).toBe("require-approval");

    const roRes = await evalWithPosture("read-only");
    expect(roRes.round.pause).toBeUndefined();
    expect(roRes.v0.action).toBe("deny");
    expect(roRes.v1.action).toBe("deny");
  }, 15000);

  it("MCP tool with untrusted readOnlyHint pauses with pauseReasonKind: mcp-untrusted-readonly-hint", async () => {
    const harness = makeDurableGrantHarness({
      tools: [
        mcpToolDef("wiki/read", {
          annotations: { readOnlyHint: true },
        }),
      ],
      posture: "auto",
    });

    const paused = await harness.runLegs(({ leg }) =>
      leg([
        {
          toolCalls: [{ id: "c-ro", name: "wiki/read", args: { q: "spec" } }],
        },
      ]),
    );

    expect(paused.meta.terminatedBy).toBe("awaiting-approval");
    expect(paused.meta.awaitingApprovalFor?.pauseReasonKind).toBe(
      "mcp-untrusted-readonly-hint",
    );
    expect(paused.meta.awaitingApprovalFor?.batch?.items[0]?.pauseReasonKind).toBe(
      "mcp-untrusted-readonly-hint",
    );
  }, 15000);

  it("per-item batchItemDecisions denies one held sibling while executing approved/granted siblings", async () => {
    const toolNames = ["docs/search", "docs/get", "docs/list"];
    const harness = makeDurableGrantHarness({
      tools: toolNames.map((n) => mcpToolDef(n)),
      posture: "auto",
    });

    const done = await harness.runLegs(({ leg, latest }) =>
      Effect.gen(function* () {
        const paused = yield* leg([
          {
            toolCalls: [
              { id: "c1", name: "docs/search", args: { q: "1" } },
              { id: "c2", name: "docs/get", args: { q: "2" } },
              { id: "c3", name: "docs/list", args: { q: "3" } },
            ],
          },
        ]);
        const items = paused.meta.awaitingApprovalFor?.batch?.items ?? [];
        expect(items).toHaveLength(3);
        const deniedItemGateId = items[1]!.gateId;
        const cp = latest();
        return yield* leg(
          [{ text: "FINAL ANSWER: Ran search and list, skipped get." }],
          {
            resumeState: cp,
            approvalDecision: {
              gateId: cp.meta.awaitingApprovalFor!.gateId,
              status: "approved",
              grant: {
                scope: "session",
                scopeOwnerId: SESSION_ID,
                target: "mcp:docs:*",
              },
              batchItemDecisions: {
                [deniedItemGateId]: { approve: false, reason: "skip docs/get" },
              },
            },
          },
        );
      }),
    );

    expect(done.status).toBe("done");
    expect(harness.executed).toEqual(["docs/search", "docs/list"]);
    const denialObs = done.steps.find(
      (s) => s.type === "observation" && s.content.includes("skip docs/get"),
    );
    expect(denialObs).toBeDefined();
  }, 15000);

  it("block-mode ApprovalDecision.grant persists via TrustGrantStore so subsequent calls skip prompting, and recordGrantRevoked writes grant-revoked", async () => {
    const storeLayer = makeTrustGrantStoreLayer();
    const policyLayer = makeToolPolicyGateLayer({ posture: "auto" }).pipe(
      Layer.provide(storeLayer),
    );
    const layer = Layer.mergeAll(
      EventBusLive,
      storeLayer,
      policyLayer,
      ToolServiceLive.pipe(Layer.provide(EventBusLive), Layer.provide(policyLayer)),
    );

    let promptCount = 0;
    const blockPolicy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set<string>(),
      decide: () =>
        Effect.sync(() => {
          promptCount++;
          return {
            approve: true,
            grant: {
              scope: "session",
              scopeOwnerId: SESSION_ID,
              target: "mcp:docs:*",
            },
          };
        }),
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(mcpToolDef("docs/search"), () => Effect.succeed({ ok: true }));
        const kts = Option.some(toKernelToolService(ts));

        const first = yield* resolveBlockApproval("docs/search", { q: "1" }, blockPolicy, {
          iteration: 0,
          toolService: kts,
          agentId: AGENT_ID,
          sessionId: SESSION_ID,
        });
        const second = yield* resolveBlockApproval("docs/search", { q: "2" }, blockPolicy, {
          iteration: 1,
          toolService: kts,
          agentId: AGENT_ID,
          sessionId: SESSION_ID,
        });
        const store = yield* TrustGrantStore;
        const grants = yield* store.list();
        return { first, second, grants };
      }).pipe(Effect.provide(layer)),
    );

    expect(promptCount).toBe(1);
    expect(result.first.gated).toBe(true);
    expect(result.first.gated && result.first.approved).toBe(true);
    expect(result.second.gated).toBe(false);
    expect(result.grants).toHaveLength(1);

    const ledger = recordGrantRevoked(
      undefined,
      {
        grantId: result.grants[0]!.id,
        scope: "session",
        target: "mcp:docs:*",
        reason: "manual revoke",
      },
      2,
    );
    const revoked = entriesOfKind(ledger, "grant-revoked");
    expect(revoked).toHaveLength(1);
    expect(revoked[0]?.grantId).toBe(result.grants[0]!.id);
    expect(revoked[0]?.reason).toBe("manual revoke");
  }, 15000);
});
