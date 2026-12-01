/** Donut guards: SVG text renders at the ring's scale (nothing under 11px), and its class is not a Tailwind utility. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(import.meta.dir, "ContextBreakdown.svelte"), "utf8");
const num = (re: RegExp): number => Number(re.exec(src)?.[1]);

describe("ContextBreakdown donut", () => {
  test("every SVG text renders at 11px or more", () => {
    const scale = num(/\.donut \{ width: (\d+)px/) / num(/viewBox="0 0 (\d+) /);
    for (const cls of ["big", "small"]) {
      const units = num(new RegExp(`\\.${cls} \\{[^}]*font-size: ([\\d.]+)px`));
      expect(units * scale).toBeGreaterThanOrEqual(11);
    }
  });

  test("the svg class is not Tailwind's `ring` utility (it would add a blue 3px frame)", () => {
    expect(src).not.toMatch(/<svg class="ring"/);
  });
});
