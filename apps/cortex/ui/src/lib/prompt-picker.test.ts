import { describe, expect, test } from "bun:test";
import { emptyPromptsText, pickerPrompts } from "./prompt-picker.js";
import type { PromptType, StoredPrompt } from "./stores/prompt-store.js";

const p = (id: number, type: PromptType, name = `p${id}`, body = `body ${id}`): StoredPrompt => ({ id, name, body, type, tags: "", attachments: { tools: [], mcpServerIds: [] }, createdAt: id, updatedAt: id });

describe("pickerPrompts", () => {
  // Regression: a system-prompt field's picker (system, persona) showed "No saved prompts yet"
  // while the Prompts tab listed prompts saved as Snippet / Task.
  test("the picker never sees zero prompts while the store has some", () => {
    const store = [p(1, "snippet"), p(2, "task")];
    for (const preferred of [[], ["system", "persona"], ["task", "snippet"]] as PromptType[][]) {
      expect(pickerPrompts(store, { preferred })).toHaveLength(2);
    }
  });

  test("preferred types come first, then store order", () => {
    const store = [p(1, "snippet"), p(2, "system"), p(3, "task"), p(4, "persona")];
    expect(pickerPrompts(store, { preferred: ["system", "persona"] }).map((x) => x.id)).toEqual([2, 4, 1, 3]);
  });

  test("within a rank, recently used comes first, then more used; never-used keep store order last", () => {
    const used = (id: number, type: PromptType, n: number, at: number): StoredPrompt => ({ ...p(id, type), useCount: n, lastUsedAt: at });
    const store = [p(1, "task"), used(2, "task", 1, 100), used(3, "task", 5, 100), p(4, "task"), used(5, "task", 1, 900)];
    expect(pickerPrompts(store).map((x) => x.id)).toEqual([5, 3, 2, 1, 4]);
  });

  test("the preferred-type rule still outranks use", () => {
    const used = (id: number, type: PromptType, at: number): StoredPrompt => ({ ...p(id, type), useCount: 9, lastUsedAt: at });
    const store = [used(1, "system", 10), used(2, "task", 999), p(3, "task"), p(4, "system")];
    expect(pickerPrompts(store, { preferred: ["task"] }).map((x) => x.id)).toEqual([2, 3, 1, 4]);
  });

  test("a type chip narrows; search matches name or body, case-insensitively", () => {
    const store = [p(1, "snippet", "Greeting", "hello"), p(2, "system", "Tone", "Be brief"), p(3, "system", "Other", "x")];
    expect(pickerPrompts(store, { typeFilter: "system" }).map((x) => x.id)).toEqual([2, 3]);
    expect(pickerPrompts(store, { search: "BRIEF" }).map((x) => x.id)).toEqual([2]);
    expect(pickerPrompts(store, { search: "greet" }).map((x) => x.id)).toEqual([1]);
  });
});

describe("emptyPromptsText", () => {
  test("says 'none yet' only when the store is empty", () => {
    expect(emptyPromptsText(0, 0)).toBe("No saved prompts yet.");
    expect(emptyPromptsText(2, 0)).toContain("No saved prompt matches");
    expect(emptyPromptsText(2, 1)).toBeNull();
  });
});
