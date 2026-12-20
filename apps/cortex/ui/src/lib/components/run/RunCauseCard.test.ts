/**
 * Pin the stacked 2-row "Decisive steps" layout, wrapping header subtitle, and
 * overflow-safe Cause / At fault rules in RunCauseCard.svelte (so the narrow
 * right-side Inspector drawer never crushes descriptions into a vertical noodle).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "RunCauseCard.svelte");

describe("RunCauseCard layout invariants", () => {
  test("Decisive steps uses a stacked 2-row layout instead of a 3-column horizontal grid", async () => {
    const source = await Bun.file(file).text();
    // Must not squeeze detail between fixed left column and auto right column.
    expect(source).not.toMatch(/grid-template-columns:\s*4\.5rem\s+minmax\(0,\s*1fr\)\s+auto/);
    // Top row has Iteration/Run label on the left and event badge pill on the right.
    expect(source).toContain('class="step-top"');
    expect(source).toMatch(/\.step-top\s*\{[^}]*display:\s*flex[^}]*justify-content:\s*space-between/s);
    // Event badge pill never shrinks.
    expect(source).toMatch(/\.ev\s*\{[^}]*flex-shrink:\s*0/s);
    // Detail row takes full width and wraps long tokens cleanly.
    expect(source).toMatch(/\.detail\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(source).toMatch(/\.detail\s*\{[^}]*word-break:\s*break-word/s);
  });

  test("Why it ended header wraps subtitle on its own row instead of truncating with ellipsis", async () => {
    const source = await Bun.file(file).text();
    expect(source).toContain('class="head-top"');
    expect(source).not.toMatch(/\.sum\s*\{[^}]*white-space:\s*nowrap/s);
    expect(source).not.toMatch(/\.sum\s*\{[^}]*text-overflow:\s*ellipsis/s);
    expect(source).toMatch(/\.sum\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  });

  test("Cause and At fault code/text wrap cleanly without horizontal overflow", async () => {
    const source = await Bun.file(file).text();
    expect(source).toMatch(/dd\s+code\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(source).toMatch(/dd\s+code\s*\{[^}]*word-break:\s*break-word/s);
  });

  test("renders header structure when settled and defaultOpen", async () => {
    const html = await renderComponent(file, {
      runId: "01TEST",
      settled: true,
      defaultOpen: true,
      loops: new Set([1, 2]),
      onSelectLoop: () => {},
    });
    expect(html).toContain('data-testid="run-cause-card"');
    expect(html).toContain('class="head-top');
    expect(html).toContain("Why it ended");
    expect(html).toContain("Diagnosing…");
  });
});
