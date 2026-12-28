import { describe, expect, test } from "bun:test";
import { HARNESS_PLAN_TOGGLES, harnessTextEditable, harnessToggleOn, setHarnessToggle } from "./harness-toggles.js";

const [budget, toolCatalog] = [HARNESS_PLAN_TOGGLES[0]!, HARNESS_PLAN_TOGGLES[1]!];

describe("harness plan toggles", () => {
  test("lists the two live framework keys with the framework defaults", () => {
    expect(Object.fromEntries(HARNESS_PLAN_TOGGLES.map((t) => [t.key, t.defaultOn]))).toEqual({
      planBudget: false, planToolCatalog: true,
    });
  });

  test("plan budget is opt-in: untouched harness text carries no planBudget, an explicit switch writes true", () => {
    expect(harnessToggleOn("", budget)).toBe(false);
    expect(harnessToggleOn("{}", budget)).toBe(false);
    expect(JSON.parse(setHarnessToggle("", toolCatalog, false))).not.toHaveProperty("planBudget");
    expect(JSON.parse(setHarnessToggle("", budget, true))).toEqual({ planBudget: true });
  });

  test("an absent key reads as the framework default; a present boolean wins", () => {
    expect(harnessToggleOn("", budget)).toBe(false);
    expect(harnessToggleOn("", toolCatalog)).toBe(true);
    expect(harnessToggleOn('{"planBudget":true,"planToolCatalog":false}', budget)).toBe(true);
    expect(harnessToggleOn('{"planBudget":true,"planToolCatalog":false}', toolCatalog)).toBe(false);
    expect(harnessToggleOn('{"planBudget":"yes"}', budget)).toBe(false);
    expect(harnessToggleOn('{"planToolCatalog":"no"}', toolCatalog)).toBe(true);
  });

  test("flipping a switch writes its key and keeps the others", () => {
    const next = setHarnessToggle('{"toolIndex": true}', toolCatalog, false);
    expect(JSON.parse(next)).toEqual({ toolIndex: true, planToolCatalog: false });
    expect(JSON.parse(setHarnessToggle("", budget, true))).toEqual({ planBudget: true });
  });

  test("text that is not a JSON object is left alone", () => {
    for (const bad of ["{ nope", "[1]", "3"]) {
      expect(harnessTextEditable(bad)).toBe(false);
      expect(setHarnessToggle(bad, toolCatalog, false)).toBe(bad);
      expect(harnessToggleOn(bad, budget)).toBe(false);
      expect(harnessToggleOn(bad, toolCatalog)).toBe(true);
    }
    expect(harnessTextEditable("")).toBe(true);
    expect(harnessTextEditable('{"a":1}')).toBe(true);
  });
});
