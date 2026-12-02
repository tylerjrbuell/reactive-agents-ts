import { describe, expect, it } from "bun:test";
import { choiceOptions, formFields, formValue, freeTextAnswer, questionCardMode, replyControl } from "../src/cards/question-card.js";

describe("schema readers", () => {
  it("choiceOptions keeps non-blank strings only", () => {
    expect(choiceOptions({ options: ["red", 3, "", "blue"] })).toEqual(["red", "blue"]);
    expect(choiceOptions({})).toEqual([]);
    expect(choiceOptions(null)).toEqual([]);
  });

  it("formFields normalises label/type/required and skips unnamed fields", () => {
    expect(
      formFields({ fields: [{ name: "age", type: "number", required: true }, { label: "no name" }, { name: "ok", label: "OK?", type: "boolean" }, { name: "x", type: "date" }] }),
    ).toEqual([
      { name: "age", label: "age", type: "number", required: true },
      { name: "ok", label: "OK?", type: "boolean", required: false },
      { name: "x", label: "x", type: "text", required: false },
    ]);
    expect(formFields({ fields: "nope" })).toEqual([]);
  });

  it("replyControl falls back to free text when the schema gives nothing to pick", () => {
    expect(replyControl({ kind: "confirmation", schema: {} })).toBe("confirmation");
    expect(replyControl({ kind: "choice", schema: { options: ["a"] } })).toBe("choice");
    expect(replyControl({ kind: "choice", schema: {} })).toBe("text");
    expect(replyControl({ kind: "form", schema: { fields: [{ name: "a" }] } })).toBe("form");
    expect(replyControl({ kind: "form", schema: {} })).toBe("text");
    expect(replyControl({ kind: "other", schema: {} })).toBe("text");
  });
});

describe("formValue", () => {
  const fields = formFields({ fields: [{ name: "name", required: true }, { name: "age", type: "number" }, { name: "ok", type: "boolean" }, { name: "note" }] });

  it("coerces numbers and booleans, drops blank optional fields", () => {
    expect(formValue(fields, { name: " Ada ", age: "36", ok: true, note: " " })).toEqual({ value: { name: "Ada", age: 36, ok: true }, missing: [] });
  });

  it("a non-numeric number field stays text; unchecked booleans are false", () => {
    expect(formValue(fields, { name: "A", age: "old" }).value).toEqual({ name: "A", age: "old", ok: false });
  });

  it("names required fields that are blank", () => {
    expect(formValue(fields, {}).missing).toEqual(["name"]);
  });
});

describe("card state", () => {
  it("a decision in flight swaps the reply controls for the status line", () => {
    expect(questionCardMode(undefined)).toBe("reply");
    expect(questionCardMode("reply")).toBe("busy");
    expect(questionCardMode("dismiss")).toBe("busy");
  });

  it("a blank free-text answer sends nothing", () => {
    expect(freeTextAnswer("  ")).toBeUndefined();
    expect(freeTextAnswer(" yes ")).toBe("yes");
  });
});
