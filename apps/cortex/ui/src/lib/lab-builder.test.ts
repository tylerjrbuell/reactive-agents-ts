import { describe, expect, test } from "bun:test";
import {
  adHocPrimaryDisabled,
  adHocPrimaryTitle,
  builderConfigFromAgent,
  builderDefaults,
  exampleBuilderConfig,
  builderConfigFromImport,
  launchSummaryOf,
  prefillFromSnapshot,
  relativeTime,
  type BuilderAgentConfig,
} from "./lab-builder.js";

const defaults = (): BuilderAgentConfig => builderDefaults({ defaultProvider: "ollama", defaultModel: "qwen3:14b" });

describe("builderDefaults", () => {
  test("takes provider and model from settings", () => {
    expect(defaults()).toMatchObject({ provider: "ollama", model: "qwen3:14b" });
  });

  test("inherits the saved default tool posture (the builder no longer starts as Explicit)", () => {
    const cfg = builderDefaults({ defaultProvider: "ollama", defaultModel: "", defaultToolPosture: "answer-for-me" });
    expect(cfg.toolPosture).toBe("answer-for-me");
    expect(defaults().toolPosture).toBeUndefined();
  });
});

describe("ad-hoc launch button", () => {
  const s = { busy: false, prompt: "do it", name: "agent" } as const;
  test("disabled while busy", () => {
    expect(adHocPrimaryDisabled({ ...s, action: "run", busy: true })).toBe(true);
  });
  test("each action needs its inputs", () => {
    expect(adHocPrimaryDisabled({ ...s, action: "run", prompt: " " })).toBe(true);
    expect(adHocPrimaryDisabled({ ...s, action: "run", name: "" })).toBe(false);
    expect(adHocPrimaryDisabled({ ...s, action: "save", prompt: "" })).toBe(false);
    expect(adHocPrimaryDisabled({ ...s, action: "save", name: "" })).toBe(true);
    expect(adHocPrimaryDisabled({ ...s, action: "save-run", prompt: "" })).toBe(true);
    expect(adHocPrimaryDisabled({ ...s, action: "save-run" })).toBe(false);
  });
  test("Save and run without a task explains why", () => {
    expect(adHocPrimaryTitle({ ...s, action: "save-run", prompt: "" })).toContain("Add a task");
    expect(adHocPrimaryTitle({ ...s, action: "save-run" })).toBeUndefined();
    expect(adHocPrimaryTitle({ ...s, action: "run", prompt: "" })).toBeUndefined();
  });
});

describe("prefillFromSnapshot", () => {
  test("copies listed keys over the current config and skips null / unlisted ones", () => {
    const out = prefillFromSnapshot(defaults(), { prompt: "p", maxIterations: 7, systemPrompt: null, durableRuns: { enabled: true } });
    expect(out.prompt).toBe("p");
    expect(out.maxIterations).toBe(7);
    expect(out.systemPrompt).toBe(defaults().systemPrompt);
    expect(out.durableRuns).toEqual(defaults().durableRuns);
  });
  test("carries the snapshot's approval gate (command rules included) into the builder shape", () => {
    const out = prefillFromSnapshot(defaults(), { approvalPolicy: { mode: "detach", commands: ["git commit"] } });
    expect(out.approvalPolicy).toEqual({ mode: "detach", tools: [], commands: ["git commit"] });
  });
});

describe("builderConfigFromAgent", () => {
  test("merges nested blocks over defaults and copies arrays", () => {
    const base = defaults();
    const providers = ["anthropic"];
    const src = { ...base, fallbacks: { ...base.fallbacks, providers }, skills: { paths: ["a"], activate: ["s1"] } } as BuilderAgentConfig;
    const out = builderConfigFromAgent(base, src);
    expect(out.fallbacks.providers).toEqual(["anthropic"]);
    expect(out.fallbacks.providers).not.toBe(providers);
    expect(out.skills).toEqual({ paths: ["a"], activate: ["s1"] });
  });
  test("an empty activate list is dropped", () => {
    const base = defaults();
    const out = builderConfigFromAgent(base, { ...base, skills: { paths: [], activate: [] } } as BuilderAgentConfig);
    expect(out.skills).toEqual({ paths: [] });
  });
});

describe("relativeTime", () => {
  test("buckets", () => {
    expect(relativeTime(undefined)).toBe("never");
    expect(relativeTime(1, 10_000)).toBe("just now");
    expect(relativeTime(1, 5 * 60_000)).toBe("5 minutes ago");
    expect(relativeTime(1, 2 * 3_600_000 + 1)).toBe("2 hours ago");
  });
});

describe("launch panel summary", () => {
  test("model, strategy label, tools (the host shell counts) and workspace", () => {
    const c = { ...defaults(), strategy: "reactive", tools: ["web-search", "git"], terminalTools: true, workspace: "/home/me/code" };
    expect(launchSummaryOf(c, "ReAct")).toEqual([
      { label: "Model", value: "ollama / qwen3:14b" },
      { label: "Strategy", value: "ReAct" },
      { label: "Tools", value: "3" },
      { label: "Workspace", value: "/home/me/code" },
    ]);
  });
  test("falls back to the strategy id, None for no tools or workspace, and the default model", () => {
    const rows = launchSummaryOf({ ...defaults(), model: " ", strategy: "adaptive", tools: [], terminalTools: false, workspace: "" });
    expect(rows.map((r) => r.value)).toEqual(["ollama / default model", "adaptive", "None", "None"]);
  });
});

describe("Lab header: Load example and Import", () => {
  test("the example keeps the current provider and model", () => {
    const ex = exampleBuilderConfig(defaults());
    expect(ex).toMatchObject({ provider: "ollama", model: "qwen3:14b", strategy: "plan-execute-reflect", tools: ["web-search", "file-write"] });
    expect(ex.memory.episodic).toBe(true);
  });
  test("a Lab config import merges over the defaults, nested blocks included", () => {
    const imported = builderConfigFromImport(defaults(), { format: "cortex-lab", fields: { strategy: "reflexion", memory: { semantic: true } } });
    expect(imported.strategy).toBe("reflexion");
    expect(imported.memory.semantic).toBe(true);
    expect(imported.memory.working).toBe(defaults().memory.working);
    expect(imported.provider).toBe("ollama"); // the Settings default, not the static one
  });

  test("mapped fields (Agent Spec, AgentConfig) are hydrated: JSON values become the panel's text", () => {
    const imported = builderConfigFromImport(defaults(), {
      format: "agent-spec",
      fields: { provider: "openai", outputSchema: { type: "object" }, harness: { planRecon: true }, documents: [{ source: "a.md" }], skills: { paths: [], global: true } },
    });
    expect(JSON.parse(imported.outputSchema)).toEqual({ type: "object" });
    expect(JSON.parse(imported.harness)).toEqual({ planRecon: true });
    expect(JSON.parse(imported.documents)).toEqual([{ source: "a.md" }]);
    expect(imported.skills.global).toBe(true);
  });

  test("skills.workspace: false survives an import (agent file round trip)", () => {
    const imported = builderConfigFromImport(defaults(), { format: "agent-spec", fields: { provider: "openai", skills: { paths: [], workspace: false } } });
    expect(imported.skills.workspace).toBe(false);
    expect(builderConfigFromImport(defaults(), { format: "agent-spec", fields: { provider: "openai", skills: { paths: [] } } }).skills.workspace).toBeUndefined();
  });
});
