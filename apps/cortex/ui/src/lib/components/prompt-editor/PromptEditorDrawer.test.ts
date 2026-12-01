/** Server-render of the prompt editor drawer: the core fields, the collapsible sections and their one-line summaries. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { SECTION_COMPONENTS } from "./sections.js";
import { EDITOR_SECTIONS } from "../../prompt-editor-sections.js";
import type { StoredPrompt } from "../../stores/prompt-store.js";

const file = join(import.meta.dir, "PromptEditorDrawer.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

const prompt: StoredPrompt = {
  id: 3,
  name: "Release notes",
  body: "Write notes for {{version}} and {{audience}}",
  type: "task",
  tags: '["release"]',
  attachments: { tools: ["git"], mcpServerIds: [], strategy: "reactive" },
  createdAt: 1,
  updatedAt: 2,
};
const noop = async () => true;

describe("PromptEditorDrawer", () => {
  test("every registry section has a component", () => {
    for (const s of EDITOR_SECTIONS) expect(SECTION_COMPONENTS[s.id]).toBeDefined();
  });

  test("a new prompt opens a dialog with the core fields and both sections collapsed with summaries", async () => {
    const html = markup(await renderComponent(file, { prompt: null, initialType: "persona", onSave: noop, onclose: () => {} }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain("New prompt");
    for (const label of ["Name", "Type", "Prompt", "Tags"]) expect(html).toContain(`>${label}</label>`);
    expect(html).toContain("Tools");
    expect(html).toContain("No tools attached");
    expect(html).toContain("Run settings");
    expect(html).toContain("Keeps the current settings");
    const toggles = html.match(/<button[^>]*aria-controls="ped-sec-[^>]*>/g) ?? [];
    expect(toggles.length).toBe(2);
    expect(toggles.every((t) => t.includes('aria-expanded="false"'))).toBe(true);
    expect(html).toContain("Create prompt");
    expect(html).toContain("Cancel");
    expect(html).toContain("0 characters");
  });

  test("an existing prompt shows its stats, detected variables, badges and summaries", async () => {
    const html = markup(await renderComponent(file, { prompt, onSave: noop, onclose: () => {} }));
    expect(html).toContain("Edit Release notes");
    expect(html).toContain("Save changes");
    expect(html).toContain("{{version}}");
    expect(html).toContain("{{audience}}");
    expect(html).toContain("Brings: git");
    expect(html).toContain("strategy reactive");
    expect(html).toContain('data-testid="section-badge-tools"');
    expect(html).toContain('data-testid="section-badge-run"');
    // Nothing is dirty yet and no error is shown before a save attempt.
    expect(html).not.toContain('role="alert"');
  });

  test("a section's panel is labelled by its header and starts hidden", async () => {
    const html = markup(await renderComponent(file, { prompt: null, onSave: noop, onclose: () => {} }));
    expect(html).toContain('aria-controls="ped-sec-tools"');
    expect(html).toMatch(/id="ped-sec-tools"[^>]*hidden|hidden[^>]*id="ped-sec-tools"/);
  });
});
