import { describe, expect, test } from "bun:test";
import { applyRunHints, hasRunHints, linesOf, normalizeRunHints, undoRunHints, withRunHints, type PromptRunHints, type RunHintAvailability } from "./prompt-run-hints.js";

const cfg = { strategy: "reactive", provider: "ollama", model: "qwen3:4b", workspace: "", skills: { paths: [] as string[] } };

describe("normalizeRunHints", () => {
  test("keeps set hints, trims, and reads anything malformed or empty as unset", () => {
    expect(normalizeRunHints({ strategy: " plan-execute-reflect ", provider: 4, model: "", workspace: "/w", skills: { paths: [" a ", "a", 2], activate: ["r"] } })).toEqual({
      strategy: "plan-execute-reflect",
      workspace: "/w",
      skills: { paths: ["a"], activate: ["r"] },
    });
    expect(normalizeRunHints({ skills: { paths: [], activate: [] } })).toEqual({});
    expect(normalizeRunHints({})).toEqual({});
  });

  test("hasRunHints is true only when something is set", () => {
    expect(hasRunHints({})).toBe(false);
    expect(hasRunHints({ model: "m" })).toBe(true);
    expect(hasRunHints({ skills: { paths: [], activate: ["r"] } })).toBe(true);
  });
});

describe("applyRunHints", () => {
  test("unset hints change nothing", () => {
    const r = applyRunHints(cfg, {});
    expect(r.patch).toBeNull();
    expect(r.changes).toEqual([]);
    expect(r.summary).toEqual([]);
    expect(r.skipped).toEqual([]);
  });

  test("a set hint overrides only its own field and words the change", () => {
    const r = applyRunHints(cfg, { strategy: "plan-execute-reflect", model: "qwen3:14b" });
    expect(r.patch).toEqual({ strategy: "plan-execute-reflect", model: "qwen3:14b" });
    expect(r.summary).toEqual(["strategy plan-execute-reflect", "model qwen3:14b"]);
  });

  test("a hint equal to the current value is not a change (idempotent)", () => {
    const first = applyRunHints(cfg, { strategy: "plan-execute-reflect", skills: { paths: ["./s"], activate: ["r"] } });
    const again = applyRunHints({ ...cfg, ...first.patch }, { strategy: "plan-execute-reflect", skills: { paths: ["./s"], activate: ["r"] } });
    expect(again.patch).toBeNull();
    expect(again.summary).toEqual([]);
  });

  test("skills are unioned, never removed, keeping the config's other skill options", () => {
    const r = applyRunHints({ skills: { paths: ["./mine"], activate: ["a"], global: true } }, { skills: { paths: ["./mine", "./new"], activate: ["b"] } });
    expect(r.patch?.skills).toEqual({ paths: ["./mine", "./new"], activate: ["a", "b"], global: true });
    expect(r.addedSkills).toEqual({ paths: ["./new"], activate: ["b"] });
    expect(r.summary).toEqual(["skills b, ./new"]);
  });

  test("a provider with no API key is skipped and named, and its model is skipped with it", () => {
    const avail: RunHintAvailability = { providerBlocks: { anthropic: "no API key configured (ANTHROPIC_API_KEY)" } };
    const r = applyRunHints(cfg, { provider: "anthropic", model: "claude-sonnet-5-5", strategy: "reactive" }, avail);
    expect(r.patch).toBeNull();
    expect(r.skipped).toEqual(["provider anthropic (no API key configured (ANTHROPIC_API_KEY))", "model claude-sonnet-5-5 (provider anthropic is not available)"]);
  });

  test("a model alone applies to the provider in hand; with an available provider both apply", () => {
    expect(applyRunHints(cfg, { model: "qwen3:14b" }).patch).toEqual({ model: "qwen3:14b" });
    const r = applyRunHints(cfg, { provider: "openai", model: "gpt-x" }, { providerBlocks: {} });
    expect(r.patch).toEqual({ provider: "openai", model: "gpt-x" });
    expect(r.summary).toEqual(["provider openai", "model gpt-x"]);
  });

  test("an unknown strategy is skipped; with no strategy list loaded it is applied", () => {
    const strategies = new Set(["reactive", "plan-execute-reflect"]);
    const r = applyRunHints(cfg, { strategy: "made-up", workspace: "/w" }, { strategies });
    expect(r.patch).toEqual({ workspace: "/w" });
    expect(r.skipped).toEqual(["strategy made-up (not a known strategy)"]);
    expect(applyRunHints(cfg, { strategy: "made-up" }).patch).toEqual({ strategy: "made-up" });
  });

  test("a workspace the server refused is skipped with its reason", () => {
    const r = applyRunHints(cfg, { workspace: "/nope" }, { workspaceProblems: { "/nope": "directory does not exist" } });
    expect(r.patch).toBeNull();
    expect(r.skipped).toEqual(["workspace /nope (directory does not exist)"]);
  });

  test("tolerates a config with malformed fields", () => {
    const r = applyRunHints({ strategy: 3, skills: "x" }, { strategy: "reactive", skills: { paths: ["p"], activate: [] } });
    expect(r.patch).toEqual({ strategy: "reactive", skills: { paths: ["p"] } });
  });
});

describe("withRunHints (the editor's one change rule)", () => {
  const base: PromptRunHints & { tools: string[]; mcpServerIds: string[] } = { tools: ["git"], mcpServerIds: [], strategy: "reactive", provider: "ollama", model: "qwen3:4b" };

  test("sets a hint and keeps everything else", () => {
    expect(withRunHints(base, { workspace: "/w" })).toEqual({ ...base, workspace: "/w" });
  });

  test("a blank value clears the hint (the key goes away)", () => {
    const out = withRunHints(base, { strategy: "  " });
    expect(out).not.toHaveProperty("strategy");
    expect(out.provider).toBe("ollama");
  });

  test("clearing or switching the provider drops the model, which belonged to it", () => {
    expect(withRunHints(base, { provider: "" })).not.toHaveProperty("model");
    expect(withRunHints(base, { provider: "openai" })).not.toHaveProperty("model");
    expect(withRunHints(base, { provider: "openai", model: "gpt-x" }).model).toBe("gpt-x");
    expect(withRunHints(base, { provider: "ollama" }).model).toBe("qwen3:4b");
  });

  test("skills with nothing in them are removed", () => {
    expect(withRunHints({ ...base, skills: { paths: ["p"], activate: [] } }, { skills: { paths: [], activate: [] } })).not.toHaveProperty("skills");
    expect(withRunHints(base, { skills: { paths: ["p"], activate: [] } }).skills).toEqual({ paths: ["p"], activate: [] });
  });
});

describe("linesOf", () => {
  test("one item per non-blank line, trimmed", () => {
    expect(linesOf(" a \n\n b\n")).toEqual(["a", "b"]);
    expect(linesOf("")).toEqual([]);
  });
});

describe("undoRunHints", () => {
  test("restores the previous values of the fields the pick changed, and removes only the skills it added", () => {
    const r = applyRunHints(cfg, { strategy: "plan-execute-reflect", workspace: "/w", skills: { paths: ["./s"], activate: ["r"] } });
    const now = { ...cfg, ...r.patch };
    expect({ ...now, ...undoRunHints(now, r) }).toEqual({ ...cfg, skills: { paths: [] } });
  });

  test("a field the user changed since the pick is left alone", () => {
    const r = applyRunHints(cfg, { strategy: "plan-execute-reflect", model: "qwen3:14b" });
    const later = { ...cfg, ...r.patch, strategy: "react-then-mine" };
    expect(undoRunHints(later, r)).toEqual({ model: "qwen3:4b" });
  });

  test("fields the pick did not change are never in the undo patch", () => {
    const r = applyRunHints(cfg, { strategy: "reactive", model: "qwen3:14b" });
    expect(Object.keys(undoRunHints({ ...cfg, ...r.patch }, r))).toEqual(["model"]);
  });

  test("skills the user added after the pick stay", () => {
    const r = applyRunHints(cfg, { skills: { paths: ["./s"], activate: [] } });
    const later = { ...cfg, skills: { paths: ["./s", "./mine"] } };
    expect(undoRunHints(later, r).skills).toEqual({ paths: ["./mine"] });
  });

  test("an unset previous value is restored as an empty string, the PATCH way to clear it", () => {
    const r = applyRunHints({}, { workspace: "/w" });
    expect(undoRunHints({ workspace: "/w" }, r)).toEqual({ workspace: "" });
  });
});
