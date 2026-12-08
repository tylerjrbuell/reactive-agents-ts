// Spawn delegation: model allowlist (schema + decision) and requested-tools honesty.
import { describe, test, expect } from "bun:test";
import { createSpawnAgentTool, createSpawnAgentsTool } from "../src/adapters/agent-tool-adapter.js";
import { reportRequestedTools, resolveSpawnModel } from "../src/adapters/spawn-delegation-guard.js";

const ALLOWED = ["qwen3:14b", "claude-haiku-4-5"] as const;

describe("spawn tools expose `model` only when models are allowed", () => {
  test("default schemas are unchanged: no model parameter", () => {
    expect(createSpawnAgentTool().parameters.map((p) => p.name)).not.toContain("model");
    expect(createSpawnAgentTool([]).parameters.map((p) => p.name)).not.toContain("model");
    expect(createSpawnAgentsTool().parameters.find((p) => p.name === "tasks")?.items).toEqual({
      type: "object",
      properties: {
        access: { type: "string", enum: ["inherit", "read-only"] },
        background: {
          type: "boolean",
          description:
            "start the child and return its id at once; before you answer, call manage-agents with action await to collect the result",
        },
      },
    });
  });

  test("spawn-agent gains an enumerated model parameter", () => {
    const model = createSpawnAgentTool(ALLOWED).parameters.find((p) => p.name === "model");
    expect(model?.type).toBe("string");
    expect(model?.required).toBe(false);
    expect(model?.enum).toEqual([...ALLOWED]);
    expect(model?.description).toContain("qwen3:14b");
  });

  test("spawn-agents lists the allowed models for each agent", () => {
    const tasks = createSpawnAgentsTool(ALLOWED).parameters.find((p) => p.name === "tasks");
    expect(tasks?.items?.properties?.model).toEqual({ type: "string", enum: [...ALLOWED] });
    expect(tasks?.items?.properties?.access).toEqual({ type: "string", enum: ["inherit", "read-only"] });
    expect(tasks?.description).toContain("claude-haiku-4-5");
  });
});

describe("resolveSpawnModel", () => {
  test("no model asked: ok, child inherits the parent's", () => {
    expect(resolveSpawnModel(ALLOWED, undefined)).toEqual({ ok: true });
    expect(resolveSpawnModel(undefined, undefined)).toEqual({ ok: true });
  });
  test("an allowed id passes through", () => {
    expect(resolveSpawnModel(ALLOWED, "qwen3:14b")).toEqual({ ok: true, model: "qwen3:14b" });
  });
  test("a model outside the list is refused, naming it and the list", () => {
    const d = resolveSpawnModel(ALLOWED, "gpt-9");
    expect(d.ok).toBe(false);
    if (!d.ok) {
      expect(d.refusal).toContain('"gpt-9"');
      expect(d.refusal).toContain("qwen3:14b, claude-haiku-4-5");
    }
  });
  test("match is case-exact", () => {
    expect(resolveSpawnModel(ALLOWED, "QWEN3:14B").ok).toBe(false);
  });
  test("without an allowlist a requested model is refused (no free-text model)", () => {
    expect(resolveSpawnModel(undefined, "qwen3:14b").ok).toBe(false);
    expect(resolveSpawnModel([], "qwen3:14b").ok).toBe(false);
  });
});

describe("reportRequestedTools", () => {
  test("all available: no note", () => {
    const r = reportRequestedTools(["web-search"], ["web-search", "file-read"]);
    expect(r).toEqual({ granted: ["web-search"], unavailable: [], allUnavailable: false });
  });
  test("partial miss: named in the note, spawn proceeds", () => {
    const r = reportRequestedTools(["web-search", "shell-execute"], ["web-search"]);
    expect(r.unavailable).toEqual(["shell-execute"]);
    expect(r.allUnavailable).toBe(false);
    expect(r.note).toContain("shell-execute");
    expect(r.note).toContain("started with: web-search");
  });
  test("every request unavailable: flagged so the caller refuses the spawn", () => {
    const r = reportRequestedTools(["a", "b"], ["c"]);
    expect(r.allUnavailable).toBe(true);
    expect(r.note).toContain("not started");
  });
  test("no tools requested: nothing to report", () => {
    expect(reportRequestedTools(undefined, ["x"]).note).toBeUndefined();
  });
});
