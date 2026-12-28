import { describe, it, expect } from "bun:test";
import { ReactiveAgents } from "@reactive-agents/runtime";
import { createAutonomic } from "../services/autonomics.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

type Step = { readonly type: string; readonly content: string };

type AutonomicGetPayload = {
  readonly bot?: {
    readonly id?: string;
    readonly name?: string;
    readonly configured?: boolean;
  };
};

/** Runs one scripted cortex-tool call through the real engine and returns the observations. */
async function observationsFor(args: Record<string, unknown>): Promise<readonly string[]> {
  const { deps, db, close } = makeTestCortexOpDeps();
  await createAutonomic(db, deps.gateway, { id: "alpha", name: "Alpha Bot" });
  const tool = makeCortexChatTool(deps, { posture: "auto" });
  const agent = await ReactiveAgents.create()
    .withName("flat-args")
    .withProvider("test")
    .withModel("test")
    .withTestScenario([
      { text: "go", toolCall: { name: "cortex", args } },
      { text: "FINAL ANSWER: done" },
    ] as never)
    .withTools({ tools: [tool as never], adaptive: false } as never)
    .withReasoning({ defaultStrategy: "reactive" })
    .withMaxIterations(4)
    .build();
  try {
    const r = await agent.run("get alpha");
    const steps = (r.metadata as { reasoningSteps?: readonly Step[] }).reasoningSteps ?? [];
    return steps.filter((s) => s.type === "observation").map((s) => s.content);
  } finally {
    await agent.dispose();
    close();
  }
}

describe("cortex tool: flat args are repaired, not refused (real engine)", () => {
  it("heals {op, botId} into input and the op succeeds", async () => {
    const obs = (await observationsFor({ op: "autonomic.get", botId: "alpha" })).join("\n");
    expect(obs).not.toContain("is missing");
    expect(obs).not.toContain("Invalid input");
    const payload = JSON.parse(obs) as AutonomicGetPayload;
    expect(payload.bot).toMatchObject({
      id: "alpha",
      name: "Alpha Bot",
      configured: true,
    });
  });

  it("leaves a well-formed {op, input} call working", async () => {
    const obs = (
      await observationsFor({ op: "autonomic.get", input: { botId: "alpha" } })
    ).join("\n");
    expect(obs).not.toContain("Invalid input");
    const payload = JSON.parse(obs) as AutonomicGetPayload;
    expect(payload.bot).toMatchObject({
      id: "alpha",
      name: "Alpha Bot",
      configured: true,
    });
  });

  it("still refuses a call missing the id entirely", async () => {
    const obs = (await observationsFor({ op: "autonomic.get" })).join("\n");
    expect(obs).toContain("botId");
  });
});
