/** Server-render of the chat's Extra directories dialog: the Lab's editor for a plain chat, a read-only list for a bound one. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

const file = join(import.meta.dir, "ExtraDirectoriesDialog.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const noop = () => {};

describe("ExtraDirectoriesDialog", () => {
  test("a plain chat gets the Lab's editor with its roots, plus Save and Cancel", async () => {
    const html = markup(await renderComponent(file, { roots: [{ path: "/data", access: "read-write" }, { path: "~/docs" }], onSave: noop, onClose: noop }));
    expect(html).toContain('data-testid="extra-directories-dialog"');
    expect(html).toContain('aria-label="Extra directory path"');
    expect(html).toContain("/data");
    expect(html).toContain("Can change files");
    expect(html).toContain("Save");
    expect(html).toContain("Cancel");
  });

  test("a chat bound to a saved agent shows the agent's roots read only: no editor, no Save", async () => {
    const html = markup(await renderComponent(file, { roots: [{ path: "/data", access: "read-write" }], boundTo: "Telegram", onSave: noop, onClose: noop }));
    expect(html).toContain('data-testid="directories-bound-note"');
    expect(html).toContain("Telegram");
    expect(html).toContain("/data");
    expect(html).toContain("Read and write");
    expect(html).not.toContain('aria-label="Extra directory path"');
    expect(html).not.toContain(">Save<");
  });
});
