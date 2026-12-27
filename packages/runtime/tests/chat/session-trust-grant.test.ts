import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import {
  TrustGrantStore,
  makeTrustGrantStore,
} from "@reactive-agents/core";
import { ReactiveAgents } from "../../src/builder.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ra-sess-grant-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1-1: session-scoped TrustGrant matching across chat turns", () => {
  it("Turn 2+ in same sessionId matches session TrustGrant without pausing; different sessionId still pauses", async () => {
    const dir = makeTempDir();
    let toolRuns = 0;
    const grantStore = await Effect.runPromise(makeTrustGrantStore());

    // Turn 1 created a session-scoped TrustGrant for sessionId "sess-1"
    await Effect.runPromise(
      grantStore.upsert({
        scope: "session",
        scopeOwnerId: "sess-1",
        target: "tool:demo-write",
        effectCeiling: "write",
      }),
    );

    const buildAgent = async () =>
      ReactiveAgents.create()
        .withName("sess-grant-agent")
        .withProvider("test")
        .withModel("test-model")
        .withReasoning()
        .withDurableRuns({ dir })
        .withTools({
          tools: [
            {
              definition: {
                name: "demo-write",
                description: "Demo write tool gated by approval",
                parameters: [
                  {
                    name: "value",
                    type: "string",
                    description: "Value to write",
                    required: true,
                  },
                ],
                returnType: "string",
                category: "custom",
                riskLevel: "medium",
                timeoutMs: 5000,
                requiresApproval: false,
                source: "function",
                effectOf: () => "write",
              },
              handler: () => {
                toolRuns += 1;
                return Effect.succeed("wrote-ok");
              },
            },
          ],
        })
        .withPolicy({
          tools: {
            posture: "require-approval",
            trustGrantStore: grantStore,
          },
        })
        .withApprovalPolicy({ mode: "detach" })
        .withLayers(Layer.succeed(TrustGrantStore, grantStore))
        .withTestScenario([
          { toolCall: { name: "demo-write", args: { value: "turn-2" } } },
          { text: "completed write" },
        ])
        .build();

    // Same sessionId ("sess-1"), fresh per-turn taskId -> must match grant and NOT pause
    const agent1 = await buildAgent();
    try {
      const s1 = agent1.session({ id: "sess-1" });
      const reply1 = await s1.chat("write again in sess-1", { useTools: true });
      expect(reply1.status).not.toBe("awaiting-approval");
      expect(toolRuns).toBe(1);
    } finally {
      await agent1.dispose();
    }

    // Different sessionId ("sess-2") -> must NOT match "sess-1" grant and MUST pause
    const agent2 = await buildAgent();
    try {
      const s2 = agent2.session({ id: "sess-2" });
      const reply2 = await s2.chat("write in sess-2", { useTools: true });
      expect(reply2.status).toBe("awaiting-approval");
      expect(reply2.pendingApproval?.toolName).toBe("demo-write");
      expect(toolRuns).toBe(1);
    } finally {
      await agent2.dispose();
    }

    // Streaming path (Cortex chat uses session.runStream) with same sessionId ("sess-1") -> matches grant
    const agent3 = await buildAgent();
    try {
      const s3 = agent3.session({ id: "sess-1" });
      let pending: unknown;
      for await (const ev of s3.runStream("stream write in sess-1", { density: "full" })) {
        if (ev._tag === "StreamCompleted") pending = ev.pendingApproval;
      }
      expect(pending).toBeUndefined();
      expect(toolRuns).toBe(2);
    } finally {
      await agent3.dispose();
    }
  });
});
