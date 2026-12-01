import { describe, expect, test } from "bun:test";
import {
  DISCLOSURE_CHOICES,
  FRAMEWORK_DEFAULT_SCHEMA_BUDGET,
  MIN_SCHEMA_BUDGET,
  disclosureLabel,
  normalizeDisclosure,
  parseSchemaBudget,
  schemaBudgetOf,
  schemaBudgetPatch,
} from "./tool-disclosure.js";

describe("DISCLOSURE_CHOICES", () => {
  test("Auto first, then All, then Discover; every choice is described", () => {
    expect([...DISCLOSURE_CHOICES]).toEqual(["auto", "all", "discover"]);
    for (const c of DISCLOSURE_CHOICES) expect(disclosureLabel[c].length).toBeGreaterThan(0);
  });
});

describe("normalizeDisclosure", () => {
  test("current values pass through", () => {
    expect(normalizeDisclosure("auto")).toBe("auto");
    expect(normalizeDisclosure("all")).toBe("all");
    expect(normalizeDisclosure("discover")).toBe("discover");
  });
  test("legacy index / tier and anything unknown load as auto, never an error", () => {
    for (const legacy of ["index", "tier", "hybrid", "", 3, null, undefined, {}]) expect(normalizeDisclosure(legacy)).toBe("auto");
  });
});

describe("parseSchemaBudget", () => {
  test("empty means the framework default (no value, no error)", () => {
    expect(parseSchemaBudget("")).toEqual({});
    expect(parseSchemaBudget("   ")).toEqual({});
  });
  test("an integer of at least 500 is accepted", () => {
    expect(parseSchemaBudget("500")).toEqual({ value: 500 });
    expect(parseSchemaBudget(" 4000 ")).toEqual({ value: 4000 });
    expect(parseSchemaBudget("12000")).toEqual({ value: 12000 });
  });
  test("below the floor, fractional, negative and non-numeric inputs carry an error naming the range", () => {
    for (const bad of ["499", "0", "12.5", "-800", "abc", "4k", "1e3", "NaN"]) {
      const r = parseSchemaBudget(bad);
      expect(r.value).toBeUndefined();
      expect(r.error).toContain(String(MIN_SCHEMA_BUDGET));
    }
  });
  test("the framework default is the one constant the placeholder reads", () => {
    expect(FRAMEWORK_DEFAULT_SCHEMA_BUDGET).toBe(4000);
  });
});

describe("schemaBudgetOf / schemaBudgetPatch (rawConfig.tools.schemaBudget)", () => {
  test("reads a numeric budget, ignores everything else", () => {
    expect(schemaBudgetOf({ tools: { schemaBudget: 2000 } })).toBe(2000);
    expect(schemaBudgetOf({ tools: { schemaBudget: "2000" } })).toBeUndefined();
    expect(schemaBudgetOf({})).toBeUndefined();
    expect(schemaBudgetOf(undefined)).toBeUndefined();
  });
  test("sets it beside the other tools keys; undefined clears it and drops an emptied tools object", () => {
    expect(schemaBudgetPatch({ profile: "lean", tools: { disclosure: "all" } }, 3000)).toEqual({ profile: "lean", tools: { disclosure: "all", schemaBudget: 3000 } });
    expect(schemaBudgetPatch({ profile: "lean", tools: { schemaBudget: 3000 } }, undefined)).toEqual({ profile: "lean" });
    expect(schemaBudgetPatch({ tools: { schemaBudget: 3000, builtins: ["read"] } }, undefined)).toEqual({ tools: { builtins: ["read"] } });
  });
});
