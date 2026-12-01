/** Server-render of the Builder's disclosure + schema budget field. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

const file = join(import.meta.dir, "ToolDisclosureField.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const render = async (rawConfig: Record<string, unknown>) => markup(await renderComponent(file, { rawConfig, tools: [] }));

describe("ToolDisclosureField", () => {
  test("default config: Auto is selected, the budget is empty with the framework default as placeholder", async () => {
    const html = await render({});
    expect(html).toContain("Tool disclosure");
    expect(html).toContain("Auto (default)");
    expect(html).not.toContain("Tier default");
    expect(html).toContain("Schema budget (tokens)");
    expect(html).toContain('placeholder="4000"');
    expect(html).toContain("empty = 4000");
    expect(html).toContain('aria-invalid="false"');
  });

  test("a saved legacy index loads as Auto without any error", async () => {
    const html = await render({ tools: { disclosure: "index" } });
    expect(html).toContain("Auto (default)");
    expect(html).toContain("Disclosure: auto,");
    expect(html).not.toContain('role="alert"');
  });

  test("a stored budget fills the field and the summary", async () => {
    const html = await render({ tools: { schemaBudget: 2500 } });
    expect(html).toContain('value="2500"');
    expect(html).toContain("budget 2500 tokens");
  });

  test("a stored budget under 500 shows the inline error", async () => {
    const html = await render({ tools: { schemaBudget: 100 } });
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("500 or more");
  });

  test("All disables the budget field and says it is unused", async () => {
    const html = await render({ tools: { disclosure: "all" } });
    expect(html).toContain("disabled");
    expect(html).toContain("budget is not used");
  });
});
