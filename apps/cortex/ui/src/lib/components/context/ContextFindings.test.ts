/** A run with many findings shows the worst few and a disclosure for the rest. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ContextFinding } from "../../context-attribution.js";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "ContextFindings.svelte");
const finding = (n: number): ContextFinding => ({ id: `f${n}`, rule: "duplicate-result", severity: "warn", callId: n, iteration: n, message: `finding number ${n}` });
const render = async (n: number): Promise<string> =>
  (await renderComponent(file, { findings: Array.from({ length: n }, (_, i) => finding(i + 1)), onInspect: () => {} })).replace(/<!--[^]*?-->/g, "");

describe("ContextFindings", () => {
  test("65 findings render 5 and a 'Show all 65' control", async () => {
    const html = await render(65);
    expect(html.match(/data-rule="duplicate-result"/g)?.length).toBe(5);
    expect(html).toContain("Show all 65 findings");
    expect(html).toContain("finding number 5<");
    expect(html).not.toContain("finding number 6<");
  });

  test("5 or fewer findings show all with no disclosure", async () => {
    const html = await render(5);
    expect(html.match(/data-rule="duplicate-result"/g)?.length).toBe(5);
    expect(html).not.toContain("Show all");
  });
});
