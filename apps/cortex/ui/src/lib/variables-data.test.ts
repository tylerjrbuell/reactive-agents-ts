import { describe, expect, it } from "bun:test";
import { createVariable, deleteWarning, fetchVariables, lookupKnownValues, patchVariable, tokenOf, usageCounts, variableOf, type GlobalVariable } from "./variables-data.js";

const v = (over: Partial<GlobalVariable> & { name: string }): GlobalVariable => ({
  id: 1,
  type: "string",
  description: "",
  enumValues: [],
  secret: false,
  scope: "global",
  usage: { agents: 0, prompts: 0 },
  ...over,
});

describe("usageCounts", () => {
  it("is singular for one and plural otherwise", () => {
    expect(usageCounts({ agents: 1, prompts: 1 })).toBe("1 agent · 1 prompt");
    expect(usageCounts({ agents: 0, prompts: 2 })).toBe("0 agents · 2 prompts");
  });
});

describe("variableOf", () => {
  it("narrows a server row and keeps a secret without a value", () => {
    expect(variableOf({ id: 2, name: "GH", type: "string", secret: true, set: true, usage: { agents: 1, prompts: 2 } })).toMatchObject({ secret: true, set: true, usage: { agents: 1, prompts: 2 } });
    expect(variableOf({ id: 2, name: "GH", secret: true })).not.toHaveProperty("value");
    expect(variableOf({ name: "x" })).toBeUndefined();
  });
});

describe("lookupKnownValues", () => {
  const resolver = (resolved: string[], unresolved: string[]): typeof fetch => (async () => new Response(JSON.stringify({ resolved, unresolved }))) as unknown as typeof fetch;
  it("returns what the server resolved and leaves the rest to be asked", async () => {
    const got = await lookupKnownValues(["company", "other"], { base: "", fetchFn: resolver(["Acme", "{{other}}"], ["other"]) });
    expect(got).toEqual({ company: "Acme" });
  });
  it("knows nothing on failure, and asks the server nothing for no names", async () => {
    expect(await lookupKnownValues(["a"], { base: "", fetchFn: (async () => { throw new Error("down"); }) as unknown as typeof fetch })).toEqual({});
    expect(await lookupKnownValues([], { base: "", fetchFn: (async () => { throw new Error("must not be called"); }) as unknown as typeof fetch })).toEqual({});
  });
});

describe("deleteWarning / tokenOf", () => {
  it("names the usage and the token", () => {
    expect(deleteWarning(v({ name: "company", usage: { agents: 2, prompts: 1 } }))).toContain("2 saved agents and 1 saved prompt use {{company}}");
    expect(deleteWarning(v({ name: "GH", secret: true }))).toContain("erased");
    expect(tokenOf({ name: "GH", secret: true })).toBe("{{secret.GH}}");
  });
});

describe("api", () => {
  const reply = (status: number, body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it("lists, and surfaces the server's sentence on failure", async () => {
    const ok = await fetchVariables({ base: "", fetchFn: reply(200, [{ id: 1, name: "a" }]) });
    expect(ok.ok && ok.value[0]?.name).toBe("a");
    const bad = await createVariable({ base: "", fetchFn: reply(400, { error: "name is required" }) }, {});
    expect(bad).toEqual({ ok: false, error: "name is required" });
  });
  it("sends a secret edit without a value when it is left blank", async () => {
    let sent = "";
    const f = (async (_u: string, init: RequestInit) => {
      sent = String(init.body);
      return new Response("{}");
    }) as unknown as typeof fetch;
    await patchVariable({ base: "", fetchFn: f }, 3, { description: "d" });
    expect(sent).toBe(JSON.stringify({ description: "d" }));
  });
});
