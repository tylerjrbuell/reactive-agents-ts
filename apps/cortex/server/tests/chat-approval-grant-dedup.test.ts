import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { TrustGrantStore, type TrustGrantApprovalPayload } from "@reactive-agents/core";
import { applySchema } from "../db/schema.js";
import { createChatSession } from "../db/chat-queries.js";
import { ChatApprovals, type ApprovableAgent, type ChatApprovalHost } from "../services/chat-approvals.js";
import { makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";

function makeMemoryDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("P1-1: ChatApprovals grant deduplication", () => {
  it("approve + grant writes exactly 1 row in cortex_trust_grants when both ChatApprovals and approveRun persist the grant", async () => {
    const db = makeMemoryDb();
    const store = makeSqliteTrustGrantStore(db);
    const sessionId = createChatSession(db, { name: "dedup-test", agentConfig: {} });
    const runId = "run-dedup-1";
    const forwardedGrants: TrustGrantApprovalPayload[] = [];

    const fakeAgent: ApprovableAgent = {
      approveRun: async (_id, opts) => {
        if (opts?.grant) {
          forwardedGrants.push(opts.grant);
          // Simulate kernel runner-resume-reentry persisting the forwarded grant to the same SQLite store
          await Effect.runPromise(
            store.upsert({
              scope: opts.grant.scope,
              scopeOwnerId: opts.grant.scopeOwnerId ?? "fallback-task-id",
              ...(opts.grant.workspaceRoot !== undefined
                ? { workspaceRoot: opts.grant.workspaceRoot }
                : {}),
              target: opts.grant.target,
              ...(opts.grant.effectCeiling !== undefined
                ? { effectCeiling: opts.grant.effectCeiling }
                : {}),
              ...(opts.grant.mcpTrustMode !== undefined
                ? { mcpTrustMode: opts.grant.mcpTrustMode }
                : {}),
            }),
          );
        }
        return {
          output: "approved and done",
          success: true,
          taskId: "task-1",
          agentId: "agent-1",
          metadata: {
            duration: 10,
            cost: 0,
            tokensUsed: 10,
            stepsCount: 1,
          },
        };
      },
      denyRun: async () => {
        throw new Error("not expected");
      },
      respondToInteraction: async () => {
        throw new Error("not expected");
      },
      resumeRun: async () => {
        throw new Error("not expected");
      },
    };

    const host: ChatApprovalHost = {
      acquireTurn: () => () => undefined,
      agentFor: async () => fakeAgent,
      agentIdFor: () => "agent-1",
      persistExchange: () => undefined,
      evict: async () => undefined,
    };

    const approvals = new ChatApprovals(db, host);
    approvals.holdIfPaused(sessionId, "run demo write", {
      pendingApproval: {
        runId,
        gateId: "gate-1",
        toolName: "demo-write",
        args: { value: "x" },
      },
    });

    const outcome = await approvals.resolve(sessionId, runId, "approved", undefined, {
      grant: {
        scope: "session",
        target: "tool:demo-write",
        effectCeiling: "write",
      },
    });

    expect(outcome.ok).toBe(true);
    expect(forwardedGrants).toHaveLength(1);
    expect(forwardedGrants[0]?.scopeOwnerId).toBe(sessionId);

    const rows = db
      .prepare(`SELECT id, scope, scope_owner_id, workspace_root, target FROM cortex_trust_grants`)
      .all() as Array<{
      id: string;
      scope: string;
      scope_owner_id: string;
      workspace_root: string;
      target: string;
    }>;

    expect(rows).toHaveLength(1);
    expect(rows[0]?.scope).toBe("session");
    expect(rows[0]?.scope_owner_id).toBe(sessionId);
    expect(rows[0]?.workspace_root).toBe("");
    expect(rows[0]?.target).toBe("tool:demo-write");

    // Ensure TrustGrantStore service tag import is used to verify type compatibility
    expect(TrustGrantStore).toBeDefined();
    db.close();
  });
});
