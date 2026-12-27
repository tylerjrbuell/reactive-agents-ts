import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import type { Task } from "@reactive-agents/core";
import { ReactiveAgentBuilder } from "../src/builder.js";
import {
  prepareReasoningToolSchemas,
  type ToolSchema,
} from "../src/engine/phases/agent-loop/setup/tool-schemas.js";
import {
  defaultReactiveAgentsConfig,
  type ReactiveAgentsConfig,
} from "../src/types.js";

const schema = (name: string): ToolSchema => ({
  name,
  description: `${name} tool`,
  parameters: [],
});

const task = { input: "delegate research across sub-agents" } as Task;

const runPrepare = (
  config: ReactiveAgentsConfig,
  schemas: ToolSchema[],
  overrides: Partial<Parameters<typeof prepareReasoningToolSchemas>[0]> = {},
) =>
  Effect.runPromise(
    prepareReasoningToolSchemas({
      config,
      task,
      availableToolSchemas: schemas,
      availableToolNames: schemas.map((s) => s.name),
      effectiveAllowedTools: [],
      effectiveFocusedTools: [],
      effectiveRequiredTools: undefined,
      classifiedRelevantTools: undefined,
      resolvedCalibration: undefined,
      obs: null,
      isNormal: false,
      ...overrides,
    }),
  );

describe("prepareReasoningToolSchemas — focusedTools preserves dynamic sub-agent delegation tools", () => {
  const registeredWithDelegation = [
    schema("file-read"),
    schema("web-search"),
    schema("spawn-agent"),
    schema("spawn-agents"),
    schema("manage-agents"),
  ];

  it("preserves spawn-agent, spawn-agents, and manage-agents when effectiveFocusedTools is non-empty", async () => {
    const config = defaultReactiveAgentsConfig("test-agent", {
      builtins: ["file-read", "web-search"],
      focusedTools: ["file-read"],
    });

    const prepared = await runPrepare(config, registeredWithDelegation, {
      effectiveFocusedTools: ["file-read"],
    });

    expect(prepared.availableToolNames).toContain("file-read");
    expect(prepared.availableToolNames).toContain("spawn-agent");
    expect(prepared.availableToolNames).toContain("spawn-agents");
    expect(prepared.availableToolNames).toContain("manage-agents");
    expect(prepared.availableToolNames).not.toContain("web-search");
    expect(prepared.availableToolSchemas.map((s) => s.name)).toEqual(
      prepared.availableToolNames,
    );
  });

  it("still respects allowedTools when delegation tools are omitted from the allowlist", async () => {
    const config = defaultReactiveAgentsConfig("test-agent", {
      builtins: ["file-read"],
      allowedTools: ["file-read"],
      focusedTools: ["file-read"],
    });

    const prepared = await runPrepare(config, registeredWithDelegation, {
      effectiveAllowedTools: ["file-read"],
      effectiveFocusedTools: ["file-read"],
    });

    expect(prepared.availableToolNames).toEqual(["file-read"]);
    expect(prepared.availableToolNames).not.toContain("spawn-agent");
    expect(prepared.availableToolNames).not.toContain("spawn-agents");
    expect(prepared.availableToolNames).not.toContain("manage-agents");
  });

  it("preserves only the delegation tools that passed allowListRestricted", async () => {
    const config = defaultReactiveAgentsConfig("test-agent", {
      builtins: ["file-read"],
      allowedTools: ["file-read", "spawn-agent"],
      focusedTools: ["file-read"],
    });

    const prepared = await runPrepare(config, registeredWithDelegation, {
      effectiveAllowedTools: ["file-read", "spawn-agent"],
      effectiveFocusedTools: ["file-read"],
    });

    expect(prepared.availableToolNames).toContain("file-read");
    expect(prepared.availableToolNames).toContain("spawn-agent");
    expect(prepared.availableToolNames).not.toContain("spawn-agents");
    expect(prepared.availableToolNames).not.toContain("manage-agents");
  });

  it("still excludes forbiddenTools even for dynamic sub-agent delegation tools", async () => {
    const config = defaultReactiveAgentsConfig("test-agent", {
      builtins: ["file-read"],
      focusedTools: ["file-read"],
      forbiddenTools: ["spawn-agent", "manage-agents"],
    });

    const prepared = await runPrepare(config, registeredWithDelegation, {
      effectiveFocusedTools: ["file-read"],
    });

    expect(prepared.availableToolNames).toContain("file-read");
    expect(prepared.availableToolNames).toContain("spawn-agents");
    expect(prepared.availableToolNames).not.toContain("spawn-agent");
    expect(prepared.availableToolNames).not.toContain("manage-agents");
  });
});

describe("SDK integration — withTools({ focusedTools }) with auto posture / dynamicSubAgents", () => {
  it("keeps spawn-agent, spawn-agents, and manage-agents visible on Turn 0 under auto posture", async () => {
    const turn0Visible: string[][] = [];

    const agent = await new ReactiveAgentBuilder()
      .withName("focused-auto-delegation")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: done" }])
      .withTools({
        builtins: ["file-read"],
        focusedTools: ["file-read"],
      })
      .withPolicy({ tools: { posture: "auto" } })
      .withReasoning()
      .withMaxIterations(4)
      .build();

    const unsubscribe = await agent.subscribe((event) => {
      if (event._tag === "ToolSurfaceResolvedEmitted" && event.iteration === 0) {
        turn0Visible.push([...event.visible]);
      }
    });

    try {
      const result = await agent.run("Do a quick check");
      expect(result.success).toBe(true);
      expect(turn0Visible.length).toBeGreaterThan(0);
      const visible = turn0Visible[0]!;
      expect(visible).toContain("file-read");
      expect(visible).toContain("spawn-agent");
      expect(visible).toContain("spawn-agents");
      expect(visible).toContain("manage-agents");
    } finally {
      unsubscribe();
      await agent.dispose();
    }
  });

  it("keeps spawn-agent, spawn-agents, and manage-agents visible on Turn 0 with withDynamicSubAgents()", async () => {
    const turn0Visible: string[][] = [];

    const agent = await new ReactiveAgentBuilder()
      .withName("focused-explicit-delegation")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: done" }])
      .withTools({
        builtins: ["file-read"],
        focusedTools: ["file-read"],
      })
      .withDynamicSubAgents()
      .withReasoning()
      .withMaxIterations(4)
      .build();

    const unsubscribe = await agent.subscribe((event) => {
      if (event._tag === "ToolSurfaceResolvedEmitted" && event.iteration === 0) {
        turn0Visible.push([...event.visible]);
      }
    });

    try {
      const result = await agent.run("Do a quick check");
      expect(result.success).toBe(true);
      expect(turn0Visible.length).toBeGreaterThan(0);
      const visible = turn0Visible[0]!;
      expect(visible).toContain("file-read");
      expect(visible).toContain("spawn-agent");
      expect(visible).toContain("spawn-agents");
      expect(visible).toContain("manage-agents");
    } finally {
      unsubscribe();
      await agent.dispose();
    }
  });
});
