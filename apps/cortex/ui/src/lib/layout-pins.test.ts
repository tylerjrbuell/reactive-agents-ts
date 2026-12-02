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

describe("Run inspector panel never outgrows its column", () => {
  const insp = read("lib/components/run/RunInspector.svelte");
  test("the panel grid and the scrolling content grid both use a minmax(0, 1fr) column", () => {
    expect(insp).toMatch(/\.insp\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(insp).toMatch(/\.content\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
  test("Summary configuration values and tool rows shrink and wrap", () => {
    const ov = read("lib/components/RunOverview.svelte");
    expect(ov).toMatch(/dl\s*\{[^}]*grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)/);
    expect(ov).toMatch(/\.tools\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(ov).toMatch(/\.tname\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });
  test("cost bar rows let the token detail column shrink and wrap", () => {
    const cb = read("lib/components/costs/CostBars.svelte");
    expect(cb).toMatch(/ul\s*\{[^}]*minmax\(0,\s*auto\)/);
    expect(cb).toMatch(/\.tok\s*\{[^}]*white-space:\s*normal/);
  });
});

describe("Implicit auto grid columns are named minmax(0, 1fr) where long content stacks", () => {
  const cases: [string, RegExp][] = [
    ["lib/components/RunDetail.svelte", /\.left\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/],
    ["routes/+page.svelte", /\.beacon\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/],
    ["routes/settings/+page.svelte", /\.st-col\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/],
    ["lib/components/failures/FailureDashboard.svelte", /\.fd\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/],
  ];
  for (const [file, re] of cases) test(file, () => expect(read(file)).toMatch(re));
});

describe("Phone layouts", () => {
  test("the page header wraps its actions below the title", () => {
    expect(read("lib/components/kit/PageHeader.svelte")).toMatch(/\.cx-page-h\s*\{[^}]*flex-wrap:\s*wrap/);
  });
  test("the runs table drops columns at 600px and lets the run sub-line wrap", () => {
    const t = read("lib/components/runs/RunsTable.svelte");
    expect(t).toMatch(/@media \(max-width: 600px\)/);
    expect(t).toMatch(/\.sub\s*\{[^}]*flex-wrap:\s*wrap/);
  });
  test("the tool failure table uses a fixed layout at 600px so error text wraps", () => {
    expect(read("lib/components/failures/ToolFailureTable.svelte")).toMatch(/@media \(max-width: 600px\)[\s\S]*table-layout:\s*fixed/);
  });
  test("the Lab builder stacks its section list above the form at 700px", () => {
    expect(read("lib/components/lab/BuilderTab.svelte")).toMatch(/@media \(max-width: 700px\)[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
  test("the run header title row wraps and the budget chip never wraps its text", () => {
    const h = read("lib/components/run/RunHeader.svelte");
    expect(h).toMatch(/\.title\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(h).toMatch(/\.budget-stop\s*\{[^}]*white-space:\s*nowrap/);
  });
  test("an expectation row wraps and the value keeps a minimum width", () => {
    const e = read("lib/components/evals/ExpectationsEditor.svelte");
    expect(e).toMatch(/\.row\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(e).toMatch(/\.val\s*\{[^}]*flex:\s*1 1 140px/);
  });
  test("the record field's value Select sits in a fixed-width cell, because the Select fills its parent", () => {
    expect(read("lib/components/ListField.svelte")).not.toMatch(/<Select[^>]*class="[^"]*\bw-24\b/);
  });
  test("a trend table scrolls inside its disclosure", () => {
    expect(read("lib/components/evals/EvalTrend.svelte")).toMatch(/\.tbl table\s*\{[^}]*overflow-x:\s*auto/);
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
