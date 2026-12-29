// Run: bun run repo test apps/cortex/server/tests/lab-save-posture.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { getGatewayAgent } from "../db/queries.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { getCortexOp } from "../ops/registry.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture() {
  const f = makeTestCortexOpDeps();
  cleanups.push(f.close);
  return f;
}

describe("lab.save toolPosture validation", () => {
  it("accepts all canonical ToolPosture values plus legacy explicit and omitted config", async () => {
    const { deps } = fixture();
    const labSave = getCortexOp("lab.save")!;

    for (const posture of [
      "read-only",
      "require-approval",
      "edits-only",
      "auto",
      "answer-for-me",
      "explicit",
    ] as const) {
      const res = (await Effect.runPromise(
        labSave.run(deps, { name: `Lab ${posture}`, config: { toolPosture: posture } }),
      )) as { ok: boolean; action: string; agentId: string };
      expect(res.ok).toBe(true);
      expect(res.action).toBe("created");
      const saved = getGatewayAgent(deps.db, res.agentId);
      expect(saved).not.toBeNull();
      expect(JSON.parse(saved!.config).toolPosture).toBe(posture);
    }

    const noConfig = (await Effect.runPromise(
      labSave.run(deps, { name: "No Config" }),
    )) as { ok: boolean; agentId: string };
    expect(noConfig.ok).toBe(true);
    expect(getGatewayAgent(deps.db, noConfig.agentId)).not.toBeNull();
  });

  it("rejects invalid toolPosture values before persisting on create and update", async () => {
    const { deps } = fixture();
    const labSave = getCortexOp("lab.save")!;

    for (const bogus of ["bogus-posture", "", null, 123, "readonly", "full-access"]) {
      const err = await Effect.runPromise(
        Effect.flip(labSave.run(deps, { name: "Bad Posture", config: { toolPosture: bogus } })),
      );
      expect(err._tag).toBe("CortexOpError");
      expect(err.code).toBe("invalid-params");
      expect(err.message).toContain("config.toolPosture");
      expect(err.message).toContain("read-only");
    }

    // Create a valid saved agent, then attempt to update it with an invalid toolPosture.
    const created = (await Effect.runPromise(
      labSave.run(deps, { name: "Valid Lab", config: { toolPosture: "auto" } }),
    )) as { agentId: string };
    const updateErr = await Effect.runPromise(
      Effect.flip(
        labSave.run(deps, {
          agentId: created.agentId,
          name: "Valid Lab",
          config: { toolPosture: "super-admin" },
        }),
      ),
    );
    expect(updateErr._tag).toBe("CortexOpError");
    expect(updateErr.code).toBe("invalid-params");
    // Original persisted posture must remain intact.
    const row = getGatewayAgent(deps.db, created.agentId);
    expect(JSON.parse(row!.config).toolPosture).toBe("auto");
  });

  it("rejects invalid toolPosture on cortex tool offer: true before creating an Offer card", async () => {
    const { deps } = fixture();
    const tool = makeCortexChatTool(deps, { posture: "auto" });

    const err = await Effect.runPromise(
      Effect.flip(
        tool.handler({
          op: "lab.save",
          offer: true,
          input: { name: "Offer Bad Posture", config: { toolPosture: "invalid-mode" } },
        }),
      ),
    );
    expect(err._tag).toBe("ToolExecutionError");
    expect(err.message).toContain("config.toolPosture");
  });
});
