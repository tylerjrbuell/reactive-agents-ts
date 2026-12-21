import { describe, expect, test } from "bun:test";
import {
  emptyProviderState,
  isLlmProviderId,
  ollamaEndpointModelsLink,
  providerKeyModelsLink,
  providerModelsLink,
} from "./provider-links.js";
import { PROVIDER_FALLBACK } from "./providers.js";

describe("providerModelsLink", () => {
  test("every LLM provider the app can configure links to its model list", () => {
    expect(PROVIDER_FALLBACK.length).toBeGreaterThan(0);
    for (const p of PROVIDER_FALLBACK) expect(providerModelsLink(p.id)).toBe(`/models/${p.id}`);
  });

  test("key rows that are not LLM providers get no link", () => {
    for (const id of ["typesafe", "voice-stt", "voice-tts", "websearch-tavily", ""]) {
      expect(providerModelsLink(id)).toBeNull();
      expect(isLlmProviderId(id)).toBe(false);
    }
  });

  test("every keyed LLM key-store id links", () => {
    for (const id of ["anthropic", "openai", "gemini", "groq", "xai", "litellm", "ollama"]) {
      expect(providerModelsLink(id)).toBe(`/models/${id}`);
    }
  });

  test("Ollama Cloud key row links to Ollama Cloud models endpoint (never local)", () => {
    expect(providerKeyModelsLink("ollama")).toBe("/models/ollama?endpoint=https%3A%2F%2Follama.com");
    expect(providerKeyModelsLink("anthropic")).toBe("/models/anthropic");
    expect(providerKeyModelsLink("websearch-tavily")).toBeNull();
  });

  test("ollamaEndpointModelsLink carries non-empty endpoint as query param", () => {
    expect(ollamaEndpointModelsLink("")).toBe("/models/ollama");
    expect(ollamaEndpointModelsLink("   ")).toBe("/models/ollama");
    expect(ollamaEndpointModelsLink("https://ollama.com")).toBe("/models/ollama?endpoint=https%3A%2F%2Follama.com");
  });
});

describe("emptyProviderState", () => {
  test("keyed provider points at Settings#providers and names the variable", () => {
    const s = emptyProviderState({ provider: "openai", keyEnv: "OPENAI_API_KEY", error: "Server returned 401" });
    expect(s.text).toContain("OPENAI_API_KEY");
    expect(s.text).toContain("Server returned 401");
    expect(s.action?.href).toBe("/settings#providers");
  });
  test("ollama points at the endpoint", () => {
    expect(emptyProviderState({ provider: "ollama" }).action?.href).toBe("/settings#providers");
  });
  test("test provider has plain message, no action", () => {
    const s = emptyProviderState({ provider: "test" });
    expect(s.action).toBeNull();
  });
});
