// Run: bun run repo test packages/runtime/tests/durable-chat-session.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptySessionSnapshot,
  generateSessionEntryId,
  hasEmbeddedHistoryBlob,
  type SessionEntry,
} from "@reactive-agents/core";
import {
  CURRENT_MESSAGE_MARKER,
  HISTORY_BLOCK_MARKER,
  type KernelMessage,
} from "@reactive-agents/reasoning";
import {
  ChatSession,
  ReactiveAgents,
  RunStoreLive,
  RunStoreService,
  SessionStateConflictError,
  createDurableChatSession,
  makeInMemoryRunStore,
  makeScopedSqliteSessionEntryStore,
  resolveTaskInputForRun,
  type ChatSessionExecutorContext,
} from "../src/index.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rax-durable-session-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("C1 SessionEntryStore on existing RunStore (zero second DB)", () => {
  it("persists session_entries and session_snapshots inside existing runs.db with zero extra DB files", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "runs.db");
    const sessionId = "sess_sqlite_single_db";
    const e1Id = generateSessionEntryId();
    const e2Id = generateSessionEntryId();

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createRun({
          runId: "run_existing_1",
          agentId: "agent_1",
          task: "hello",
          configHash: "abc",
        });
        yield* store.appendSessionEntry({
          entryId: e1Id,
          parentEntryId: null,
          sessionId,
          timestamp: 1000,
          kind: "turn",
          role: "user",
          content: "Find the draft invoice",
        });
        yield* store.appendSessionEntry({
          entryId: e2Id,
          parentEntryId: e1Id,
          sessionId,
          timestamp: 1001,
          kind: "turn",
          role: "assistant",
          content: "Found invoice inv_a1b2c3d4e5f6.",
          groundedIds: ["inv_a1b2c3d4e5f6"],
        });
        yield* store.saveSessionSnapshot({
          ...emptySessionSnapshot(sessionId, 1002),
          activatedSkills: [{ name: "billing", activatedAt: 1002 }],
        });
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    // Verify ONLY runs.db (plus optional SQLite WAL/SHM sidecars) exists — zero second DB!
    const files = readdirSync(dir);
    expect(files.filter((f) => f.endsWith(".db"))).toEqual(["runs.db"]);

    // Re-open runs.db fresh (simulated restart) and verify full hydration.
    const reloaded = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const run = yield* store.getRun("run_existing_1");
        const entries = yield* store.listSessionEntries(sessionId);
        const chain = yield* store.getSessionChain(sessionId);
        const single = yield* store.getSessionEntry(e2Id);
        const snap = yield* store.getLatestSessionSnapshot(sessionId);
        return { run, entries, chain, single, snap };
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    expect(reloaded.run?.runId).toBe("run_existing_1");
    expect(reloaded.entries).toHaveLength(2);
    expect(reloaded.chain.map((e) => e.entryId)).toEqual([e1Id, e2Id]);
    expect(reloaded.single?.entryId).toBe(e2Id);
    expect(reloaded.snap?.activatedSkills.map((s) => s.name)).toEqual(["billing"]);
  });

  it("in-memory and SQLite SessionEntryStore match on forkSessionEntries and deleteSessionEntries", async () => {
    const dir = makeTempDir();
    const sqliteStore = makeScopedSqliteSessionEntryStore(join(dir, "runs.db"));
    const memStore = makeInMemoryRunStore();

    for (const store of [memStore, sqliteStore]) {
      const e1 = generateSessionEntryId();
      const e2 = generateSessionEntryId();
      const e3 = generateSessionEntryId();
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* store.appendSessionEntry({
            entryId: e1,
            parentEntryId: null,
            sessionId: "src",
            timestamp: 10,
            kind: "turn",
            role: "user",
            content: "Turn 1",
          });
          yield* store.appendSessionEntry({
            entryId: e2,
            parentEntryId: e1,
            sessionId: "src",
            timestamp: 20,
            kind: "turn",
            role: "assistant",
            content: "Reply 1",
            groundedIds: [],
          });
          yield* store.appendSessionEntry({
            entryId: e3,
            parentEntryId: e2,
            sessionId: "src",
            timestamp: 30,
            kind: "turn",
            role: "user",
            content: "Turn 2",
          });
          yield* store.saveSessionSnapshot({
            ...emptySessionSnapshot("src", 35),
            activatedSkills: [{ name: "skill-a" }],
          });

          const forked = yield* store.forkSessionEntries("src", "dst", e2);
          expect(forked).toHaveLength(2);
          expect(forked[0]!.sessionId).toBe("dst");
          expect(forked[0]!.entryId).not.toBe(e1);
          expect(forked[1]!.parentEntryId).toBe(forked[0]!.entryId);

          const srcAfter = yield* store.listSessionEntries("src");
          expect(srcAfter).toHaveLength(3);
          const dstSnap = yield* store.getLatestSessionSnapshot("dst");
          expect(dstSnap?.sessionId).toBe("dst");
          expect(dstSnap?.activatedSkills[0]?.name).toBe("skill-a");

          const deleted = yield* store.deleteSessionEntries("dst");
          expect(deleted).toBe(2);
          expect(yield* store.getSessionChain("dst")).toHaveLength(0);
          expect(yield* store.listSessionEntries("dst")).toHaveLength(3);
          expect(yield* store.getLatestSessionSnapshot("dst")).toBeUndefined();
          expect(yield* store.listSessionEntries("src")).toHaveLength(3);
        }),
      );
    }
  });
});

describe("Durable ChatSession: structured role continuity, mutual exclusion, resume, fork, compact, telemetry", () => {
  it("preserves structured multi-turn roles (user -> assistant(toolCalls) -> tool_result -> assistant -> user) with zero flattened history", async () => {
    const store = makeInMemoryRunStore();
    const seenContexts: ChatSessionExecutorContext[] = [];
    let turnNum = 0;

    const session = createDurableChatSession({
      sessionId: "sess_roles_1",
      store,
      staticSystemPrompt: "You are a precise file assistant.",
      tools: [{ name: "file-list" }, { name: "file-delete" }],
      executor: async (ctx) => {
        seenContexts.push(ctx);
        turnNum += 1;
        if (turnNum === 1) {
          return {
            output: "Found draft file doc_9f8e7d6c5b4a3210 in /tmp/draft.txt.",
            runId: "run_1",
            toolCalls: [
              {
                toolCallId: "call_list_1",
                toolName: "file-list",
                arguments: { path: "/tmp/draft.txt" },
                thought: "List the draft file first.",
                result: "id=doc_9f8e7d6c5b4a3210 path=/tmp/draft.txt",
              },
            ],
            inputTokens: 400,
            outputTokens: 60,
            cacheCreationTokens: 350,
            cacheReadTokens: 0,
          };
        }
        return {
          output: "Deleted /tmp/draft.txt (doc_9f8e7d6c5b4a3210).",
          runId: "run_2",
          toolCalls: [
            {
              toolCallId: "call_del_1",
              toolName: "file-delete",
              arguments: { path: "/tmp/draft.txt", id: "doc_9f8e7d6c5b4a3210" },
              result: "deleted ok",
            },
          ],
          inputTokens: 520,
          outputTokens: 40,
          cacheCreationTokens: 0,
          cacheReadTokens: 350,
        };
      },
    });

    const t1 = await session.send("Find my draft file");
    expect(t1.projection.stableMessageCount).toBe(0);
    expect(t1.groundedIds).toEqual(["doc_9f8e7d6c5b4a3210"]);
    expect(t1.toolsUsed).toEqual(["file-list"]);

    const t2 = await session.send("delete it");
    expect(seenContexts).toHaveLength(2);
    const turn2Ctx = seenContexts[1]!;

    // Static system prompt stays byte-identical across turns.
    expect(turn2Ctx.projection.systemPrompt).toBe("You are a precise file assistant.");
    expect(turn2Ctx.projection.systemPrompt).toBe(seenContexts[0]!.projection.systemPrompt);

    // Structured roles preserved: user -> assistant(toolCalls) -> tool_result -> assistant -> user("delete it")
    const roles = turn2Ctx.sessionMessages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "tool_result", "assistant", "user"]);
    expect(turn2Ctx.stableMessageCount).toBe(4);

    const assistantCallMsg = turn2Ctx.sessionMessages[1]!;
    expect(assistantCallMsg.role === "assistant" && assistantCallMsg.toolCalls?.[0]?.name).toBe("file-list");
    const toolResMsg = turn2Ctx.sessionMessages[2]!;
    expect(toolResMsg.role === "tool_result" && toolResMsg.toolCallId).toBe("call_list_1");
    const assistantFinalMsg = turn2Ctx.sessionMessages[3]!;
    expect(assistantFinalMsg.role === "assistant" && assistantFinalMsg.groundedIds).toEqual(["doc_9f8e7d6c5b4a3210"]);

    // ZERO flattened "--- Conversation history ---" anywhere in projected messages.
    const serialized = JSON.stringify(turn2Ctx.sessionMessages);
    expect(serialized).not.toContain(HISTORY_BLOCK_MARKER);
    expect(serialized).not.toContain(CURRENT_MESSAGE_MARKER);

    // Prompt-cache telemetry accumulated across both turns.
    expect(t2.telemetry.totalTurns).toBe(2);
    expect(t2.telemetry.totalCacheCreationTokens).toBe(350);
    expect(t2.telemetry.totalCacheReadTokens).toBe(350);
    expect(t2.telemetry.turnsWithCacheHit).toBe(1);
    expect(t2.telemetry.hitRate).toBe(0.5);
  });

  it("enforces strict single-state-owner mutual exclusion with SessionStateConflictError", async () => {
    const store = makeInMemoryRunStore();
    const session = createDurableChatSession({
      sessionId: "sess_conflict",
      store,
      executor: async () => ({ output: "never reached" }),
    });

    // 1. Flattened history marker in send() input
    let err1: unknown;
    try {
      await session.send(`${HISTORY_BLOCK_MARKER}\nUser: hi\n${CURRENT_MESSAGE_MARKER}\nnext`);
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(SessionStateConflictError);
    expect((err1 as SessionStateConflictError).reason).toBe("flattened-history-blob");

    // 2. Legacy `history` array option in send()
    let err2: unknown;
    try {
      const legacyOpts: Parameters<ChatSession["send"]>[1] & {
        readonly history: readonly { role: "user"; content: string; timestamp: number }[];
      } = { history: [{ role: "user", content: "old", timestamp: 1 }] };
      await session.send("hello", legacyOpts);
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(SessionStateConflictError);
    expect((err2 as SessionStateConflictError).reason).toBe("legacy-history-option");

    // 3. resolveTaskInputForRun rejects simultaneous `history` and `sessionMessages`
    const structured: readonly KernelMessage[] = [{ role: "user", content: "hello" }];
    let err3: unknown;
    try {
      resolveTaskInputForRun(
        "hello",
        [{ role: "user", content: "old", timestamp: 1 }],
        structured,
      );
    } catch (e) {
      err3 = e;
    }
    expect(err3).toBeInstanceOf(SessionStateConflictError);

    // 4. resolveTaskInputForRun with ONLY sessionMessages passes them through untouched
    const clean = resolveTaskInputForRun("delete it", undefined, structured);
    expect(clean.taskInput).toBe("delete it");
    expect(clean.sessionMessages).toEqual(structured);
  });

  it("survives simulated process restart on SQLite runs.db, preserves sticky SessionSnapshot, and resolves 'continue' cleanly", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "runs.db");
    const sessionId = "sess_restart_1";

    // Process 1: starts work, activates sticky state, pauses at approval gate.
    const store1 = makeScopedSqliteSessionEntryStore(dbPath);
    const s1 = createDurableChatSession({
      sessionId,
      store: store1,
      staticSystemPrompt: "STATIC_SYSTEM_PROMPT_V1",
      executor: async () => ({
        output: "Waiting for approval to deploy release.",
        runId: "run_pause_1",
        status: "awaiting-approval",
        pendingApproval: {
          runId: "run_pause_1",
          gateId: "gate_deploy_42",
          toolName: "deploy",
          args: { env: "prod" },
        },
        snapshotPatch: {
          activatedSkills: [{ name: "release-ops", contentHash: "sha256:abc", activatedAt: 100 }],
          hydratedMcpServers: [{ serverId: "github-mcp", serverName: "GitHub", toolCount: 12 }],
          activeGrants: [{ grantId: "grant_1", scope: "session", target: "deploy" }],
          activeChildren: [{ runId: "child_run_1", role: "verifier", status: "running" }],
        },
      }),
    });

    const pausedTurn = await s1.send("Deploy v0.24 to prod");
    expect(pausedTurn.status).toBe("awaiting-approval");
    expect(pausedTurn.snapshot.suspendedGoal?.reason).toBe("pending_decision_gate");
    expect(pausedTurn.snapshot.suspendedGoal?.gateId).toBe("gate_deploy_42");
    expect(pausedTurn.snapshot.activatedSkills[0]?.name).toBe("release-ops");

    // Process 2 (fresh store handle + fresh ChatSession instance against same runs.db)
    const store2 = makeScopedSqliteSessionEntryStore(dbPath);
    let resumedCtx: ChatSessionExecutorContext | undefined;
    const s2 = createDurableChatSession({
      sessionId,
      store: store2,
      staticSystemPrompt: "STATIC_SYSTEM_PROMPT_V1",
      executor: async (ctx) => {
        resumedCtx = ctx;
        return {
          output: "Deployment to prod completed.",
          runId: "run_resume_2",
          success: true,
        };
      },
    });

    // Hydrate-only verifies sticky state survived restart before any new LLM turn.
    const hydrated = await s2.resume({ hydrateOnly: true });
    expect(hydrated.resumed).toBe(false);
    expect(hydrated.snapshot.activatedSkills.map((s) => s.name)).toEqual(["release-ops"]);
    expect(hydrated.snapshot.hydratedMcpServers.map((m) => m.serverId)).toEqual(["github-mcp"]);
    expect(hydrated.snapshot.activeGrants.map((g) => g.grantId)).toEqual(["grant_1"]);
    expect(hydrated.snapshot.activeChildren.map((c) => c.runId)).toEqual(["child_run_1"]);
    expect(hydrated.snapshot.suspendedGoal?.gateId).toBe("gate_deploy_42");

    // Calling resume() automatically sends "continue" with pausedGoalReminder in volatile tail.
    const resumed = await s2.resume();
    expect(resumed.resumed).toBe(true);
    expect(resumed.turn?.reply).toBe("Deployment to prod completed.");
    expect(resumedCtx?.projection.systemPrompt).toBe("STATIC_SYSTEM_PROMPT_V1");
    expect(resumedCtx?.projection.volatileTailText).toContain("Deploy v0.24 to prod");
    expect(resumedCtx?.projection.volatileTailText).toContain("gate_deploy_42");
    // Suspended goal cleared upon normal completion; sticky skills/mcp/grants remain!
    expect(resumed.snapshot.suspendedGoal).toBeUndefined();
    expect(resumed.snapshot.activatedSkills.map((s) => s.name)).toEqual(["release-ops"]);
  });

  it("forks cleanly with parent DAG and snapshot 100% unmutated", async () => {
    const store = makeInMemoryRunStore();
    const session = createDurableChatSession({
      sessionId: "sess_parent",
      store,
      executor: async (ctx) => ({ output: `echo: ${String(ctx.input)}` }),
    });

    const t1 = await session.send("step 1");
    await session.updateSnapshot({
      activatedSkills: [{ name: "shared-skill" }],
    });
    const t2 = await session.send("step 2");

    const parentEntriesBefore = await session.entries();
    const forked = await session.fork(t1.entryId, { newSessionId: "sess_fork_branch" });

    // Fork starts from t1 (not t2) and carries sticky snapshot.
    const forkedHistoryBefore = await forked.history();
    expect(forkedHistoryBefore.map((m) => m.content)).toEqual(["step 1", "echo: step 1"]);
    expect((await forked.snapshot()).activatedSkills.map((s) => s.name)).toEqual(["shared-skill"]);

    // Advance the fork independently and mutate its snapshot.
    await forked.send("alternate step 2");
    await forked.updateSnapshot({ activatedSkills: [{ name: "fork-only-skill" }] });

    // Parent DAG and snapshot are 100% unmutated.
    const parentEntriesAfter = await session.entries();
    expect(parentEntriesAfter).toEqual(parentEntriesBefore);
    expect((await session.history()).map((m) => m.content)).toEqual([
      "step 1",
      "echo: step 1",
      "step 2",
      "echo: step 2",
    ]);
    expect((await session.snapshot()).activatedSkills.map((s) => s.name)).toEqual(["shared-skill"]);
    expect(t2.entryId).not.toBe(t1.entryId);
  });

  it("compact() appends a blob-free compact_boundary with pinned state while keeping raw history lossless on disk", async () => {
    const store = makeInMemoryRunStore();
    const seenProjections: ChatSessionExecutorContext[] = [];

    const session = createDurableChatSession({
      sessionId: "sess_compact",
      store,
      staticSystemPrompt: "System prompt.",
      executor: async (ctx) => {
        seenProjections.push(ctx);
        if (seenProjections.length === 1) {
          return {
            output: "Inspected src/app.ts and found ticket tkt_0192abcdef345678.",
            toolCalls: [
              {
                toolCallId: "tc_read_1",
                toolName: "file-read",
                arguments: { path: "src/app.ts" },
                result: "ticket=tkt_0192abcdef345678",
              },
            ],
          };
        }
        return { output: "Post-compaction follow-up complete." };
      },
    });

    await session.send("Inspect src/app.ts");
    const rawBefore = await session.entries();
    const boundary = await session.compact();

    expect(boundary.kind).toBe("compact_boundary");
    expect(hasEmbeddedHistoryBlob(boundary)).toBe(false);
    expect(boundary.pinnedState?.touchedPaths).toEqual(["src/app.ts"]);
    expect(boundary.pinnedState?.pinnedIds).toEqual(["tkt_0192abcdef345678"]);
    expect(boundary.pinnedState?.goal).toContain("Inspect src/app.ts");

    // Raw prior entries remain lossless on disk!
    const allAfterCompact: readonly SessionEntry[] = await session.entries();
    expect(allAfterCompact.length).toBe(rawBefore.length + 1);
    expect(allAfterCompact.slice(0, rawBefore.length)).toEqual([...rawBefore]);

    // Next turn projects strictly from compact_boundary forward.
    await session.send("What was the ticket?");
    const postCtx = seenProjections[1]!;
    expect(postCtx.projection.activeBoundaryEntryId).toBe(boundary.entryId);
    expect(postCtx.sessionMessages).toHaveLength(2); // [compact_boundary user msg, current user turn]
    expect(String(postCtx.sessionMessages[0]!.content)).toContain("tkt_0192abcdef345678");
    expect(String(postCtx.sessionMessages[0]!.content)).toContain("src/app.ts");
  });

  it("integrates end-to-end via ReactiveAgent.chatSession() with .withDurableRuns({ dir }) and zero second DB", async () => {
    const dir = makeTempDir();
    const agent1 = await ReactiveAgents.create()
      .withName("durable-chat-e2e")
      .withTestScenario([
        { text: "Recorded favorite color blue." },
      ])
      .withDurableRuns({ dir })
      .build();

    const s1 = agent1.chatSession({
      sessionId: "sess_e2e_agent",
      staticSystemPrompt: "Remember user preferences.",
    });
    const r1 = await s1.send("My favorite color is blue.");
    expect(r1.reply).toContain("blue");
    expect(r1.groundedIds).toEqual([]);
    await agent1.dispose();

    // Only runs.db exists in dir (no second DB file).
    expect(readdirSync(dir).filter((f) => f.endsWith(".db"))).toEqual(["runs.db"]);

    // Simulated restart: brand-new agent instance against the same durable dir.
    const agent2 = await ReactiveAgents.create()
      .withName("durable-chat-e2e")
      .withTestScenario([
        { text: "Your favorite color is blue." },
      ])
      .withDurableRuns({ dir })
      .build();

    const s2 = agent2.chatSession({
      sessionId: "sess_e2e_agent",
      staticSystemPrompt: "Remember user preferences.",
    });
    const hydrated = await s2.resume({ hydrateOnly: true });
    expect(hydrated.entries).toHaveLength(2);
    const r2 = await s2.send("What is my favorite color?");
    expect(r2.projection.stableMessageCount).toBe(2);
    expect(r2.projection.kernelMessages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(JSON.stringify(r2.projection.kernelMessages)).not.toContain(HISTORY_BLOCK_MARKER);
    await agent2.dispose();
  });
});
