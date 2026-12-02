/** Style pin: the editor's grids cap each track so a long nowrap summary ellipsizes instead of widening the drawer. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (name: string): string => readFileSync(join(import.meta.dir, name), "utf8");

describe("prompt editor overflow", () => {
  test("every grid that holds fields or section headers uses a minmax(0, 1fr) track", () => {
    const drawer = read("PromptEditorDrawer.svelte");
    expect(drawer).toMatch(/\.ped\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(drawer).toMatch(/\.sections\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    const fields = read("PromptTextFields.svelte");
    expect(fields).toMatch(/\.ptf\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(fields).toMatch(/\.body-block\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });

  test("the collapsed summary ellipsizes", () => {
    expect(read("PromptEditorSection.svelte")).toMatch(/\.summary\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
  });
});
