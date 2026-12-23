import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import { ToolApprovalGate } from "../src/governance/tool-approval-gate.js";
import { ToolPolicyGate, makeToolPolicyGate } from "../src/governance/tool-policy-gate.js";
import type { ToolDefinition } from "../src/types.js";

const def = (name: string, overrides: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `test tool ${name}`,
  parameters: [],
  riskLevel: "high",
  timeoutMs: 5_000,
  requiresApproval: true,
  source: "function",
  effectOf: () => "write",
  ...overrides,
});

/** Run each tool once; returns how many ToolApprovalGate prompts each triggered. */
const run = (
  config: Parameters<typeof makeToolPolicyGate>[0] | undefined,
  tools: ReadonlyArray<string>,
) => {
  let prompts = 0;
  const approval = Layer.succeed(ToolApprovalGate, {
    authorize: () => {
      prompts += 1;
      return Effect.succeed({ approved: true });
    },
  });
  const base = Layer.provideMerge(ToolServiceLive.pipe(Layer.provide(EventBusLive)), approval);
  const layer =
    config === undefined
      ? base
      : Layer.provideMerge(base, Layer.effect(ToolPolicyGate, makeToolPolicyGate(config)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* ToolService;
      for (const t of tools) yield* svc.register(def(t), () => Effect.succeed("ran"));
      const out: Record<string, number> = {};
      for (const t of tools) {
        const before = prompts;
        const r = yield* svc.execute({ toolName: t, arguments: {}, agentId: "a", sessionId: "s" });
        expect(r.success).toBe(true);
        out[t] = prompts - before;
      }
      return out;
    }).pipe(Effect.provide(layer)) as Effect.Effect<Record<string, number>, unknown, never>,
  );
};

describe("explicit policy allow lifts definition requiresApproval (ToolService.execute)", () => {
  test("edits-only posture: file-edit runs with no prompt, shell-execute still prompts", async () => {
    const prompts = await run({ posture: "edits-only" }, ["file-edit", "shell-execute"]);
    expect(prompts["file-edit"]).toBe(0);
    expect(prompts["shell-execute"]).toBe(1);
  });

  test("glob and exact allow lift; defaultAction allow does not", async () => {
    const lifted = await run({ rules: { "fs-*": { action: "allow" }, exact: {} } }, ["fs-write", "exact"]);
    expect(lifted["fs-write"]).toBe(0);
    expect(lifted["exact"]).toBe(0);
    const fallthrough = await run({ defaultAction: "allow" }, ["other"]);
    expect(fallthrough["other"]).toBe(1);
  });

  test("no ToolPolicyGate: requiresApproval tool still hits ToolApprovalGate", async () => {
    const prompts = await run(undefined, ["file-edit"]);
    expect(prompts["file-edit"]).toBe(1);
  });
});
