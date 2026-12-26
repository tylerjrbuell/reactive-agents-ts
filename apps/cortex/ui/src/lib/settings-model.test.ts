import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { seedDefaultModel } from "./settings-model.js";

const options = [{ value: "huge-36gb" }, { value: "qwen3:4b" }];

describe("seedDefaultModel", () => {
  test("uses the framework default when the provider lists it", () => {
    expect(seedDefaultModel("qwen3:4b", options)).toBe("qwen3:4b");
  });

  test("never falls back to the first listed model", () => {
    expect(seedDefaultModel(undefined, options)).toBe("");
    expect(seedDefaultModel("not-listed", options)).toBe("");
    expect(seedDefaultModel("qwen3:4b", [])).toBe("");
  });
});

describe("settings page wiring", () => {
  const page = readFileSync(new URL("../routes/settings/+page.svelte", import.meta.url), "utf8");

  test("both seeding sites go through seedDefaultModel, not options[0]", () => {
    expect(page).toContain("seedDefaultModel(");
    expect(page).not.toContain("options[0]?.value");
  });

  test("the model picker shows an explicit choose-a-model state", () => {
    expect(page).toContain("CHOOSE_MODEL_LABEL");
  });

  test("the defaults copy names the surfaces that apply the posture", () => {
    expect(page).not.toContain("inherited by new chats and autonomics");
    expect(page).toContain("Beacon runs, Lab runs, new chats and new Autonomics");
  });
});
