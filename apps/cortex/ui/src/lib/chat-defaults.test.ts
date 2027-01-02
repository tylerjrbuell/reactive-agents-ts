import { describe, expect, test } from "bun:test";
import { freshChatPayload, chatDefaultConfig } from "./chat-defaults.js";
import { todoGuidanceOn, setTodoGuidance } from "./todo-guidance.js";
import { cortexRunsPostBody } from "./cortex-runs-post-body.js";
import { mergeCortexAllowedTools, type CortexMetaToolsConfig } from "../../../server/services/cortex-agent-config.js";

describe("freshChatPayload", () => {
  test("uses the user's default provider and model, toolPosture auto, memory off, nothing the chat API would reject", async () => {
    const p = await freshChatPayload(
      { defaultProvider: "ollama", defaultModel: "qwen3:8b", ollamaEndpoint: "" },
      {
        loadBlocks: async () => ({}),
        loadProviderList: async () => [{ id: "ollama", label: "Ollama", local: true }],
      },
    );
    expect(p).toMatchObject({ provider: "ollama", model: "qwen3:8b", toolPosture: "auto", autoName: true, streamReasoningSteps: false });
    expect(typeof p.enableTools).toBe("boolean"); // same default as the New session modal
    expect(p.memory).toEqual({ working: false, episodic: false, semantic: false });
    expect("prompt" in p).toBe(false);
  });

  test("inherits defaultToolPosture from Settings when provided", async () => {
    const p = await freshChatPayload(
      { defaultProvider: "ollama", defaultModel: "qwen3:8b", ollamaEndpoint: "", defaultToolPosture: "edits-only" },
      {
        loadBlocks: async () => ({}),
        loadProviderList: async () => [{ id: "ollama", label: "Ollama", local: true }],
      },
    );
    expect(p.toolPosture).toBe("edits-only");
  });

  test("falls back to the provider's own default when no model is set", async () => {
    const p = await freshChatPayload(
      { defaultProvider: "anthropic", defaultModel: "  ", ollamaEndpoint: "" },
      {
        loadBlocks: async () => ({}),
        loadProviderList: async () => [{ id: "anthropic", label: "Anthropic", local: false }],
        fetchModels: async () => ({ options: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }], default: "m2" }),
      },
    );
    expect(p.provider).toBe("anthropic");
    expect(p.model).toBe("m2");
    expect(p.toolPosture).toBe("auto");
  });

  test("falls back to the first configured available non-test provider and its model when default provider is unavailable", async () => {
    const requestedProviders: string[] = [];
    const p = await freshChatPayload(
      { defaultProvider: "anthropic", defaultModel: "claude-old", ollamaEndpoint: "http://localhost:11434" },
      {
        loadBlocks: async () => ({ anthropic: "no API key configured (ANTHROPIC_API_KEY)", openai: "no API key configured (OPENAI_API_KEY)" }),
        loadProviderList: async () => [
          { id: "anthropic", label: "Anthropic", local: false },
          { id: "openai", label: "OpenAI", local: false },
          { id: "ollama", label: "Ollama", local: true },
          { id: "test", label: "Test", local: true },
        ],
        fetchModels: async (provider, endpoint) => {
          requestedProviders.push(`${provider}@${endpoint ?? ""}`);
          return { options: [{ value: "qwen3:8b", label: "qwen3:8b" }], default: "qwen3:8b" };
        },
      },
    );
    expect(p.provider).toBe("ollama");
    expect(p.model).toBe("qwen3:8b");
    expect(p.toolPosture).toBe("auto");
    expect(requestedProviders).toEqual(["ollama@http://localhost:11434"]);
  });

  test("keeps the saved default provider when all real providers are blocked (never silently falls back to test)", async () => {
    const p = await freshChatPayload(
      { defaultProvider: "anthropic", defaultModel: "", ollamaEndpoint: "" },
      {
        loadBlocks: async () => ({ anthropic: "no API key", ollama: "Ollama not reachable" }),
        loadProviderList: async () => [
          { id: "anthropic", label: "Anthropic", local: false },
          { id: "ollama", label: "Ollama", local: true },
          { id: "test", label: "Test", local: true },
        ],
        fetchModels: async () => ({ options: [] }),
      },
    );
    expect(p.provider).toBe("anthropic");
    expect(p.model).toBeUndefined();
    expect(p.toolPosture).toBe("auto");
  });

  test("keeps the saved default provider when provider availability lookup fails", async () => {
    const p = await freshChatPayload(
      { defaultProvider: "openai", defaultModel: "gpt-4o", ollamaEndpoint: "" },
      {
        loadBlocks: async () => {
          throw new Error("network down");
        },
        loadProviderList: async () => [{ id: "openai", label: "OpenAI", local: false }],
      },
    );
    expect(p.provider).toBe("openai");
    expect(p.model).toBe("gpt-4o");
    expect(p.toolPosture).toBe("auto");
  });
});

describe("chat to-do default", () => {
  test("new chat config keeps every optional meta-tool off", () => {
    const mt = chatDefaultConfig().metaTools;
    expect(mt).toMatchObject({ enabled: true, todo: false, brief: false, find: false, pulse: false, recall: false, harnessSkill: false });
  });
  test("payload keeps recall off by default, and explicit recall:true registers in the agent's allowed tools", async () => {
    const p = await freshChatPayload({ defaultProvider: "ollama", defaultModel: "m", ollamaEndpoint: "" });
    const mt = p.metaTools as CortexMetaToolsConfig;
    expect(mt.recall).toBe(false);
    expect(mergeCortexAllowedTools([], mt)).not.toContain("recall");
    expect(mergeCortexAllowedTools([], { ...mt, recall: true })).toContain("recall");
  });
  test("payload keeps todo off by default, and explicit todo:true registers in the agent's allowed tools", async () => {
    const p = await freshChatPayload({ defaultProvider: "ollama", defaultModel: "m", ollamaEndpoint: "" });
    const mt = p.metaTools as CortexMetaToolsConfig;
    expect(mt.todo).toBe(false);
    expect(mergeCortexAllowedTools([], mt)).not.toContain("todo");
    expect(mergeCortexAllowedTools([], { ...mt, todo: true })).toContain("todo");
  });
  test("a stored session config with todo:false stays false", () => {
    const stored = { ...chatDefaultConfig(), metaTools: { ...chatDefaultConfig().metaTools, todo: false } };
    expect(stored.metaTools.todo).toBe(false);
  });
});

describe("keep to-do list current (opt-in guidance)", () => {
  test("default is off: no todoGuidance in the new chat config or payload", async () => {
    expect(chatDefaultConfig().metaTools.todoGuidance).toBeUndefined();
    expect(todoGuidanceOn(chatDefaultConfig().metaTools)).toBe(false);
    const p = await freshChatPayload({ defaultProvider: "ollama", defaultModel: "m", ollamaEndpoint: "" });
    expect((p.metaTools as CortexMetaToolsConfig).todoGuidance).toBeUndefined();
  });
  test("toggle round-trips through config -> post body", () => {
    const on = { ...chatDefaultConfig(), metaTools: setTodoGuidance(chatDefaultConfig().metaTools, true) };
    expect(todoGuidanceOn(on.metaTools)).toBe(true);
    const body = cortexRunsPostBody("hi", on);
    expect((body.metaTools as CortexMetaToolsConfig).todoGuidance).toEqual({ reminder: true, systemLine: true });
    const off = { ...on, metaTools: setTodoGuidance(on.metaTools, false) };
    expect(todoGuidanceOn(off.metaTools)).toBe(false);
    expect((cortexRunsPostBody("hi", off).metaTools as CortexMetaToolsConfig).todoGuidance).toEqual({ reminder: false, systemLine: false });
  });
  test("an existing session config without the field reads as off and survives the round trip", () => {
    const { todoGuidance: _g, ...legacy } = { ...chatDefaultConfig().metaTools, todoGuidance: undefined };
    const cfg = { ...chatDefaultConfig(), metaTools: legacy };
    expect(todoGuidanceOn(cfg.metaTools)).toBe(false);
    expect((cortexRunsPostBody("hi", cfg).metaTools as CortexMetaToolsConfig).todoGuidance).toBeUndefined();
  });
});
