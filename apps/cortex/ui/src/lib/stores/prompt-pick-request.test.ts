import { describe, expect, test } from "bun:test";
import { get } from "svelte/store";
import { promptPickRequest, requestPromptPick, takePromptPickRequest } from "./prompt-pick-request.js";
import type { StoredPrompt } from "./prompt-store.js";

const prompt: StoredPrompt = { id: 7, name: "n", body: "b", type: "task", tags: "", attachments: { tools: [], mcpServerIds: [] }, createdAt: 1, updatedAt: 1 };

describe("prompt pick request", () => {
  test("a request is taken once and cleared", () => {
    requestPromptPick(prompt);
    expect(get(promptPickRequest)).toBe(prompt);
    expect(takePromptPickRequest()).toBe(prompt);
    expect(takePromptPickRequest()).toBeNull();
    expect(get(promptPickRequest)).toBeNull();
  });
});
