// Run: bun test packages/reasoning/tests/kernel/intent-current-turn-only.test.ts --timeout 20000
//
// Task intent (output format, expected content/entities, tool nomination) reads
// only the CURRENT user turn. Chat callers inline prior conversation into the
// task; history prose such as "a plain JSON object" must not set the format
// (Cortex chat: "Reply with only the word ok." came back as a JSON block).
// RED-ON-CUT: drop the resolveCurrentTurn scoping in task-intent.ts and the
// history tests fail.
import { describe, expect, it } from "bun:test";
import {
  extractOutputFormat,
  nominateRequiredTools,
} from "../../src/kernel/capabilities/comprehend/task-intent.js";
import { classifyTask } from "../../src/kernel/capabilities/comprehend/task-classification.js";

const HISTORY =
  "--- Conversation history ---\n" +
  "User: How do you serve over MCP?\n" +
  "Assistant: The server returns a plain JSON object, so respond in JSON when asked.\n" +
  "--- Current message ---\n";

describe("intent reads the current turn only", () => {
  it("history that mentions JSON does not set the format", () => {
    const task = `${HISTORY}Reply with only the word ok. Do not use any tools.`;
    expect(extractOutputFormat(task).format).toBeNull();
    expect(classifyTask(task).intent.format).toBeNull();
  });

  it("a current turn that itself asks for JSON still yields json", () => {
    expect(extractOutputFormat(`${HISTORY}Give me the result as JSON.`).format).toBe("json");
  });

  it("typed current-turn text wins over history", () => {
    const task = "Assistant: it is in JSON.\nReply with only the word ok.";
    expect(extractOutputFormat(task, "Reply with only the word ok.").format).toBeNull();
  });

  it("tool nomination ignores history cues", () => {
    const tools = [{ name: "web-search", description: "search the web" }];
    const hist = "--- Conversation history ---\nUser: search the web for cats\n--- Current message ---\n";
    expect(nominateRequiredTools(`${hist}Reply with only the word ok.`, tools)).toEqual([]);
  });
});
