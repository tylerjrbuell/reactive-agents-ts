/**
 * Drift pin: core's READ_ONLY_TOOLS must equal the tools package's non-meta
 * framework tools that declare themselves read-only.
 *
 * Core cannot import tools, so it keeps a name list (`READ_ONLY_TOOLS` in
 * `packages/core/src/contracts/action-grounding.ts`). A framework tool core
 * does not list counts as an ACTION in the action-grounding judge and the
 * kernel's open-work predicate; a listed tool that mutates is never counted.
 * This test fails in both directions and names the tool that drifted.
 *
 * The tool universe is enumerated, not hand-listed: every ToolDefinition the
 * package exports, plus `builtinTools` and `metaToolDefinitions`. A new
 * exported tool joins the comparison automatically.
 */
import { describe, it, expect } from "bun:test";
import { META_TOOLS, READ_ONLY_TOOLS } from "@reactive-agents/core";

import * as toolsPackage from "../src/index.js";
import { builtinTools, metaToolDefinitions, isReadOnlyTool } from "../src/index.js";
import type { ToolDefinition } from "../src/types.js";

/** Structural guard: an exported value shaped like a ToolDefinition. */
const looksLikeToolDefinition = (value: unknown): value is ToolDefinition =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  "name" in value &&
  typeof value.name === "string" &&
  "description" in value &&
  typeof value.description === "string" &&
  "parameters" in value &&
  Array.isArray(value.parameters);

const frameworkTools = (): ReadonlyMap<string, ToolDefinition> => {
  const byName = new Map<string, ToolDefinition>();
  const add = (def: ToolDefinition): void => {
    byName.set(def.name, def);
  };
  for (const value of Object.values(toolsPackage)) {
    if (looksLikeToolDefinition(value)) add(value);
  }
  for (const t of builtinTools) add(t.definition);
  for (const def of metaToolDefinitions) add(def);
  return byName;
};

describe("core READ_ONLY_TOOLS drift pin", () => {
  const tools = frameworkTools();
  const nonMeta = [...tools.values()].filter((d) => !META_TOOLS.has(d.name));
  const declaredReadOnly = new Set(nonMeta.filter(isReadOnlyTool).map((d) => d.name));
  const coreReadOnly = new Set([...READ_ONLY_TOOLS].filter((n) => !META_TOOLS.has(n)));

  it("enumerates the framework tool universe (sanity floor)", () => {
    // Guards the enumeration itself: an empty or tiny universe would make the
    // equality below pass vacuously.
    expect(tools.size).toBeGreaterThanOrEqual(20);
    expect(tools.has("crypto-price")).toBe(true);
    expect(tools.has("scratchpad-write")).toBe(true);
    expect(tools.has("request_user_input")).toBe(true);
  });

  it("every non-meta framework tool declares mutatesExternalState", () => {
    const unclassified = nonMeta
      .filter((d) => d.mutatesExternalState === undefined)
      .map((d) => d.name)
      .sort();
    expect(unclassified, `framework tools with no mutatesExternalState: ${unclassified.join(", ")}`).toEqual([]);
  });

  it("no read-only tool is missing from core's READ_ONLY_TOOLS", () => {
    const missing = [...declaredReadOnly].filter((n) => !coreReadOnly.has(n)).sort();
    expect(
      missing,
      `declared read-only in tools but absent from core READ_ONLY_TOOLS (counted as actions): ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("core's READ_ONLY_TOOLS names no tool that is not declared read-only", () => {
    const extra = [...coreReadOnly].filter((n) => !declaredReadOnly.has(n)).sort();
    expect(
      extra,
      `core READ_ONLY_TOOLS names tools not declared read-only here (unknown or mutating): ${extra.join(", ")}`,
    ).toEqual([]);
  });
});
