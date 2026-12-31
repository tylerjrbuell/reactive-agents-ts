// Run: bun test packages/runtime/tests/subagent/model-and-tool-policy.test.ts --timeout 30000
//
// `.withDynamicSubAgents({ model, allowedModels, tools: { allow, deny } })`:
//   - config: the keys parse, round-trip through the builder and map to a call
//   - tool policy: deny wins, allow narrows, the parent LLM's per-spawn tools only narrow
//   - model: refused outside `allowedModels` (no throw, no child), default `model` used
//   - delegation: a child is never told about spawn tools it was not registered
//     (issue #302: required-but-unregistered tool failed as "Tool not found")
// Unset policy changes nothing: pinned by the no-policy cases.
import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import type { SubAgentResult } from "@reactive-agents/tools";
import { AgentConfigSchema, agentConfigToBuilder } from "../../src/agent-config.js";
import { agentConfigToBuilderCalls } from "../../src/builder/config-calls.js";
import { ReactiveAgents } from "../../src/builder.js";
import { makeSpawnHandlers } from "../../src/builder/build-effect/spawn-handlers.js";
import {
  checkRequestedTools,
  dropUnregisteredDelegation,
  policyChildAllowed,
  toolPolicyGate,
} from "../../src/builder/build-effect/sub-agent-delegation-policy.js";

const decode = (input: unknown) =>
  Schema.decodeUnknownSync(AgentConfigSchema)(input, { errors: "all", onExcessProperty: "error" });

describe("config", () => {
  const dyn = {
    maxIterations: 3,
    maxConcurrentBackground: 4,
    model: "small-model",
    allowedModels: ["small-model", "big-model"],
    tools: { allow: ["web-search", "file-read"], deny: ["file-write"] },
  };

  it("agent-file dynamicSubAgents accepts model, allowedModels and tools", () => {
    const cfg = decode({ name: "p", provider: "test", dynamicSubAgents: dyn });
    expect(cfg.dynamicSubAgents?.model).toBe("small-model");
    expect(cfg.dynamicSubAgents?.tools?.deny).toEqual(["file-write"]);
  });

  it("maps to .withDynamicSubAgents(...) with the same keys", () => {
    const call = agentConfigToBuilderCalls(decode({ name: "p", provider: "test", dynamicSubAgents: dyn })).find(
      (c) => c.method === "withDynamicSubAgents",
    );
    expect(call?.args[0]).toEqual(dyn);
  });

  it("builder round-trips the keys through toConfig()", async () => {
    const out = (await agentConfigToBuilder(decode({ name: "p", provider: "test", dynamicSubAgents: dyn }))).toConfig();
    expect(out.dynamicSubAgents).toEqual(dyn);
    expect(() => decode(out)).not.toThrow();
  });

  it("an unset policy leaves the config as before", () => {
    const out = ReactiveAgents.create().withName("p").withProvider("test").withDynamicSubAgents({ maxIterations: 2 }).toConfig();
    expect(out.dynamicSubAgents).toEqual({ maxIterations: 2 });
  });
});

describe("tool policy", () => {
  it("no policy (or an empty one) restricts nothing", () => {
    expect(toolPolicyGate(undefined)).toBeUndefined();
    expect(toolPolicyGate({})).toBeUndefined();
    expect(toolPolicyGate({ deny: [] })).toBeUndefined();
  });

  it("deny wins over allow", () => {
    const gate = toolPolicyGate({ allow: ["web-search", "file-write"], deny: ["file-write"] });
    expect(gate?.("web-search")).toBe(true);
    expect(gate?.("file-write")).toBe(false);
  });

  it("allow narrows; an empty allow allows no tools; meta-tools always pass", () => {
    const gate = toolPolicyGate({ allow: ["web-search"] });
    expect(gate?.("file-read")).toBe(false);
    expect(gate?.("final-answer")).toBe(true);
    expect(toolPolicyGate({ allow: [] })?.("web-search")).toBe(false);
    expect(toolPolicyGate({ deny: ["final-answer"] })?.("final-answer")).toBe(true);
  });

  it("toolset aliases expand like builtins (deny 'web' removes web-search)", () => {
    const gate = toolPolicyGate({ deny: ["web"] });
    expect(gate?.("web-search")).toBe(false);
  });

  it("the parent LLM's per-spawn tools only narrow: denied names are dropped and reported", () => {
    const gate = toolPolicyGate({ allow: ["web-search"], deny: ["file-write"] });
    const check = checkRequestedTools(["web-search", "file-write", "shell-execute"], gate);
    expect(check.granted).toEqual(["web-search"]);
    expect(check.allUnavailable).toBe(false);
    expect(check.note).toContain("file-write");
    expect(check.note).toContain("shell-execute");
  });

  it("every requested tool refused: allUnavailable with a note", () => {
    const check = checkRequestedTools(["file-write"], toolPolicyGate({ deny: ["file-write"] }));
    expect(check.allUnavailable).toBe(true);
    expect(check.note).toContain("not started");
  });

  it("no gate: requested tools pass through untouched", () => {
    expect(checkRequestedTools(["a", "b"], undefined)).toEqual({ granted: ["a", "b"], allUnavailable: false });
  });

  it("no tools named: the policy narrows what the child would inherit", () => {
    const gate = toolPolicyGate({ deny: ["file-write"] });
    if (gate === undefined) throw new Error("gate expected");
    expect(policyChildAllowed(["web-search", "file-write"], ["x"], gate)).toEqual(["web-search"]);
    // no baseline list: the registrable (proxied + spawn) tools are all it has
    expect(policyChildAllowed(undefined, ["mcp/a", "spawn-agent"], gate)).toEqual(["mcp/a", "spawn-agent"]);
    expect(policyChildAllowed(["file-write"], [], gate)).toEqual([]);
  });
});

describe("delegation the child was not given (#302)", () => {
  it("drops spawn tools that are not registered and tells the parent", () => {
    const out = dropUnregisteredDelegation(["web-search", "spawn-agent"], []);
    expect(out.tools).toEqual(["web-search"]);
    expect(out.note).toContain("spawn-agent");
    expect(out.note).toContain("cannot spawn");
  });

  it("keeps a spawn tool that is registered for the child", () => {
    expect(dropUnregisteredDelegation(["spawn-agent"], ["spawn-agent", "spawn-agents"])).toEqual({
      tools: ["spawn-agent"],
    });
  });

  it("no delegation requested: unchanged, no note", () => {
    expect(dropUnregisteredDelegation(["web-search"], [])).toEqual({ tools: ["web-search"] });
  });
});

describe("spawn handlers: model", () => {
  const ok = (name: string, task: string): SubAgentResult => ({
    subAgentName: name,
    success: true,
    summary: task,
    tokensUsed: 0,
  });
  const seen: Array<{ name: string; model?: string }> = [];
  const handlers = (allowedModels?: readonly string[]) =>
    makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        seen.push({ name: a.name, model: a.model });
        return Effect.succeed(ok(a.name, a.task));
      },
      ...(allowedModels !== undefined ? { allowedModels } : {}),
    });

  it("a model outside allowedModels is refused as a failed result, no child starts", async () => {
    seen.length = 0;
    const r = (await Effect.runPromise(
      handlers(["small"]).spawnHandler({ task: "t", name: "a", model: "huge" }),
    )) as SubAgentResult;
    expect(r.success).toBe(false);
    expect(r.summary).toContain("huge");
    expect(r.summary).toContain("small");
    expect(seen).toEqual([]);
  });

  it("an allowed model reaches the child; no model asked passes none", async () => {
    seen.length = 0;
    await Effect.runPromise(handlers(["small"]).spawnHandler({ task: "t", name: "a", model: "small" }));
    await Effect.runPromise(handlers(["small"]).spawnHandler({ task: "t", name: "b" }));
    expect(seen).toEqual([
      { name: "a", model: "small" },
      { name: "b", model: undefined },
    ]);
  });

  it("no allowedModels: a model argument is refused (the LLM cannot choose)", async () => {
    seen.length = 0;
    const r = (await Effect.runPromise(handlers().spawnHandler({ task: "t", name: "a", model: "small" }))) as SubAgentResult;
    expect(r.success).toBe(false);
    expect(seen).toEqual([]);
    await Effect.runPromise(handlers().spawnHandler({ task: "t", name: "b" }));
    expect(seen).toEqual([{ name: "b", model: undefined }]);
  });

  it("spawn-agents refuses the bad task only; the others run", async () => {
    seen.length = 0;
    const out = (await Effect.runPromise(
      handlers(["small"]).spawnAgentsHandler({
        tasks: [
          { task: "one", name: "ok-one", model: "small" },
          { task: "two", name: "bad-two", model: "huge" },
          { task: "three", name: "ok-three" },
        ],
      }),
    )) as { results: SubAgentResult[]; summary: { total: number; succeeded: number; failed: number } };
    expect(out.summary).toEqual({ total: 3, succeeded: 2, failed: 1 });
    expect(out.results.find((r) => r.subAgentName === "bad-two")?.summary).toContain("huge");
    expect(seen.map((s) => s.name).sort()).toEqual(["ok-one", "ok-three"]);
  });
});

describe("live spawn path (test provider)", () => {
  const run = async (
    dyn: Parameters<ReturnType<typeof ReactiveAgents.create>["withDynamicSubAgents"]>[0],
    spawnArgs: Record<string, unknown>,
  ) => {
    const started: Array<{ model?: string; child: boolean }> = [];
    const results: string[] = [];
    const parent = await ReactiveAgents.create()
      .withName("policy-parent")
      .withProvider("test")
      .withModel("parent-model")
      .withDynamicSubAgents({ maxIterations: 2, ...dyn })
      .withTools()
      .withTestScenario([
        { match: "POLICY_TRIGGER", toolCall: { name: "spawn-agent", args: { task: "do child work", name: "kid", ...spawnArgs } } },
        { text: "Done." },
      ])
      .build();
    await parent.subscribe((e: AgentEvent) => {
      const ev = e as AgentEvent & { parentAgentId?: string; model?: string; result?: unknown; toolName?: string };
      if (ev._tag === "AgentStarted") started.push({ model: ev.model, child: ev.parentAgentId !== undefined });
      if (ev._tag === "ToolCallCompleted" && ev.toolName === "spawn-agent") results.push(String((ev as { error?: string }).error ?? ""));
    });
    const result = await parent.run("POLICY_TRIGGER: delegate once.");
    await parent.dispose();
    // What the parent's model read back from the spawn call: tool error or result.
    const steps = (result.metadata as { reasoningSteps?: Array<{ type?: string; content?: string }> }).reasoningSteps ?? [];
    results.push(...steps.filter((s) => s.type === "observation").map((s) => String(s.content)));
    return { started, results };
  };

  it("no policy: the child runs on the parent's model (unchanged)", async () => {
    const { started } = await run({}, {});
    expect(started.filter((s) => s.child).map((s) => s.model)).toEqual(["parent-model"]);
  }, 30_000);

  it("configured default model is used for the child", async () => {
    const { started } = await run({ model: "child-default" }, {});
    expect(started.filter((s) => s.child).map((s) => s.model)).toEqual(["child-default"]);
  }, 30_000);

  it("an allowed per-spawn model beats the default; a disallowed one starts no child and the parent is told", async () => {
    const good = await run({ model: "child-default", allowedModels: ["pick-me"] }, { model: "pick-me" });
    expect(good.started.filter((s) => s.child).map((s) => s.model)).toEqual(["pick-me"]);

    const bad = await run({ allowedModels: ["pick-me"] }, { model: "other" });
    expect(bad.started.filter((s) => s.child)).toEqual([]);
    // The tool layer's enum check answers first; either way the parent's model is told.
    expect(bad.results.join(" ")).toContain("pick-me");
  }, 60_000);

  it("a spawn whose every requested tool is denied starts no child and says why", async () => {
    const { started, results } = await run({ tools: { deny: ["web-search"] } }, { tools: ["web-search"] });
    expect(started.filter((s) => s.child)).toEqual([]);
    expect(results.join(" ")).toContain("web-search");
  }, 30_000);
});
