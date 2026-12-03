import { describe, expect, it } from "bun:test";
// Sätteri is the Markdown processor Astro runs the docs through (a dependency of astro).
import { markdownToHtml, mdxToJs } from "satteri";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_CELL_CHARS, PINNED_TABLES, cellKey, isPinnedTable, loadDocSources, longCells, parseTables, splitRow } from "../scripts/table-cells";
import { sourceToAgentMarkdown } from "../src/agent-docs/page-markdown";
// The plugin is plain ESM (astro.config.mjs imports it), so it has no types.
// @ts-ignore untyped .mjs module
import { PROSE_CELL_CHARS, STICKY_MAX_COLS, STICKY_MIN_ROWS, classifyTable, readableTablesPlugin } from "../src/readable-tables.mjs";
import allowlist from "./table-cell-allowlist.json";

/**
 * Table readability gate.
 *
 * A paragraph in a table cell is squeezed beside a narrow name column at every
 * width; styling cannot fix it. Members with long descriptions are written as
 * an entry list instead (`<div class="api-entries">`, see
 * src/readable-tables.mjs). This test fails on a table cell over
 * MAX_CELL_CHARS characters outside generated blocks.
 *
 * `table-cell-allowlist.json` holds the cells that were already over the cap
 * when the gate was added (key: `file :: first cell of the row`, value: the
 * length then). It is shrink-only: an entry whose cell is fixed must be
 * deleted, an allowlisted cell may not grow, and the list may not get longer.
 * List what is left with `bun apps/docs/scripts/table-cells.ts --over`.
 *
 * One exemption: a table that a code test outside the docs parses as a table
 * (PINNED_TABLES in scripts/table-cells.ts) is not measured, because turning
 * it into an entry list breaks that test. It is not a way around the cap.
 */
const ALLOWLIST_CEILING = 52;

describe("table parser", () => {
  it("splits rows on pipes and keeps escaped pipes", () => {
    expect(splitRow("| `a \\| b` | two |")).toEqual(["`a \\| b`", "two"]);
  });

  it("finds tables, skips fenced code and marks generated blocks", () => {
    const src = [
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "```md",
      "| not | a table |",
      "|---|---|",
      "```",
      "",
      "<!-- BEGIN GENERATED: x -->",
      "| G |",
      "|---|",
      "| g |",
      "<!-- END GENERATED: x -->",
    ].join("\n");
    const tables = parseTables(src);
    expect(tables.map((t) => [t.line, t.rows.length, t.generated])).toEqual([
      [1, 1, false],
      [11, 1, true],
    ]);
  });

  it("reports a long cell with its row key, and ignores generated blocks", () => {
    const long = "x".repeat(MAX_CELL_CHARS + 1);
    const src = `| Name | Description |\n|---|---|\n| \`a\` | ${long} |\n| \`b\` | short |\n`;
    expect(longCells("p.md", src).map((c) => [cellKey(c), c.chars, c.line])).toEqual([["p.md :: `a`", MAX_CELL_CHARS + 1, 3]]);
    expect(longCells("p.md", `<!-- BEGIN GENERATED: x -->\n${src}<!-- END GENERATED: x -->\n`)).toEqual([]);
  });
});

describe("tables pinned by a code test", () => {
  const long = "x".repeat(MAX_CELL_CHARS + 1);
  const table = (header: readonly string[]): string => `| ${header.join(" | ")} |\n|---|---|\n| \`a\` | ${long} |\n`;
  const sources = new Map(loadDocSources().map(({ file, source }) => [file, source]));

  it("exempts only the pinned table: same page and same header row", () => {
    for (const pin of PINNED_TABLES) {
      expect(longCells(pin.file, table(pin.header))).toEqual([]);
      // The same header on another page, and another table on the pinned page, are still measured.
      expect(longCells("other/page.md", table(pin.header)).map(cellKey)).toEqual(["other/page.md :: `a`"]);
      expect(longCells(pin.file, table(["Name", "Description"])).map(cellKey)).toEqual([`${pin.file} :: \`a\``]);
      expect(longCells(pin.file, table([...pin.header].reverse())).map(cellKey)).toEqual([`${pin.file} :: \`a\``]);
      expect(longCells(pin.file, `${table(pin.header)}\n${table(["Name", "Description"])}`)).toHaveLength(1);
    }
  });

  it("every pin names a table that exists once on its page and a test that reads that page", () => {
    for (const pin of PINNED_TABLES) {
      const matches = parseTables(sources.get(pin.file) ?? "").filter((t) => isPinnedTable(pin.file, t));
      expect(`${pin.file}: ${matches.length}`).toBe(`${pin.file}: 1`);
      const test = resolve(import.meta.dir, "../../..", pin.pinnedBy);
      expect(pin.pinnedBy.startsWith("apps/docs/")).toBe(false);
      expect(existsSync(test) && readFileSync(test, "utf8").includes(pin.file.split("/").slice(-2).join("/"))).toBe(true);
    }
  });

  it("the pin list does not grow without a reviewed change here", () => {
    expect(PINNED_TABLES.map((p) => p.file)).toEqual(["reference/cli/diagnose.md"]);
  });
});

describe("docs tables: no oversized cells", () => {
  const offenders = new Map<string, number>();
  for (const { file, source } of loadDocSources()) {
    for (const cell of longCells(file, source)) {
      const key = cellKey(cell);
      offenders.set(key, Math.max(offenders.get(key) ?? 0, cell.chars));
    }
  }
  const allowed = allowlist as Record<string, number>;

  it(`no table cell is over ${MAX_CELL_CHARS} characters, except the allowlisted ones`, () => {
    const fresh = [...offenders].filter(([key]) => !(key in allowed)).map(([key, chars]) => `${key} (${chars} chars)`);
    // Fix: write the members as an entry list (<div class="api-entries">), or move the detail into prose under the table.
    expect(fresh).toEqual([]);
  });

  it("allowlisted cells do not grow", () => {
    const grown = [...offenders]
      .filter(([key, chars]) => key in allowed && chars > (allowed[key] ?? 0))
      .map(([key, chars]) => `${key}: ${allowed[key]} -> ${chars}`);
    expect(grown).toEqual([]);
  });

  it("the allowlist only shrinks: fixed cells are removed from it and it never gets longer", () => {
    const stale = Object.keys(allowed).filter((key) => !offenders.has(key));
    expect(stale).toEqual([]);
    expect(Object.keys(allowed).length).toBeLessThanOrEqual(ALLOWLIST_CEILING);
  });
});

describe("readable-tables plugin", () => {
  const sentence = "s".repeat(PROSE_CELL_CHARS + 1);
  const render = async (md: string): Promise<string> => (await markdownToHtml(md, { hastPlugins: [readableTablesPlugin] })).html;

  it("classifies by content: sentences make a prose table, many rows a sticky one", () => {
    expect(classifyTable(["Flag", "Default"], [["--port", "3000"]])).toMatchObject({ prose: false, sticky: false, columns: 2 });
    const prose = classifyTable(["Name", "Default", "Description"], [["a", "off", sentence]]);
    expect(prose.prose).toBe(true);
    expect([...prose.proseColumns]).toEqual([2]);
    const rows = Array.from({ length: STICKY_MIN_ROWS }, (_, i) => [`r${i}`, "v"]);
    expect(classifyTable(["A", "B"], rows).sticky).toBe(true);
    expect(classifyTable(["A", "B"], rows.slice(1)).sticky).toBe(false);
    const wide = Array.from({ length: STICKY_MAX_COLS + 1 }, (_, i) => `c${i}`);
    expect(classifyTable(wide, rows.map(() => wide)).sticky).toBe(false);
  });

  it("wraps a short-fact table and leaves it plain", async () => {
    const html = await render("| Flag | Default |\n|---|---|\n| `--port` | `3000` |\n");
    expect(html).toContain('<div class="ra-table-wrap"><table>');
    expect(html).not.toContain("role=");
    expect(html).not.toContain("ra-table-prose");
  });

  it("classes a table that holds sentences, labels its cells and keeps table roles", async () => {
    const html = await render(`| Name | Default | Description |\n|---|---|---|\n| \`a\` | off | ${sentence} |\n| \`b\` |  | short |\n`);
    expect(html).toContain('<table class="ra-table-prose" role="table">');
    expect(html).toContain('<th class="ra-col-prose" role="columnheader">Description</th>');
    expect(html).toContain('<td role="cell"><code>a</code></td>');
    expect(html).toContain('<td role="cell" data-label="Default">off</td>');
    expect(html).toContain(`<td class="ra-col-prose" role="cell" data-label="Description">${sentence}</td>`);
    expect(html).toContain('<td role="cell" data-label="Default" data-empty=""></td>');
  });

  it("gives a two-column sentence table no labels (the first cell is the card title)", async () => {
    const html = await render(`| Name | Description |\n|---|---|\n| \`a\` | ${sentence} |\n`);
    expect(html).toContain("ra-table-prose");
    expect(html).not.toContain("data-label");
  });

  it("marks a long table sticky", async () => {
    const rows = Array.from({ length: STICKY_MIN_ROWS }, (_, i) => `| r${i} | v |`).join("\n");
    expect(await render(`| A | B |\n|---|---|\n${rows}\n`)).toContain('<table class="ra-table-sticky">');
  });

  const entries = [
    '<div class="api-entries">',
    "",
    "#### `withName`",
    "",
    "*Signature:* `(n) => this`",
    "",
    "Display *name*.",
    "",
    "#### Plain",
    "",
    "*capable* model, no label line.",
    "",
    "</div>",
    "",
    "#### Outside",
    "",
    "*Note:* not an entry.",
  ].join("\n");

  it("marks entry headings and label lines inside an entry list, and nothing outside it", async () => {
    const html = await render(entries);
    expect(html).toContain('<h4 class="api-entry-name"><code>withName</code></h4>');
    expect(html).toContain('<p class="api-entry-meta"><em class="api-entry-label">Signature:</em> <code>(n) =&gt; this</code></p>');
    expect(html).toContain("<p>Display <em>name</em>.</p>");
    expect(html).toContain('<h4 class="api-entry-name">Plain</h4>');
    expect(html).toContain("<p><em>capable</em> model, no label line.</p>");
    expect(html).toContain("<h4>Outside</h4>");
    expect(html).toContain("<p><em>Note:</em> not an entry.</p>");
  });

  it("does the same in an .mdx page, where the wrapper is a JSX element", async () => {
    const { code } = (await mdxToJs(entries, { hastPlugins: [readableTablesPlugin] })) as { code: string };
    expect(code.match(/class: "api-entry-name"/g)).toHaveLength(2);
    expect(code.match(/class: "api-entry-meta"/g)).toHaveLength(1);
    expect(code.match(/class: "api-entry-label"/g)).toHaveLength(1);
  });

  it("leaves a table inside .not-content alone", async () => {
    const html = await render('<div class="not-content"><table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table></div>\n');
    expect(html).not.toContain("ra-table-wrap");
  });
});

describe("entry lists in the markdown twin", () => {
  const opts = { knownSlugs: new Set<string>(), agentPrompt: "" };
  const src = ['<div class="api-entries">', "", "#### `withName`", "", "*Signature:* `(name: string) => this`", "", "Display name.", "", "</div>", "", "After."].join("\n");
  const want = "#### `withName`\n\n*Signature:* `(name: string) => this`\n\nDisplay name.\n\nAfter.";

  it("drops the wrapper and keeps the heading, label line and prose, in .md and .mdx pages", () => {
    expect(sourceToAgentMarkdown(src, { ...opts, mdx: false })).toBe(want);
    expect(sourceToAgentMarkdown(src, { ...opts, mdx: true })).toBe(want);
  });

  it("leaves other HTML in a .md page alone", () => {
    expect(sourceToAgentMarkdown('<div class="other">\n\nText.\n\n</div>', { ...opts, mdx: false })).toBe('<div class="other">\n\nText.\n\n</div>');
  });
});
