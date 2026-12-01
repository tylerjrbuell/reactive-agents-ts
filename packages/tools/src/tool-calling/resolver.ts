import type { ProviderCapabilities } from "@reactive-agents/llm-provider";
import { NativeFCStrategy } from "./native-fc-strategy.js";
import type { ToolCallResolver } from "./types.js";

/**
 * The tool-call resolver for a provider. Total: one resolver serves both the
 * native function-calling route (it reads `tool_calls`) and the text-parse
 * route (it parses calls the model prints), so every provider gets
 * {@link NativeFCStrategy}. `capabilities` is kept for signature stability.
 */
export function createToolCallResolver(_capabilities: ProviderCapabilities): ToolCallResolver {
  return new NativeFCStrategy();
}
