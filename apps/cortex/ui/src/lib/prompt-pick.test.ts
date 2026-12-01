import { describe, expect, test } from "bun:test";
import { pickPrompt } from "./prompt-pick.js";
import type { StoredPrompt } from "./stores/prompt-store.js";

const prompt = (body: string): StoredPrompt => ({ id: 1, name: "p", body, type: "task", tags: "", attachments: { tools: ["web-search"], mcpServerIds: [] }, createdAt: 1, updatedAt: 1 });
const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe("pickPrompt: the one pick path of the prompt button and /prompt", () => {
  test("a plain prompt is selected once, never asks", async () => {
    const picked: string[] = [];
    let asked = 0;
    const ok = await pickPrompt(prompt("hello"), {
      fillVariables: true,
      storage: memory(),
      ask: async () => (asked++, null),
      onSelect: (text) => void picked.push(text),
    });
    expect(ok).toBe(true);
    expect(asked).toBe(0);
    expect(picked).toEqual(["hello"]);
  });

  test("placeholders are asked once and the filled body is selected once, with the prompt", async () => {
    const calls: Array<[string, StoredPrompt]> = [];
    let asked = 0;
    const p = prompt("Summarise {{topic}}");
    await pickPrompt(p, {
      fillVariables: true,
      storage: memory(),
      ask: async (names) => (asked++, Object.fromEntries(names.map((n) => [n, "cats"]))),
      onSelect: (text, picked) => void calls.push([text, picked]),
    });
    expect(asked).toBe(1);
    expect(calls).toEqual([["Summarise cats", p]]);
  });

  test("a confirmed pick records one use, after onSelect; a plain pick too", async () => {
    const order: string[] = [];
    const p = prompt("Summarise {{topic}}");
    await pickPrompt(p, {
      fillVariables: true,
      storage: memory(),
      ask: async (names) => Object.fromEntries(names.map((n) => [n, "cats"])),
      onSelect: () => void order.push("select"),
      recordUse: (id) => void order.push(`use:${id}`),
    });
    await pickPrompt(prompt("hi"), { fillVariables: false, ask: async () => null, onSelect: () => void order.push("select"), recordUse: (id) => void order.push(`use:${id}`) });
    expect(order).toEqual(["select", "use:1", "select", "use:1"]);
  });

  test("a cancelled fill records no use", async () => {
    const used: number[] = [];
    await pickPrompt(prompt("Hi {{who}}"), { fillVariables: true, storage: memory(), ask: async () => null, onSelect: () => undefined, recordUse: (id) => void used.push(id) });
    expect(used).toEqual([]);
  });

  test("a recording that throws never blocks the pick", async () => {
    const picked: string[] = [];
    const ok = await pickPrompt(prompt("hi"), { fillVariables: false, ask: async () => null, onSelect: (t) => void picked.push(t), recordUse: () => { throw new Error("offline"); } });
    expect(ok).toBe(true);
    expect(picked).toEqual(["hi"]);
  });

  test("cancelling the fill selects nothing", async () => {
    let selected = 0;
    const ok = await pickPrompt(prompt("Hi {{who}}"), { fillVariables: true, storage: memory(), ask: async () => null, onSelect: () => void selected++ });
    expect(ok).toBe(false);
    expect(selected).toBe(0);
  });

  test("without fillVariables the body goes through untouched", async () => {
    const picked: string[] = [];
    await pickPrompt(prompt("Hi {{who}}"), { fillVariables: false, ask: async () => null, onSelect: (t) => void picked.push(t) });
    expect(picked).toEqual(["Hi {{who}}"]);
  });
});

describe("pickPrompt with an override (inline edit, Use once)", () => {
  test("the edited body is filled once and selected with the saved prompt's attachments", async () => {
    const calls: Array<[string, StoredPrompt]> = [];
    let asked = 0;
    const p = prompt("Old {{a}}");
    await pickPrompt(p, {
      fillVariables: true,
      storage: memory(),
      override: { body: "New {{topic}}", name: "Renamed" },
      ask: async (names) => (asked++, Object.fromEntries(names.map((n) => [n, "cats"]))),
      onSelect: (text, picked) => void calls.push([text, picked]),
    });
    expect(asked).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("New cats");
    expect(calls[0]?.[1]).toMatchObject({ id: 1, name: "Renamed", attachments: p.attachments });
  });

  test("an unsaved edit does not bump usage; an unchanged override does", async () => {
    const used: number[] = [];
    const base = { fillVariables: false, ask: async () => null, onSelect: () => undefined, recordUse: (id: number) => void used.push(id) };
    await pickPrompt(prompt("same"), { ...base, override: { body: "edited" } });
    expect(used).toEqual([]);
    await pickPrompt(prompt("same"), { ...base, override: { body: "same" } });
    expect(used).toEqual([1]);
  });
});
