import { describe, expect, it } from "bun:test";
import { fillPrompt, loadLastValues, promptVariables, PROMPT_VALUES_KEY, resolvePickedPrompt, type ValueStorage } from "./prompt-variables.js";

const memory = (init: Record<string, string> = {}): ValueStorage & { data: Record<string, string> } => {
  const data = { ...init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
};

describe("promptVariables", () => {
  it("lists unique names in order, tolerating spaces and dots", () => {
    expect(promptVariables("a {{topic}} b {{ tone }} c {{topic}} {{user.name}}")).toEqual(["topic", "tone", "user.name"]);
  });
  it("ignores malformed braces and secret tokens", () => {
    expect(promptVariables("{topic} {{}} {{ a b }} {{secret.key}} {{x")).toEqual([]);
  });
});

describe("fillPrompt", () => {
  it("substitutes every occurrence", () => {
    expect(fillPrompt("{{a}}-{{ a }}-{{b}}", { a: "1", b: "2" })).toBe("1-1-2");
  });
  it("keeps a placeholder with no value visible", () => {
    expect(fillPrompt("hi {{a}} {{b}}", { a: "x" })).toBe("hi x {{b}}");
  });
  it("does not expand recursively and inserts $ and {{ literally", () => {
    expect(fillPrompt("{{a}} {{b}}", { a: "{{b}}", b: "$& $1 {{c}}" })).toBe("{{b}} $& $1 {{c}}");
  });
  it("never substitutes secret tokens", () => {
    expect(fillPrompt("{{secret.k}}", { "secret.k": "x" })).toBe("{{secret.k}}");
  });
  it("ignores inherited keys like constructor", () => {
    expect(fillPrompt("{{constructor}}", {})).toBe("{{constructor}}");
  });
});

describe("resolvePickedPrompt", () => {
  it("inserts a prompt without placeholders without asking", async () => {
    let asked = false;
    const out = await resolvePickedPrompt("plain", { storage: memory(), ask: async () => ((asked = true), null) });
    expect(out).toBe("plain");
    expect(asked).toBe(false);
  });
  it("asks with last-used defaults, fills, and remembers the values", async () => {
    const storage = memory({ [PROMPT_VALUES_KEY]: JSON.stringify({ topic: "old" }) });
    let seen: { names: string[]; defaults: Record<string, string> } | undefined;
    const out = await resolvePickedPrompt("About {{topic}} in {{tone}}", {
      storage,
      ask: async (names, defaults) => ((seen = { names, defaults }), { topic: "cats", tone: "calm" }),
    });
    expect(seen).toEqual({ names: ["topic", "tone"], defaults: { topic: "old", tone: "" } });
    expect(out).toBe("About cats in calm");
    expect(loadLastValues(storage)).toEqual({ topic: "cats", tone: "calm" });
  });
  it("returns null and stores nothing on cancel", async () => {
    const storage = memory();
    expect(await resolvePickedPrompt("{{a}}", { storage, ask: async () => null })).toBeNull();
    expect(storage.data).toEqual({});
  });
  it("a name the server already has is filled, shown as from global, and not asked", async () => {
    let seen: { names: string[]; fromGlobal?: string[] } | undefined;
    const out = await resolvePickedPrompt("{{company}} on {{topic}}", {
      storage: memory(),
      known: async () => ({ company: "Acme" }),
      ask: async (names, _d, fromGlobal) => ((seen = { names, ...(fromGlobal ? { fromGlobal } : {}) }), { topic: "cats" }),
    });
    expect(seen).toEqual({ names: ["topic"], fromGlobal: ["company"] });
    expect(out).toBe("Acme on cats");
  });
  it("asks nothing when every name is known, and still asks all when the lookup fails", async () => {
    let asked = 0;
    const ask = async () => (asked++, { a: "z" });
    expect(await resolvePickedPrompt("{{a}}", { storage: memory(), known: async () => ({ a: "G" }), ask })).toBe("G");
    expect(asked).toBe(0);
    expect(await resolvePickedPrompt("{{a}}", { storage: memory(), known: async () => { throw new Error("down"); }, ask })).toBe("z");
    expect(asked).toBe(1);
  });
  it("survives broken storage", async () => {
    const bad: ValueStorage = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };
    expect(await resolvePickedPrompt("{{a}}", { storage: bad, ask: async () => ({ a: "z" }) })).toBe("z");
  });
});
