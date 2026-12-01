/** Server-render of the picker's inline prompt editor: shared text fields, the two actions and the shortcut hint. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";
import type { StoredPrompt } from "../stores/prompt-store.js";

const file = join(import.meta.dir, "PromptInlineEdit.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const prompt: StoredPrompt = { id: 3, name: "Release notes", body: "Write notes for {{version}}", type: "task", tags: "", attachments: { tools: ["git"], mcpServerIds: [] }, createdAt: 1, updatedAt: 2 };

describe("PromptInlineEdit", () => {
  test("renders the name and prompt fields with count and detected variables", async () => {
    const html = markup(await renderComponent(file, { prompt, onUseOnce: () => {}, onSave: async () => true, onCancel: () => {} }));
    expect(html).toContain('value="Release notes"');
    expect(html).toContain("Write notes for {{version}}");
    expect(html).toContain(">Name</label>");
    expect(html).toContain(">Prompt</label>");
    expect(html).toContain('data-testid="body-stats"');
    expect(html).toContain("{{version}}");
  });

  test("Use once is the primary action next to Save and use and Cancel, with a shortcut hint", async () => {
    const html = markup(await renderComponent(file, { prompt, onUseOnce: () => {}, onSave: async () => true, onCancel: () => {} }));
    expect(html).toContain("Use once");
    expect(html).toContain("Save and use");
    expect(html).toContain("Cancel");
    expect(html).toContain("Ctrl+Enter");
    expect(html).toContain('aria-label="Edit Release notes"');
  });
});
