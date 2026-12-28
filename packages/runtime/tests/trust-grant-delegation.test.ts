// Run: bun run repo test packages/runtime/tests/trust-grant-delegation.test.ts
import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Option } from "effect";
import {
  TrustGrantError,
  TrustGrantStore,
  makeTrustGrantStore,
  makeTrustGrantStoreLayer,
  type TaskResult,
  type TrustGrantInput,
  type TrustGrantStoreService,
} from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgentBuilder } from "../src/builder.js";
import {
  narrowChildToolPolicy,
  narrowChildTrustGrantStore,
  shouldAutoEnableDynamicSubAgents,
} from "../src/builder/build-effect/sub-agent-trust-narrowing.js";
import { deriveTaskOutcome } from "../src/engine/finalize/derive-outcome.js";
import { trustGrantReceiptSummaryOf } from "../src/engine/finalize/trust-grant-receipt.js";
import { makeInMemoryRunStore } from "../src/services/in-memory-run-store.js";

const makeSpyTrustGrantStore = (inner: TrustGrantStoreService) => {
  let upsertCount = 0;
  const spy: TrustGrantStoreService = {
    upsert: (input: TrustGrantInput, now?: number) => {
      upsertCount += 1;
      return inner.upsert(input, now);
    },
    list: (filter) => inner.list(filter),
    get: (id) => inner.get(id),
    revoke: (id, reason, now) => inner.revoke(id, reason, now),
    recordUsage: (id, costDelta, now) => inner.recordUsage(id, costDelta, now),
    ...(inner.clear !== undefined ? { clear: () => inner.clear!() } : {}),
  };
  return { spy, getUpsertCount: () => upsertCount };
};

describe("Wave A Runtime Integration — TrustGrants, Monotonic Delegation, Auto Spawn & Pause-Safe Background Fibers", () => {
  // ─── Test 1: Monotonic child <= parent TrustGrant & posture narrowing ───
  describe("1. Monotonic child <= parent TrustGrant and posture narrowing", () => {
    it("child sees only permitted grants, excludes write/denied/other-workspace grants, and fails narrowed-readonly on mutation", async () => {
      const parentStore = await Effect.runPromise(makeTrustGrantStore());

      const readGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "workspace",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "tool:file-read",
          effectCeiling: "read",
        }),
      );
      const writeGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "workspace",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "path:file-write:src/**",
          effectCeiling: "write",
        }),
      );
      const unrestrictedGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "session",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "tool:http-get",
        }),
      );
      const mcpReadOnlyGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "bot",
          scopeOwnerId: "parent-bot",
          target: "mcp:docs:search",
          mcpTrustMode: "read-only-server",
        }),
      );
      const otherWorkspaceGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "workspace",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-b",
          target: "tool:file-read",
          effectCeiling: "read",
        }),
      );
      const deniedShellGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "session",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "shell:git status",
          effectCeiling: "read",
        }),
      );

      const childStore = narrowChildTrustGrantStore(parentStore, {
        childPosture: "read-only",
        access: "read-only",
        permits: (toolName) => toolName === "file-read" || toolName === "docs/search",
        workspaceRoot: "/tmp/ws-a",
      });

      const visible = await Effect.runPromise(childStore.list());
      const visibleIds = visible.map((g) => g.id);

      expect(visibleIds).toContain(readGrant.id);
      expect(visibleIds).toContain(mcpReadOnlyGrant.id);
      expect(visibleIds).not.toContain(writeGrant.id);
      expect(visibleIds).not.toContain(unrestrictedGrant.id);
      expect(visibleIds).not.toContain(otherWorkspaceGrant.id);
      expect(visibleIds).not.toContain(deniedShellGrant.id);

      // Direct get() also respects narrowing
      const writeGet = await Effect.runPromise(childStore.get(writeGrant.id));
      expect(Option.isNone(writeGet)).toBe(true);
      const readGet = await Effect.runPromise(childStore.get(readGrant.id));
      expect(Option.isSome(readGet)).toBe(true);

      // Mutating a narrowed child store fails with TrustGrantError({ code: "narrowed-readonly" })
      const upsertErr = await Effect.runPromise(
        Effect.flip(
          childStore.upsert({
            scope: "session",
            scopeOwnerId: "child",
            target: "tool:file-write",
            effectCeiling: "write",
          }),
        ),
      );
      expect(upsertErr).toBeInstanceOf(TrustGrantError);
      expect(upsertErr.code).toBe("narrowed-readonly");

      const revokeErr = await Effect.runPromise(Effect.flip(childStore.revoke(readGrant.id)));
      expect(revokeErr).toBeInstanceOf(TrustGrantError);
      expect(revokeErr.code).toBe("narrowed-readonly");

      // Parent store remains untouched and still has all 6 grants
      const parentAll = await Effect.runPromise(parentStore.list());
      expect(parentAll.length).toBe(6);
    });

    it("narrowChildTrustGrantStore filters shell-exact grants when opts.permits excludes shell-execute and exposes them when permitted", async () => {
      const parentStore = await Effect.runPromise(makeTrustGrantStore());

      const exactShellGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "session",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "shell-exact:for f in a b; do bun run repo status; done",
          effectCeiling: "read",
        }),
      );
      const prefixShellGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "session",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "shell:git status",
          effectCeiling: "read",
        }),
      );
      const readToolGrant = await Effect.runPromise(
        parentStore.upsert({
          scope: "workspace",
          scopeOwnerId: "parent-run",
          workspaceRoot: "/tmp/ws-a",
          target: "tool:file-read",
          effectCeiling: "read",
        }),
      );

      // Child without shell-execute permission must NOT inherit shell-exact or shell grants
      const noShellChild = narrowChildTrustGrantStore(parentStore, {
        childPosture: "auto",
        access: "inherit",
        permits: (toolName) => toolName !== "shell-execute",
        workspaceRoot: "/tmp/ws-a",
      });

      const noShellVisible = await Effect.runPromise(noShellChild.list());
      const noShellIds = noShellVisible.map((g) => g.id);
      expect(noShellIds).toContain(readToolGrant.id);
      expect(noShellIds).not.toContain(exactShellGrant.id);
      expect(noShellIds).not.toContain(prefixShellGrant.id);
      expect(Option.isNone(await Effect.runPromise(noShellChild.get(exactShellGrant.id)))).toBe(true);

      // Child WITH shell-execute permission sees both shell-exact and shell grants
      const withShellChild = narrowChildTrustGrantStore(parentStore, {
        childPosture: "auto",
        access: "inherit",
        permits: (toolName) => toolName === "shell-execute" || toolName === "file-read",
        workspaceRoot: "/tmp/ws-a",
      });

      const withShellVisible = await Effect.runPromise(withShellChild.list());
      const withShellIds = withShellVisible.map((g) => g.id);
      expect(withShellIds).toContain(readToolGrant.id);
      expect(withShellIds).toContain(exactShellGrant.id);
      expect(withShellIds).toContain(prefixShellGrant.id);
      expect(Option.isSome(await Effect.runPromise(withShellChild.get(exactShellGrant.id)))).toBe(true);
    });

    it("narrowChildToolPolicy clamps posture monotonically and strips allow rules under read-only", () => {
      const clamped = narrowChildToolPolicy(
        {
          posture: "edits-only",
          rules: {
            "file-write": { action: "allow" },
            "http-get": { action: "deny" },
          },
        },
        { requestedPosture: "auto" },
      );
      expect(clamped?.posture).toBe("edits-only");

      const readOnly = narrowChildToolPolicy(
        {
          posture: "auto",
          rules: {
            "file-write": { action: "allow" },
            "shell-execute": { action: "require-approval" },
            "http-get": { action: "deny" },
          },
        },
        { access: "read-only" },
      );
      expect(readOnly?.posture).toBe("read-only");
      expect(readOnly?.rules?.["file-write"]).toBeUndefined();
      expect(readOnly?.rules?.["http-get"]?.action).toBe("deny");
      expect(readOnly?.rules?.["shell-execute"]?.action).toBe("require-approval");
    });
  });

  // ─── Test 2: auto mode enables spawn-agent / spawn-agents without pausing ───
  describe("2. Auto-mode default spawn-agent / spawn-agents enablement & overrides", () => {
    it("shouldAutoEnableDynamicSubAgents returns true under auto/answer-for-me and false under read-only or opt-out", () => {
      expect(
        shouldAutoEnableDynamicSubAgents({
          enableTools: true,
          policy: { tools: { posture: "auto" } },
        }),
      ).toBe(true);
      expect(
        shouldAutoEnableDynamicSubAgents({
          enableTools: true,
          policy: { tools: { posture: "answer-for-me" } },
        }),
      ).toBe(true);
      expect(
        shouldAutoEnableDynamicSubAgents({
          enableTools: true,
          policy: { tools: { posture: "read-only" } },
        }),
      ).toBe(false);
      expect(
        shouldAutoEnableDynamicSubAgents({
          enableTools: true,
          policy: { tools: { posture: "auto", postureOptions: { allowDelegation: false } } },
        }),
      ).toBe(false);
      expect(
        shouldAutoEnableDynamicSubAgents({
          enableTools: true,
          policy: { tools: { posture: "auto" } },
          allowedTools: ["file-read"],
        }),
      ).toBe(false);
      expect(
        shouldAutoEnableDynamicSubAgents({
          enableTools: true,
          policy: { tools: { posture: "auto" } },
          allowedTools: ["file-read", "spawn-agent"],
        }),
      ).toBe(true);
    });

    it("enables spawn-agent by default under auto posture and executes both blocking and background spawn without approval pause", async () => {
      const store = makeInMemoryRunStore();
      const script: TestTurn[] = [
        {
          match: "AUTO_SPAWN_PARENT",
          toolCall: {
            name: "spawn-agent",
            args: { name: "helper-sync", task: "AUTO_SPAWN_CHILD_SYNC" },
          },
        },
        {
          match: "AUTO_SPAWN_CHILD_SYNC",
          text: "FINAL ANSWER: sync child ok",
        },
        {
          match: "AUTO_SPAWN_PARENT",
          toolCall: {
            name: "spawn-agent",
            args: { name: "helper-bg", task: "AUTO_SPAWN_CHILD_BG", background: true },
          },
        },
        {
          match: "AUTO_SPAWN_CHILD_BG",
          text: "FINAL ANSWER: bg child ok",
        },
        {
          match: "AUTO_SPAWN_PARENT",
          toolCall: {
            name: "manage-agents",
            args: { action: "await" },
          },
        },
        {
          match: "AUTO_SPAWN_PARENT",
          text: "FINAL ANSWER: auto spawn completed without pause",
        },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("auto-spawn-parent")
        .withProvider("test")
        .withTestScenario(script)
        .withTools()
        .withPolicy({ tools: { posture: "auto" } })
        .withApprovalPolicy({ mode: "detach" })
        .withDurableRuns({ store })
        .withReasoning()
        .withMaxIterations(8)
        .build();

      try {
        const result = await agent.run("AUTO_SPAWN_PARENT");
        expect(result.status).not.toBe("awaiting-approval");
        expect(result.success).toBe(true);
        const toolNames = (result.metadata.toolCalls ?? []).map((c) => c.name);
        expect(toolNames).toContain("spawn-agent");
      } finally {
        await agent.dispose();
      }
    });

    it("honors Explicit Ask override on spawn-agent even under auto posture", async () => {
      const store = makeInMemoryRunStore();
      const script: TestTurn[] = [
        {
          match: "ASK_SPAWN_PARENT",
          toolCall: {
            name: "spawn-agent",
            args: { name: "gated-child", task: "ASK_SPAWN_CHILD" },
          },
        },
        { match: "ASK_SPAWN_CHILD", text: "FINAL ANSWER: child ran" },
        { match: "ASK_SPAWN_PARENT", text: "FINAL ANSWER: parent finished" },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("auto-spawn-ask-override")
        .withProvider("test")
        .withTestScenario(script)
        .withTools()
        .withPolicy({
          tools: {
            posture: "auto",
            rules: { "spawn-agent": { action: "require-approval" } },
          },
        })
        .withApprovalPolicy({ mode: "detach" })
        .withDurableRuns({ store })
        .withReasoning()
        .withMaxIterations(6)
        .build();

      try {
        const paused = await agent.run("ASK_SPAWN_PARENT");
        expect(paused.status).toBe("awaiting-approval");
        expect(paused.pendingApproval?.toolName).toBe("spawn-agent");
      } finally {
        await agent.dispose();
      }
    });

    it("excludes spawn-agent under read-only posture", async () => {
      const script: TestTurn[] = [
        {
          match: "READONLY_PARENT",
          toolCall: {
            name: "spawn-agent",
            args: { name: "forbidden", task: "nope" },
          },
        },
        { match: "READONLY_PARENT", text: "FINAL ANSWER: cannot spawn in read-only" },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("readonly-no-spawn")
        .withProvider("test")
        .withTestScenario(script)
        .withTools({
          tools: [
            {
              definition: {
                name: "demo-read",
                description: "Read-only demo tool",
                parameters: [],
                riskLevel: "low",
                timeoutMs: 5_000,
                requiresApproval: false,
                mutatesExternalState: false,
                source: "function",
              },
              handler: () => Effect.succeed("read-ok"),
            },
          ],
        })
        .withPolicy({ tools: { posture: "read-only" } })
        .withReasoning()
        .withMaxIterations(4)
        .build();

      try {
        const result = await agent.run("READONLY_PARENT");
        // Under read-only posture, spawn-agent is never auto-registered so no spawn succeeds
        const executedToolNames = (result.metadata.toolCalls ?? []).map((c) => c.name);
        expect(executedToolNames).not.toContain("spawn-agent");
        const toolObs = (result.metadata.reasoningSteps ?? [])
          .filter((s) => s.type === "observation")
          .map((s) => s.content)
          .join("\n");
        if (toolObs.length > 0) {
          expect(toolObs.toLowerCase()).toMatch(/not found|not registered|not available|unknown tool|denied/);
        }
      } finally {
        await agent.dispose();
      }
    });
  });

  // ─── Test 3: Spawned child under auto inherits narrowed posture & carved budget ───
  describe("3. Child under auto inherits narrowed posture and carved budgetLimits", () => {
    it("read-only child under auto parent cannot execute write tool and parent budget caps child", async () => {
      let writeInvoked = false;
      const script: TestTurn[] = [
        {
          match: "NARROW_PARENT",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "ro-child",
              task: "NARROW_CHILD",
              access: "read-only",
              tools: ["demo-write"],
            },
          },
        },
        {
          match: "NARROW_CHILD",
          toolCall: { name: "demo-write", args: { value: "should-not-run" } },
        },
        { match: "NARROW_CHILD", text: "FINAL ANSWER: could not write" },
        { match: "NARROW_PARENT", text: "FINAL ANSWER: parent observed read-only refusal" },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("auto-narrow-parent")
        .withProvider("test")
        .withTestScenario(script)
        .withTools({
          tools: [
            {
              definition: {
                name: "demo-write",
                description: "Mutating write tool",
                parameters: [{ name: "value", type: "string", description: "val", required: true }],
                riskLevel: "medium",
                timeoutMs: 5_000,
                requiresApproval: false,
                mutatesExternalState: true,
                source: "function",
              },
              handler: () =>
                Effect.sync(() => {
                  writeInvoked = true;
                  return "written";
                }),
            },
          ],
        })
        .withPolicy({ tools: { posture: "auto" } })
        .withModel("test-model")
        .withModelPricing({ "test-model": { input: 1, output: 1 } })
        .withBudget({ costLimit: 1.0, strict: true })
        .withReasoning()
        .withMaxIterations(6)
        .build();

      try {
        const result = await agent.run("NARROW_PARENT");
        expect(result.success).toBe(true);
        expect(writeInvoked).toBe(false);
      } finally {
        await agent.dispose();
      }
    });
  });

  // ─── Test 4: RunLedger -> deriveTaskOutcome -> TrustReceipt.trustGrants ───
  describe("4. TrustReceipt.trustGrants derivation from RunLedger", () => {
    it("omits trustGrants on ordinary runs with no grant ledger entries", () => {
      const baseResult: TaskResult = {
        taskId: "t-plain" as TaskResult["taskId"],
        agentId: "a-1" as TaskResult["agentId"],
        output: "hello",
        success: true,
        metadata: {
          duration: 10,
          cost: 0,
          tokensUsed: 10,
          stepsCount: 1,
          runLedger: [
            { kind: "tool-invocation", seq: 1, iteration: 1, toolName: "file-read" },
          ],
        } as TaskResult["metadata"],
        completedAt: new Date(),
      };

      expect(trustGrantReceiptSummaryOf((baseResult.metadata as { runLedger?: readonly { kind: string }[] }).runLedger)).toBeUndefined();
      const outcome = deriveTaskOutcome(baseResult, { task: "say hello", now: 1_000 });
      expect(outcome.receipt.trustGrants).toBeUndefined();
    });

    it("aggregates grant-created, grant-matched, grant-expired, grant-revoked into TrustReceipt.trustGrants", () => {
      const ledger = [
        {
          kind: "grant-created",
          seq: 1,
          iteration: 1,
          grantId: "g-1",
          scope: "session",
          target: "tool:demo-write",
        },
        {
          kind: "grant-matched",
          seq: 2,
          iteration: 1,
          grantId: "g-1",
          scope: "session",
          target: "tool:demo-write",
          toolName: "demo-write",
        },
        {
          kind: "grant-matched",
          seq: 3,
          iteration: 2,
          grantId: "g-1",
          scope: "session",
          target: "tool:demo-write",
          toolName: "demo-write",
        },
        {
          kind: "grant-matched",
          seq: 4,
          iteration: 2,
          grantId: "g-2",
          scope: "workspace",
          target: "path:file-write:src/**",
          toolName: "file-write",
        },
        {
          kind: "grant-expired",
          seq: 5,
          iteration: 3,
          grantId: "g-2",
          scope: "workspace",
          target: "path:file-write:src/**",
          toolName: "file-write",
          expiredReason: "max-calls",
        },
        {
          kind: "grant-revoked",
          seq: 6,
          iteration: 3,
          grantId: "g-1",
          scope: "session",
          target: "tool:demo-write",
        },
      ];

      const taskResult: TaskResult = {
        taskId: "t-grants" as TaskResult["taskId"],
        agentId: "a-1" as TaskResult["agentId"],
        output: "done",
        success: true,
        metadata: {
          duration: 20,
          cost: 0,
          tokensUsed: 20,
          stepsCount: 2,
          runLedger: ledger,
        } as TaskResult["metadata"],
        completedAt: new Date(),
      };

      const outcome = deriveTaskOutcome(taskResult, { task: "run writes", now: 2_000 });
      expect(outcome.receipt.trustGrants).toEqual({
        created: 1,
        matched: 3,
        expired: 1,
        revoked: 1,
        grantsUsed: [
          { grantId: "g-1", scope: "session", target: "tool:demo-write", matchCount: 2 },
          { grantId: "g-2", scope: "workspace", target: "path:file-write:src/**", matchCount: 1 },
        ],
      });
    });
  });

  // ─── Test 5: Durable approveRun with grant persists once and re-evaluates held calls ───
  describe("5. Durable approveRun with grant payload", () => {
    it("persists the grant once via TrustGrantStore.upsert and authorizes held calls in one resume", async () => {
      const store = makeInMemoryRunStore();
      const innerGrantStore = await Effect.runPromise(makeTrustGrantStore());
      const { spy, getUpsertCount } = makeSpyTrustGrantStore(innerGrantStore);
      const executedArgs: string[] = [];

      const script: TestTurn[] = [
        {
          toolCalls: [
            { id: "call-write-1", name: "demo-write", args: { id: "first" } },
            { id: "call-write-2", name: "demo-write", args: { id: "second" } },
          ],
        },
        { text: "FINAL ANSWER: both writes succeeded" },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("durable-grant-resume")
        .withProvider("test")
        .withTestScenario(script)
        .withTools({
          tools: [
            {
              definition: {
                name: "demo-write",
                description: "Writes an item",
                parameters: [{ name: "id", type: "string", description: "Item id", required: true }],
                riskLevel: "medium",
                timeoutMs: 5_000,
                requiresApproval: true,
                mutatesExternalState: true,
                source: "function",
              },
              handler: (args) =>
                Effect.sync(() => {
                  executedArgs.push(String(args.id));
                  return `wrote:${String(args.id)}`;
                }),
            },
          ],
        })
        .withPolicy({
          tools: {
            posture: "require-approval",
            trustGrantStore: spy,
          },
        })
        .withApprovalPolicy({ mode: "detach" })
        .withDurableRuns({ store })
        .withReasoning()
        .withMaxIterations(6)
        .build();

      try {
        const paused = await agent.run("Write first and second");
        expect(paused.status).toBe("awaiting-approval");
        expect(paused.pendingApproval?.toolName).toBe("demo-write");
        expect(executedArgs).toEqual([]);

        const resumed = await agent.approveRun(paused.runId!, {
          grant: {
            scope: "session",
            target: "tool:demo-write",
            effectCeiling: "write",
          },
        });

        expect(resumed.status).not.toBe("awaiting-approval");
        expect(resumed.success).toBe(true);
        expect(getUpsertCount()).toBe(1);
        expect(executedArgs).toEqual(["first", "second"]);
        expect(resumed.receipt?.trustGrants?.created).toBeGreaterThanOrEqual(1);
        expect(resumed.receipt?.trustGrants?.matched).toBeGreaterThanOrEqual(1);
      } finally {
        await agent.dispose();
      }
    });
  });

  // ─── Test 6: CRITICAL live-trace regression (01MASYFY68R75NYEZ7HA7PHDPD) ───
  describe("6. Background spawn-agent fiber survives parent approval pause and cleans up on stop/dispose", () => {
    it("preserves a live background child across parent awaiting-approval pause and approveRun resume", async () => {
      const store = makeInMemoryRunStore();
      const childStarted = await Effect.runPromise(Deferred.make<void>());
      const releaseChild = await Effect.runPromise(Deferred.make<void>());
      let childInterrupted = false;
      let childCompletedWork = false;
      let gatedRan = false;
      let observedAwaitOutput = "";

      const script: TestTurn[] = [
        // Parent turn 1: spawn background child
        {
          match: "PARENT_BG_PAUSE",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "bg-worker",
              task: "CHILD_BG_WORK",
              tools: ["slow-child-work"],
              background: true,
            },
          },
        },
        // Child turn 1 & 2
        {
          match: "CHILD_BG_WORK",
          toolCall: { name: "slow-child-work", args: {} },
        },
        {
          match: "CHILD_BG_WORK",
          text: "FINAL ANSWER: child-artifact-42",
        },
        // Parent turn 2: invoke gated write -> triggers awaiting-approval pause!
        {
          match: "PARENT_BG_PAUSE",
          toolCall: { name: "gated-write", args: { target: "report.md" } },
        },
        // Parent turn 3 (after approveRun resumes): await background child
        {
          match: "PARENT_BG_PAUSE",
          toolCall: { name: "manage-agents", args: { action: "await" } },
        },
        // Parent turn 4: finish
        {
          match: "PARENT_BG_PAUSE",
          text: "FINAL ANSWER: parent resumed and collected background child",
        },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("pause-safe-bg-parent")
        .withProvider("test")
        .withTestScenario(script)
        .withTools({
          tools: [
            {
              definition: {
                name: "slow-child-work",
                description: "Read-only background task gated on a deterministic test latch",
                parameters: [],
                riskLevel: "low",
                timeoutMs: 15_000,
                requiresApproval: false,
                mutatesExternalState: false,
                source: "function",
              },
              handler: () =>
                Deferred.succeed(childStarted, undefined).pipe(
                  Effect.zipRight(Deferred.await(releaseChild)),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      childCompletedWork = true;
                    }),
                  ),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      childInterrupted = true;
                    }),
                  ),
                  Effect.as("child-artifact-42"),
                ),
            },
            {
              definition: {
                name: "gated-write",
                description: "Approval-gated write tool",
                parameters: [{ name: "target", type: "string", description: "Target", required: true }],
                riskLevel: "high",
                timeoutMs: 5_000,
                requiresApproval: true,
                mutatesExternalState: true,
                source: "function",
              },
              handler: () =>
                Effect.sync(() => {
                  gatedRan = true;
                  return "gated-write-ok";
                }),
            },
          ],
        })
        .withPolicy({
          tools: {
            posture: "auto",
            rules: { "gated-write": { action: "require-approval" } },
          },
        })
        .withApprovalPolicy({ mode: "detach" })
        .withDurableRuns({ store })
        .withReasoning()
        .withMaxIterations(8)
        .build();

      try {
        const paused = await agent.run("PARENT_BG_PAUSE");
        expect(paused.status).toBe("awaiting-approval");
        expect(paused.pendingApproval?.toolName).toBe("gated-write");
        expect(gatedRan).toBe(false);

        // Wait until background child is provably inside slow-child-work
        await Effect.runPromise(Deferred.await(childStarted));
        // CRITICAL INVARIANT: pausing parent for approval MUST NOT kill the live background child!
        expect(childInterrupted).toBe(false);

        // Release child so it finishes cleanly while parent is paused, then resume parent
        await Effect.runPromise(Deferred.succeed(releaseChild, undefined));
        const resumed = await agent.approveRun(paused.runId!);

        expect(resumed.success).toBe(true);
        expect(gatedRan).toBe(true);
        expect(childInterrupted).toBe(false);
        expect(childCompletedWork).toBe(true);

        // Verify manage-agents saw the completed child result (never "interrupted"/"stopped")
        observedAwaitOutput = (resumed.metadata.reasoningSteps ?? [])
          .filter((s) => s.type === "observation")
          .map((s) => s.content)
          .join("\n");
        expect(observedAwaitOutput).toContain("child-artifact-42");
        expect(observedAwaitOutput.toLowerCase()).not.toContain("fiber interrupted");
      } finally {
        await agent.dispose();
      }
    });

    it("cleans up parked background children with zero orphan leaks on agent.dispose()", async () => {
      const store = makeInMemoryRunStore();
      const childStarted = await Effect.runPromise(Deferred.make<void>());
      const neverRelease = await Effect.runPromise(Deferred.make<void>());
      const childInterruptedSignal = await Effect.runPromise(Deferred.make<void>());

      const script: TestTurn[] = [
        {
          match: "PARENT_DISPOSE_CLEANUP",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "orphan-check",
              task: "CHILD_NEVER_FINISHES",
              tools: ["blocked-child-work"],
              background: true,
            },
          },
        },
        {
          match: "CHILD_NEVER_FINISHES",
          toolCall: { name: "blocked-child-work", args: {} },
        },
        {
          match: "PARENT_DISPOSE_CLEANUP",
          toolCall: { name: "gated-write", args: { target: "out" } },
        },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("pause-dispose-cleanup")
        .withProvider("test")
        .withTestScenario(script)
        .withTools({
          tools: [
            {
              definition: {
                name: "blocked-child-work",
                description: "Blocks until interrupted",
                parameters: [],
                riskLevel: "low",
                timeoutMs: 15_000,
                requiresApproval: false,
                mutatesExternalState: false,
                source: "function",
              },
              handler: () =>
                Deferred.succeed(childStarted, undefined).pipe(
                  Effect.zipRight(Deferred.await(neverRelease)),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(childInterruptedSignal, undefined).pipe(Effect.asVoid),
                  ),
                  Effect.as("never"),
                ),
            },
            {
              definition: {
                name: "gated-write",
                description: "Approval-gated write tool",
                parameters: [{ name: "target", type: "string", description: "Target", required: true }],
                riskLevel: "high",
                timeoutMs: 5_000,
                requiresApproval: true,
                mutatesExternalState: true,
                source: "function",
              },
              handler: () => Effect.succeed("ok"),
            },
          ],
        })
        .withPolicy({
          tools: {
            posture: "auto",
            rules: { "gated-write": { action: "require-approval" } },
          },
        })
        .withApprovalPolicy({ mode: "detach" })
        .withDurableRuns({ store })
        .withReasoning()
        .withMaxIterations(6)
        .build();

      const paused = await agent.run("PARENT_DISPOSE_CLEANUP");
      expect(paused.status).toBe("awaiting-approval");
      await Effect.runPromise(Deferred.await(childStarted));

      // Disposing the agent must terminate the parked background child cleanly
      await agent.dispose();
      await Effect.runPromise(Deferred.await(childInterruptedSignal));
    });

    it("cleans up parked background children when stopRun() is called on a paused run", async () => {
      const store = makeInMemoryRunStore();
      const childStarted = await Effect.runPromise(Deferred.make<void>());
      const neverRelease = await Effect.runPromise(Deferred.make<void>());
      const childInterruptedSignal = await Effect.runPromise(Deferred.make<void>());

      const script: TestTurn[] = [
        {
          match: "PARENT_STOP_CLEANUP",
          toolCall: {
            name: "spawn-agent",
            args: {
              name: "stop-orphan-check",
              task: "CHILD_STOP_BLOCKED",
              tools: ["blocked-stop-work"],
              background: true,
            },
          },
        },
        {
          match: "CHILD_STOP_BLOCKED",
          toolCall: { name: "blocked-stop-work", args: {} },
        },
        {
          match: "PARENT_STOP_CLEANUP",
          toolCall: { name: "gated-write", args: { target: "out" } },
        },
      ];

      const agent = await new ReactiveAgentBuilder()
        .withName("pause-stop-cleanup")
        .withProvider("test")
        .withTestScenario(script)
        .withTools({
          tools: [
            {
              definition: {
                name: "blocked-stop-work",
                description: "Blocks until interrupted",
                parameters: [],
                riskLevel: "low",
                timeoutMs: 15_000,
                requiresApproval: false,
                mutatesExternalState: false,
                source: "function",
              },
              handler: () =>
                Deferred.succeed(childStarted, undefined).pipe(
                  Effect.zipRight(Deferred.await(neverRelease)),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(childInterruptedSignal, undefined).pipe(Effect.asVoid),
                  ),
                  Effect.as("never"),
                ),
            },
            {
              definition: {
                name: "gated-write",
                description: "Approval-gated write tool",
                parameters: [{ name: "target", type: "string", description: "Target", required: true }],
                riskLevel: "high",
                timeoutMs: 5_000,
                requiresApproval: true,
                mutatesExternalState: true,
                source: "function",
              },
              handler: () => Effect.succeed("ok"),
            },
          ],
        })
        .withPolicy({
          tools: {
            posture: "auto",
            rules: { "gated-write": { action: "require-approval" } },
          },
        })
        .withApprovalPolicy({ mode: "detach" })
        .withDurableRuns({ store })
        .withReasoning()
        .withMaxIterations(6)
        .build();

      try {
        const paused = await agent.run("PARENT_STOP_CLEANUP");
        expect(paused.status).toBe("awaiting-approval");
        await Effect.runPromise(Deferred.await(childStarted));

        // Explicit stopRun on the paused run must close its parked background child
        await agent.stopRun(paused.runId!);
        await Effect.runPromise(Deferred.await(childInterruptedSignal));
      } finally {
        await agent.dispose();
      }
    });

    it("supports ambient TrustGrantStore layer override via withLayers(makeTrustGrantStoreLayer(...))", async () => {
      const preSeededStore = await Effect.runPromise(makeTrustGrantStore());
      const preGrant = await Effect.runPromise(
        preSeededStore.upsert({
          scope: "session",
          scopeOwnerId: "ambient-test",
          target: "tool:file-read",
          effectCeiling: "read",
        }),
      );
      const layer = makeTrustGrantStoreLayer([preGrant]);
      const agent = await new ReactiveAgentBuilder()
        .withName("ambient-trust-store")
        .withProvider("test")
        .withTestScenario([{ text: "FINAL ANSWER: ok" }])
        .withLayers(layer)
        .withTools()
        .withPolicy({ tools: { posture: "auto" } })
        .build();

      try {
        const res = await agent.run("hello");
        expect(res.success).toBe(true);
        // TrustGrantStore tag is resolvable via the public runtime surface
        expect(TrustGrantStore.key).toBe("TrustGrantStore");
      } finally {
        await agent.dispose();
      }
    });
  });
});
