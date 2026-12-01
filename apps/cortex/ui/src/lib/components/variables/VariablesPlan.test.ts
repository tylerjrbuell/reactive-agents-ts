/** Server-render of the shared variables plan block and the places that host it. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { VariablesPlanView } from "../../variables-transfer.js";

const planFile = join(import.meta.dir, "VariablesPlan.svelte");
const exportModal = join(import.meta.dir, "..", "AgentExportModal.svelte");
const importNotes = join(import.meta.dir, "..", "lab", "AgentImportNotes.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");

const counts = { create: 0, same: 0, keep: 0, overwrite: 0, rename: 0, skip: 0, map: 0, "needs-value": 0, missing: 0 };
const plan: VariablesPlanView = {
  items: [
    { name: "company", action: "create", finalName: "company", type: "string", secret: false, bundled: true, value: "Acme", description: "", collides: false },
    { name: "tone", action: "keep", finalName: "tone", type: "string", secret: false, bundled: true, value: "casual", existingValue: "formal", description: "", collides: true },
    { name: "GH", action: "needs-value", finalName: "GH", type: "string", secret: true, bundled: true, description: "", collides: false },
    { name: "ghost", action: "missing", finalName: "ghost", type: "string", secret: false, bundled: false, description: "", collides: false },
  ],
  uses: [
    { name: "company", satisfiedBy: "missing" },
    { name: "date", satisfiedBy: "builtin", type: "string" },
    { name: "own", satisfiedBy: "agent" },
    { name: "tone", satisfiedBy: "global", type: "string" },
  ],
  counts,
  renames: [],
  notes: ["\"nope\" is not a variable here, so \"x\" was not mapped to it."],
  mapTargets: ["org"],
};

describe("VariablesPlan", () => {
  test("reports how each referenced variable is satisfied: agent, global, built-in, missing", async () => {
    const html = markup(await renderComponent(planFile, { plan }));
    expect(html).toContain('aria-label="Variables"');
    expect(html).toContain("not defined here");
    expect(html).toContain("built-in");
    expect(html).toContain("set by the agent");
    expect(html).toContain("global variable");
  });

  test("shows each action, a collision's two values, and never a secret's value", async () => {
    const html = markup(await renderComponent(planFile, { plan }));
    expect(html).toContain("Will be created");
    expect(html).toContain("Keeps your value");
    expect(html).toContain("Needs a value here");
    expect(html).toContain("Not defined");
    expect(html).toContain("formal");
    expect(html).toContain("casual");
    expect(html).toContain("{{secret.GH}}");
    expect(html).toContain("A file never carries a secret's value.");
    expect(html).toContain("is not a variable here");
  });

  test("with a handler each decidable variable has a labelled choice; secrets and satisfied ones have none", async () => {
    const html = markup(await renderComponent(planFile, { plan, onchoose: () => {} }));
    expect(html).toContain('aria-label="What to do with company"');
    expect(html).toContain('aria-label="What to do with tone"');
    expect(html).toContain('aria-label="What to do with ghost"');
    expect(html).not.toContain('aria-label="What to do with GH"');
    const readOnly = markup(await renderComponent(planFile, { plan }));
    expect(readOnly).not.toContain("What to do with");
  });
});

describe("hosts", () => {
  test("the agent export modal offers an Include referenced variables switch, off by default, saying secrets are excluded", async () => {
    const html = markup(await renderComponent(exportModal, { config: {}, name: "bot", onClose: () => {} }));
    expect(html).toContain("Include referenced variables");
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("Secrets are never included");
  });

  test("the agent import notes show the variables plan beside the other notes", async () => {
    const html = markup(
      await renderComponent(importNotes, { fileName: "a.agent.json", notes: [], text: "{}", plan, onImported: () => {}, onClose: () => {} }),
    );
    expect(html).toContain("Imported a.agent.json");
    expect(html).toContain('data-testid="variables-plan"');
    expect(html).toContain("Save variables");
  });
});
