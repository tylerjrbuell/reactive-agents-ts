import { describe, expect, it } from "bun:test";
import { chatConfigFromLaunch, runToChatSession, seedTurnsOf } from "./run-to-chat-session.js";
import { chatConfigFromRunStarted, chatConfigNotice, runStartedConfigOf } from "./run-chat-config.js";

// The run-started config of an external run (`rax serve` through the Cortex reporter): no launch snapshot.
const startedConfig = {
  mechanisms: { memory: false, reactiveIntelligence: true },
  builder: { provider: "ollama", model: "ornith:latest", maxIterations: 10, memoryTier: "1", tools: { builtins: 1, metaTools: ["recall", "staticBriefInfo"] } },
};

const launch = {
  prompt: "Summarize the release notes",
  agentName: "release-bot",
  variables: [{ name: "x" }],
  variableValues: { x: 1 },
  provider: "ollama",
  model: "qwen3:14b",
  strategy: "plan-execute-reflect",
  maxIterations: 12,
  tools: ["web-search"],
  workspace: "/tmp/ws",
  terminalTools: true,
  rawConfig: { reasoning: { maxIterations: 12 } },
};

describe("runToChatSession", () => {
  it("opens the chat session that started the run instead of forking it", () => {
    expect(runToChatSession({ runId: "r1", title: "t", chatSessionId: "s9", launchParams: launch })).toEqual({ kind: "open", sessionId: "s9" });
  });

  it("creates a session with the run's recorded config, its id and the seeded exchange", () => {
    const plan = runToChatSession({
      runId: "r1",
      title: "Release notes",
      answer: "Here is the summary.",
      provider: "anthropic",
      model: "claude",
      launchParams: launch,
    });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.configRecorded).toBe(true);
    const b = plan.body;
    expect(b.name).toBe("Release notes");
    expect(b.runId).toBe("r1");
    // The snapshot wins over the reported provider/model, and carries the rest of the config.
    expect(b.provider).toBe("ollama");
    expect(b.model).toBe("qwen3:14b");
    expect(b.strategy).toBe("plan-execute-reflect");
    expect(b.maxIterations).toBe(12);
    expect(b.tools).toEqual(["web-search"]);
    expect(b.workspace).toBe("/tmp/ws");
    expect(b.terminalTools).toBe(true);
    expect(b.rawConfig).toEqual({ reasoning: { maxIterations: 12 } });
    // Launch-only inputs never reach the chat body.
    for (const k of ["prompt", "agentName", "variables", "variableValues"]) expect(k in b).toBe(false);
    // The prompt is the seeded user turn.
    expect(b.seedTurns).toEqual([
      { role: "user", content: "Summarize the release notes" },
      { role: "assistant", content: "Here is the summary." },
    ]);
  });

  it("prefers the recorded task (AgentStarted.task) over the launch prompt", () => {
    const plan = runToChatSession({ runId: "r1", title: "t", task: "Actual task", answer: "A", launchParams: launch });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.seedTurns?.[0]).toEqual({ role: "user", content: "Actual task" });
  });

  it("without a snapshot uses the provider and model the run reported, and says so", () => {
    const plan = runToChatSession({ runId: "r2", title: "t", task: "Q", answer: "A", provider: "ollama", model: "llama3.2:3b" }, { provider: "anthropic", model: "claude" });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.configRecorded).toBe(false);
    expect(plan.body.provider).toBe("ollama");
    expect(plan.body.model).toBe("llama3.2:3b");
  });

  it("falls back to the chat defaults as a pair when nothing was recorded", () => {
    const plan = runToChatSession({ runId: "r3", title: "t" }, { provider: "anthropic", model: "claude" });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.provider).toBe("anthropic");
    expect(plan.body.model).toBe("claude");
    expect(plan.body.seedTurns).toBeUndefined();
  });

  it("never mixes a snapshot provider with a reported model", () => {
    const plan = runToChatSession({ runId: "r4", title: "t", provider: "anthropic", model: "claude", launchParams: { prompt: "p", provider: "ollama" } });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.provider).toBe("ollama");
    expect(plan.body.model).toBeUndefined();
  });

  it("clips a long title for the session name", () => {
    const plan = runToChatSession({ runId: "r5", title: "x".repeat(100) });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.name.length).toBe(60);
  });
});

describe("runToChatSession for a saved agent's run", () => {
  const savedAgent = { agentId: "agent-tg", name: "Telegram agent" };

  it("binds the chat to the agent: the body names the agent and carries no projected config", () => {
    const plan = runToChatSession({
      runId: "r1",
      title: "Telegram agent",
      answer: "Done.",
      provider: "anthropic",
      model: "claude",
      launchParams: launch,
      savedAgent,
    });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.configRecorded).toBe(true);
    expect(plan.body).toEqual({
      name: "Telegram agent",
      runId: "r1",
      agentId: "agent-tg",
      seedTurns: [{ role: "user", content: "Summarize the release notes" }, { role: "assistant", content: "Done." }],
    });
  });

  it("does not let chat defaults or the run's reported model replace the agent's own provider", () => {
    const plan = runToChatSession({ runId: "r1", title: "t", provider: "anthropic", savedAgent }, { provider: "ollama", model: "m" });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.provider).toBeUndefined();
    expect(plan.body.model).toBeUndefined();
  });

  it("an ad-hoc run (no saved agent) keeps the recorded launch config path", () => {
    const plan = runToChatSession({ runId: "r1", title: "t", launchParams: launch });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.agentId).toBeUndefined();
    expect(plan.body.provider).toBe("ollama");
  });
});

describe("runToChatSession for an externally reported run (run-started config only)", () => {
  it("inherits provider, model, max iterations and strategy from run-started config, ignoring chat defaults", () => {
    const plan = runToChatSession(
      { runId: "r9", title: "t", task: "Q", answer: "A", startedConfig, strategy: "reactive" },
      { provider: "anthropic", model: "claude" },
    );
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.provider).toBe("ollama");
    expect(plan.body.model).toBe("ornith:latest");
    expect(plan.body.maxIterations).toBe(10);
    expect(plan.body.strategy).toBe("reactive");
    expect(plan.report.source).toBe("run-started");
    expect(plan.report.inherited).toEqual(["provider", "model", "maxIterations", "strategy"]);
    expect(plan.report.defaulted.map((d) => d.field)).toContain("tools");
    expect(plan.report.defaulted.map((d) => d.field)).toContain("memory");
  });

  it("a Cortex-started run (launch snapshot) reports nothing as defaulted", () => {
    const plan = runToChatSession({ runId: "r1", title: "t", launchParams: launch, startedConfig });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.body.model).toBe("qwen3:14b");
    expect(plan.report.source).toBe("snapshot");
    expect(plan.report.defaulted).toEqual([]);
    expect(chatConfigNotice(plan.report)).toEqual({ title: "Chat opened with this run's config" });
  });

  it("falls back to defaults when neither a snapshot nor a run-started config names a provider, and says so", () => {
    const plan = runToChatSession({ runId: "r3", title: "t" }, { provider: "anthropic", model: "claude" });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.report.source).toBe("defaults");
    expect(plan.report.defaulted.map((d) => d.field)).toContain("provider and model");
  });
});

describe("chatConfigNotice", () => {
  it("lists kept and defaulted field names only, short, with no explanations", () => {
    const plan = runToChatSession({ runId: "r9", title: "t", startedConfig });
    if (plan.kind !== "create") throw new Error("expected create");
    const n = chatConfigNotice(plan.report);
    expect(n.title).toBe("Chat opened from this run");
    expect(n.message).toBe("Kept: provider, model, iterations. Defaults: tools, memory, persona, prompt, guardrails, MCP, workspace.");
    expect(n.message).not.toContain("(");
    expect(n.message?.length).toBeLessThan(120);
  });
  it("keeps the per-field reasons on the report", () => {
    const plan = runToChatSession({ runId: "r9", title: "t", startedConfig });
    if (plan.kind !== "create") throw new Error("expected create");
    expect(plan.report.defaulted.find((d) => d.field === "tools")?.reason).toContain("count of built-in tools");
  });
});

describe("runStartedConfigOf / chatConfigFromRunStarted", () => {
  it("reads config off the first AgentStarted event", () => {
    expect(runStartedConfigOf([{ type: "X", payload: {} }, { type: "AgentStarted", payload: { config: startedConfig } }])).toEqual(startedConfig);
    expect(runStartedConfigOf([{ type: "AgentStarted", payload: { task: "t" } }])).toBeUndefined();
  });
  it("maps nothing from a record without builder", () => {
    expect(chatConfigFromRunStarted({ mechanisms: {} }).config).toEqual({});
  });
});

describe("seedTurnsOf", () => {
  it("seeds nothing without an answer", () => {
    expect(seedTurnsOf("Q", "")).toEqual([]);
    expect(seedTurnsOf("Q", undefined)).toEqual([]);
  });
  it("seeds the answer alone when the task is unknown", () => {
    expect(seedTurnsOf(undefined, "A")).toEqual([{ role: "assistant", content: "A" }]);
  });
});

describe("chatConfigFromLaunch", () => {
  it("drops run-only keys and empty values", () => {
    expect(chatConfigFromLaunch({ prompt: "p", provider: "x", model: null, strategy: undefined })).toEqual({ provider: "x" });
  });
});
