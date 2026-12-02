import { describe, expect, test } from "bun:test";
import { costText, isLocalProviderId, providerOfModelKey, runCostText } from "./local-cost.js";

describe("local-cost", () => {
  test("zero cost on a local provider reads free (local), complete or not", () => {
    expect(runCostText(0, true, "ollama")).toBe("free (local)");
    expect(runCostText(0, false, "ollama")).toBe("free (local)");
  });

  test("hosted providers keep the shared text", () => {
    expect(runCostText(0, true, "anthropic")).toBe("$0.00");
    expect(runCostText(0, false, "anthropic")).toBe("price unknown");
    expect(runCostText(0, true, undefined)).toBe("$0.00");
  });

  test("a priced amount on a local provider is never hidden", () => {
    expect(costText(0.012, true, true)).toBe("$0.012");
  });

  test("provider locality and model-key parsing", () => {
    expect(isLocalProviderId("Ollama")).toBe(true);
    expect(isLocalProviderId("openai")).toBe(false);
    expect(providerOfModelKey("ollama/qwen3:4b")).toBe("ollama");
    expect(providerOfModelKey("qwen3")).toBeUndefined();
  });
});
