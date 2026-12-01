/** Server-render of the import preview and the import drawer shell. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { ImportPlanView } from "../../prompt-transfer.js";

const planFile = join(import.meta.dir, "PromptImportPlan.svelte");
const drawerFile = join(import.meta.dir, "PromptImportDrawer.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

const plan: ImportPlanView = {
  collision: "rename",
  counts: { create: 1, skip: 1, rename: 1, overwrite: 0 },
  items: [
    { action: "create", name: "Fresh", finalName: "Fresh", type: "task", unsatisfied: [{ kind: "tool", name: "ghost-set" }, { kind: "mcp-server", name: "jira" }], attachedByName: [] },
    { action: "rename", name: "Dup", finalName: "Dup (2)", type: "snippet", unsatisfied: [], attachedByName: ["github"] },
    { action: "skip", name: "Same", finalName: "Same", type: "snippet", unsatisfied: [{ kind: "provider", name: "hidden-from-skipped" }], attachedByName: [] },
  ],
};

describe("PromptImportPlan", () => {
  test("shows the summary, what each prompt becomes, and the attachments this machine lacks", async () => {
    const html = markup(await renderComponent(planFile, { plan, problems: [{ position: 4, name: "Bad", message: "The prompt text is empty." }] }));
    expect(html).toContain("1 new, 1 saved under a new name, 1 skipped");
    expect(html).toContain("Fresh");
    expect(html).toContain("Saved as “Dup (2)”");
    expect(html).toContain("Skipped: a prompt with this name is saved");
    expect(html).toContain("Attached to your “github” MCP server by name.");
    expect(html).toContain("Tools or toolsets not on this machine");
    expect(html).toContain("ghost-set");
    expect(html).toContain("jira");
    // A skipped prompt writes nothing, so its attachments are not reported.
    expect(html).not.toContain("hidden-from-skipped");
    expect(html).toContain("Prompt 4 (Bad): The prompt text is empty.");
  });

  test("with nothing unsatisfied and no problems, those blocks are absent", async () => {
    const clean: ImportPlanView = { collision: "skip", counts: { create: 1, skip: 0, rename: 0, overwrite: 0 }, items: [{ action: "create", name: "A", finalName: "A", type: "task", unsatisfied: [], attachedByName: [] }] };
    const html = markup(await renderComponent(planFile, { plan: clean }));
    expect(html).not.toContain("import-unsatisfied");
    expect(html).not.toContain("import-problems");
  });
});

describe("PromptImportDrawer", () => {
  test("opens a dialog with a file picker, a paste box, the collision choice and a disabled Preview", async () => {
    const html = markup(await renderComponent(drawerFile, { onImported: () => {}, onclose: () => {} }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain("Import prompts");
    expect(html).toContain("Choose a file");
    expect(html).toContain("Prompt file text");
    expect(html).toContain("When a prompt with the same name is already saved");
    expect(html).toContain("Skip it");
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="prompt-import-preview"|<button[^>]*data-testid="prompt-import-preview"[^>]*disabled/);
  });
});
