import { describe, expect, test } from "bun:test";
import { inlineDirty, inlineDraftOf, inlineErrors, inlineKey, inlineOverride, inlineSaveInput, isEditKey, savedAfterEdit } from "./prompt-inline-edit.js";
import type { StoredPrompt } from "./stores/prompt-store.js";

const prompt: StoredPrompt = {
  id: 4,
  name: "Weekly",
  body: "Report on {{topic}}",
  type: "task",
  tags: '["ops"]',
  attachments: { tools: ["web-search"], mcpServerIds: ["m1"], strategy: "reactive" },
  createdAt: 1,
  updatedAt: 1,
};
const key = (k: string, m: { metaKey?: boolean; ctrlKey?: boolean } = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });

describe("inline prompt edit helpers", () => {
  test("the draft starts from the prompt's name and body and is clean", () => {
    const d = inlineDraftOf(prompt);
    expect(d).toEqual({ name: "Weekly", body: "Report on {{topic}}" });
    expect(inlineDirty(d, prompt)).toBe(false);
  });

  test("dirty on a changed name or body; put back is clean again", () => {
    expect(inlineDirty({ name: "Weekly", body: "Other" }, prompt)).toBe(true);
    expect(inlineDirty({ name: "Monthly", body: prompt.body }, prompt)).toBe(true);
    expect(inlineDirty({ name: "Weekly", body: prompt.body }, prompt)).toBe(false);
  });

  test("use once needs a body only; save needs a name and a body", () => {
    expect(inlineErrors({ name: "", body: "x" }, "use-once")).toEqual({});
    expect(inlineErrors({ name: "", body: "  " }, "use-once")).toEqual({ body: "Write the prompt text." });
    expect(inlineErrors({ name: " ", body: "" }, "save")).toEqual({ name: "Give the prompt a name.", body: "Write the prompt text." });
    expect(inlineErrors({ name: "n", body: "b" }, "save")).toEqual({});
  });

  test("use once builds a trimmed override", () => {
    expect(inlineOverride({ name: " New ", body: " text \n" })).toEqual({ body: "text", name: "New" });
  });

  test("the save payload keeps type, tags and the existing attachments untouched", () => {
    expect(inlineSaveInput(prompt, { name: " Monthly ", body: " New {{x}} " })).toEqual({
      name: "Monthly",
      body: "New {{x}}",
      type: "task",
      tags: ["ops"],
      attachments: { tools: ["web-search"], mcpServerIds: ["m1"], strategy: "reactive" },
    });
  });

  test("savedAfterEdit is the prompt with the new name and body (same id, same attachments)", () => {
    const s = savedAfterEdit(prompt, { name: " M ", body: " b " });
    expect(s).toMatchObject({ id: 4, name: "M", body: "b", attachments: prompt.attachments });
  });

  test("keys: Cmd/Ctrl+Enter uses once, Escape cancels, others nothing", () => {
    expect(inlineKey(key("Enter", { metaKey: true }))).toBe("use-once");
    expect(inlineKey(key("Enter", { ctrlKey: true }))).toBe("use-once");
    expect(inlineKey(key("Enter"))).toBeNull();
    expect(inlineKey(key("Escape"))).toBe("cancel");
  });

  test("E on a row opens the editor; with a modifier it does not", () => {
    expect(isEditKey(key("e"))).toBe(true);
    expect(isEditKey(key("E"))).toBe(true);
    expect(isEditKey(key("e", { ctrlKey: true }))).toBe(false);
    expect(isEditKey(key("x"))).toBe(false);
  });
});
