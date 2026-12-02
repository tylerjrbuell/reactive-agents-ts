/** Server-render of the Extra directories editor: rows, the read-write warning badge, problems and the add row. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

const file = join(import.meta.dir, "AdditionalRootsField.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const noop = () => {};

describe("AdditionalRootsField", () => {
  test("lists each directory; only a read-write one carries the Can change files badge", async () => {
    const html = markup(await renderComponent(file, { id: "r", roots: [{ path: "/data", access: "read-write" }, { path: "~/Downloads" }], onChange: noop }));
    expect(html).toContain("/data");
    expect(html).toContain("~/Downloads");
    expect(html.match(/Can change files/g)?.length).toBe(1);
    expect(html).toContain('aria-label="Extra directory path"');
  });

  test("an empty list shows only the add row, and a bad path shows its problem", async () => {
    const empty = markup(await renderComponent(file, { id: "r", roots: [], onChange: noop }));
    expect(empty).not.toContain("Can change files");
    expect(empty).toContain('data-action="add"');
    expect(empty).not.toContain("<ul");
    const bad = markup(await renderComponent(file, { id: "r", roots: [{ path: "rel/dir" }], onChange: noop }));
    expect(bad).toContain("is relative");
  });

  test("the row cannot outgrow its card because the framework's ListField caps its own track; the field adds no override", () => {
    const css = readFileSync(file, "utf8");
    expect(css).not.toMatch(/:global\(\.(list|add)\b/);
    const framework = readFileSync(join(import.meta.dir, "../../../../../../packages/svelte/src/components/ListField.svelte"), "utf8");
    expect(framework).toMatch(/\.list\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
});
