import { describe, expect, it } from "bun:test";
import { normalizeVariables } from "./normalize-variables.js";
import { builderConfigFromAgent, builderDefaults, type BuilderAgentConfig } from "../lab-builder.js";
import { hydrateAgentConfig } from "../types/agent-config.js";

const v = (name: string) => ({ name, type: "string" as const, required: true });

describe("normalizeVariables", () => {
  it("keeps a well-formed array as is", () => {
    const list = [v("company"), { ...v("tone"), type: "enum" as const, enumValues: ["a", "b"], default: "a", required: false }];
    expect(normalizeVariables(list)).toEqual(list);
  });

  it("turns a record into entries named by key; a primitive value is the default", () => {
    expect(normalizeVariables({ company: "Acme", limit: 3, rich: { type: "multiline", description: "d" } })).toEqual([
      { name: "company", type: "string", required: false, default: "Acme" },
      { name: "limit", type: "number", required: false, default: 3 },
      { name: "rich", type: "multiline", required: false, description: "d" },
    ]);
  });

  it("is empty for null, undefined, a string or a number", () => {
    for (const bad of [null, undefined, "company", 7, true]) expect(normalizeVariables(bad)).toEqual([]);
  });

  it("drops junk entries inside an array and fixes partial ones", () => {
    expect(normalizeVariables([null, 3, "x", {}, { name: "" }, { name: "ok" }, { name: "t", type: "bogus" }])).toEqual([
      { name: "ok", type: "string", required: true },
      { name: "t", type: "string", required: true },
    ]);
  });

  it("is idempotent", () => {
    const once = normalizeVariables({ a: "1", b: { type: "number" } });
    expect(normalizeVariables(once)).toEqual(once);
  });
});

const DEFAULTS: BuilderAgentConfig = builderDefaults({ defaultProvider: "anthropic", defaultModel: "" });

describe("every config loader coerces `variables`", () => {
  for (const bad of [{ company: "Acme" }, null, "company"]) {
    it(`hydrateAgentConfig and builderConfigFromAgent give an array for ${JSON.stringify(bad)}`, () => {
      expect(Array.isArray(hydrateAgentConfig({ variables: bad }).variables)).toBe(true);
      const built = builderConfigFromAgent(DEFAULTS, { ...DEFAULTS, variables: bad } as unknown as BuilderAgentConfig);
      expect(Array.isArray(built.variables)).toBe(true);
      expect(() => built.variables.map((x) => x.name)).not.toThrow();
    });
  }
});
