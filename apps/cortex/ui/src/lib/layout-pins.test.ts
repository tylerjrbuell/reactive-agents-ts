/** Layout pins for two overflow defects found in the browser (390px Costs, Evals set column). */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf8");

describe("Costs dashboard stacks in a shrinkable column", () => {
  test("the grid column is minmax(0, 1fr), so wide stat tiles never push the cards past a narrow viewport", () => {
    expect(read("lib/components/costs/CostsDashboard.svelte")).toMatch(/\.cd\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
});

describe("Evals page columns", () => {
  const src = read("routes/evals/+page.svelte");
  test("the narrow layout is a shrinkable single column", () => {
    expect(src).toMatch(/\.cols\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
  test("the new-set field shrinks inside the 260px set column, leaving room for Add", () => {
    expect(src).toMatch(/\.sets\s*\{[^}]*min-width:\s*0/);
    expect(src).toMatch(/\.new\s*>\s*:global\(:first-child\)\s*\{[^}]*min-width:\s*0/);
  });
});
