import { describe, expect, it } from "bun:test";
import {
  actionLine,
  applyPromptImport,
  exportFileName,
  exportIds,
  exportPromptFile,
  importWriteCount,
  importedToast,
  planSummary,
  previewPromptImport,
  problemLines,
  transferFailureLines,
  unsatisfiedNotes,
  type ImportPlanView,
} from "./prompt-transfer.js";

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

const plan: ImportPlanView = {
  collision: "rename",
  counts: { create: 1, skip: 1, rename: 1, overwrite: 0 },
  items: [
    { action: "create", name: "A", finalName: "A", type: "task", unsatisfied: [{ kind: "tool", name: "ghost" }, { kind: "mcp-server", name: "jira" }], attachedByName: [] },
    { action: "rename", name: "B", finalName: "B (2)", type: "snippet", unsatisfied: [{ kind: "tool", name: "ghost" }, { kind: "strategy", name: "x" }], attachedByName: ["github"] },
    { action: "skip", name: "C", finalName: "C", type: "snippet", unsatisfied: [{ kind: "provider", name: "never-listed" }], attachedByName: [] },
  ],
};

describe("prompt-transfer calls", () => {
  it("export returns the file text, and ids are sent only when given", async () => {
    let sent = "";
    const f = async (_u: string, i: RequestInit) => {
      sent = String(i.body);
      return new Response(JSON.stringify({ format: "cortex-prompts", version: 1, prompts: [] }));
    };
    const all = await exportPromptFile(undefined, f);
    expect(sent).toBe("{}");
    expect(all.ok && JSON.parse(all.value).format).toBe("cortex-prompts");
    await exportPromptFile([3], f);
    expect(JSON.parse(sent)).toEqual({ ids: [3] });
  });

  it("preview and apply read the plan; a refused file carries the reason and per-prompt problems", async () => {
    const wirePlan = { collision: "skip", counts: { create: 1, skip: 0, rename: 0, overwrite: 0 }, items: [{ action: "create", name: "A", finalName: "A", type: "task", unsatisfied: [{ kind: "tool", name: "t" }, { kind: "bogus", name: "z" }], attachedByName: [] }] };
    const p = await previewPromptImport("x", "skip", json(200, { plan: wirePlan, problems: [{ position: 2, message: "bad" }] }));
    expect(p.ok && p.value.plan.items[0]?.unsatisfied).toEqual([{ kind: "tool", name: "t" }]);
    expect(p.ok && p.value.problems).toEqual([{ position: 2, message: "bad" }]);
    const a = await applyPromptImport("x", "skip", json(200, { plan: wirePlan, outcome: { created: 1, renamed: 0, overwritten: 0, skipped: 0 }, problems: [] }));
    expect(a.ok && a.value.outcome.created).toBe(1);
    const bad = await previewPromptImport("x", "skip", json(422, { error: "The file is not valid JSON.", reason: "not-json" }));
    expect(bad).toMatchObject({ ok: false, error: "The file is not valid JSON.", reason: "not-json" });
    const unreachable = await previewPromptImport("x", "skip", async () => {
      throw new Error("offline");
    });
    expect(unreachable).toMatchObject({ ok: false, error: "offline" });
  });
});

describe("prompt-transfer view rules", () => {
  it("names the export file and picks the ids: selected, else all", () => {
    expect(exportFileName(undefined, new Date("2026-12-01T10:00:00Z"))).toBe("cortex-prompts-2026-12-01.json");
    expect(exportFileName("Release Notes: v2!")).toBe("release-notes-v2.prompt.json");
    expect(exportFileName("???")).toBe("prompt.prompt.json");
    const all = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(exportIds(new Set([2, 9]), all)).toEqual([2]);
    expect(exportIds(new Set(), all)).toEqual([1, 2, 3]);
  });

  it("words the plan", () => {
    expect(planSummary(plan.counts)).toBe("1 new, 1 saved under a new name, 1 skipped");
    expect(planSummary({ create: 0, skip: 0, rename: 0, overwrite: 0 })).toBe("Nothing to import");
    expect(importWriteCount(plan.counts)).toBe(2);
    expect(plan.items.map(actionLine)).toEqual(["New prompt", "Saved as “B (2)”", "Skipped: a prompt with this name is saved"]);
  });

  it("groups unsatisfied attachments once each, leaves out skipped prompts", () => {
    expect(unsatisfiedNotes(plan)).toEqual([
      { label: "Tools or toolsets not on this machine", items: ["ghost"] },
      { label: "MCP servers not saved here", items: ["jira"] },
      { label: "Strategies this Cortex does not offer", items: ["x"] },
    ]);
  });

  it("words problems, the applied toast and failures", () => {
    expect(problemLines([{ position: 3, name: "N", message: "The prompt text is empty." }, { position: 4, message: "Not a prompt object." }])).toEqual([
      "Prompt 3 (N): The prompt text is empty.",
      "Prompt 4: Not a prompt object.",
    ]);
    expect(importedToast({ created: 2, renamed: 0, overwritten: 1, skipped: 1 })).toEqual({ title: "Imported 3 prompts", message: "2 new, 1 replaced, 1 skipped" });
    expect(importedToast({ created: 0, renamed: 0, overwritten: 0, skipped: 2 }).title).toBe("Nothing imported");
    expect(transferFailureLines({ error: "None can import.", problems: [{ position: 1, message: "bad" }] })).toEqual(["None can import.", "Prompt 1: bad"]);
  });
});
