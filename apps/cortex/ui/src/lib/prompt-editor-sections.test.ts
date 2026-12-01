import { describe, expect, test } from "bun:test";
import { EDITOR_SECTIONS, sectionSummaries } from "./prompt-editor-sections.js";
import { emptyDraft, type PromptDraft } from "./prompt-editor-state.js";

const draft = (a: Partial<PromptDraft["attachments"]>): PromptDraft => ({ ...emptyDraft(), attachments: { tools: [], mcpServerIds: [], ...a } });

describe("editor section registry", () => {
  test("lists tools then run settings, each closed by default", () => {
    expect(EDITOR_SECTIONS.map((s) => s.id)).toEqual(["tools", "run"]);
    expect(EDITOR_SECTIONS.every((s) => s.defaultOpen === false)).toBe(true);
    expect(new Set(EDITOR_SECTIONS.map((s) => s.id)).size).toBe(EDITOR_SECTIONS.length);
  });

  test("an empty draft says so and badges nothing", () => {
    const rows = sectionSummaries(emptyDraft());
    expect(rows.map((r) => [r.id, r.summary, r.badge])).toEqual([
      ["tools", "No tools attached", 0],
      ["run", "Keeps the current settings", 0],
    ]);
  });

  test("tools summary names tools and servers (by label), badge counts both, run hints stay out of it", () => {
    const rows = sectionSummaries(draft({ tools: ["git", "web"], mcpServerIds: ["s1"], strategy: "reactive" }), (id) => (id === "s1" ? "Notion" : id));
    const tools = rows.find((r) => r.id === "tools")!;
    expect(tools.summary).toBe("Brings: git, web, Notion");
    expect(tools.badge).toBe(3);
  });

  test("run summary lists strategy, provider, model, workspace and skills; badge counts them", () => {
    const rows = sectionSummaries(draft({ strategy: "reactive", provider: "anthropic", model: "m", workspace: "/w", skills: { paths: ["./s"], activate: ["review"] } }));
    const run = rows.find((r) => r.id === "run")!;
    expect(run.summary).toBe("strategy reactive, provider anthropic, model m, workspace /w, skills review, ./s");
    expect(run.badge).toBe(5);
  });
});
