/**
 * Measures the markdown tables of the docs: how many there are, how wide, and
 * how long their cells get. A paragraph inside a table cell reads badly at any
 * width, so `tests/docs-tables.test.ts` uses this parser to stop new oversized
 * cells (see MAX_CELL_CHARS).
 *
 * Read-only. Run it for a report:
 *   bun apps/docs/scripts/table-cells.ts            # totals + the 30 heaviest tables
 *   bun apps/docs/scripts/table-cells.ts --top 60   # more tables
 *   bun apps/docs/scripts/table-cells.ts --over     # every cell over the cap, as allowlist lines
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { DOCS_ROOT, walkContent } from "./ia-inventory";

/** A table cell longer than this (raw markdown characters) belongs in prose or an entry list. */
export const MAX_CELL_CHARS = 240;

export interface TableInfo {
  /** 1-based line of the header row. */
  readonly line: number;
  readonly header: readonly string[];
  readonly rows: ReadonlyArray<readonly string[]>;
  /** Raw-markdown length of the longest body or header cell. */
  readonly longestCell: number;
  /** Inside a `<!-- BEGIN GENERATED … -->` block (written by `bun run docs:gen:api`). */
  readonly generated: boolean;
}

export interface LongCell {
  readonly file: string;
  readonly line: number;
  /** First cell of the row: the name the reader looks up. */
  readonly rowKey: string;
  readonly chars: number;
}

/** Splits one table row into trimmed cells. `\|` is a literal pipe, as in GFM. */
export function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      current += "\\|";
      i++;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else current += ch;
  }
  cells.push(current.trim());
  return cells;
}

const isRow = (line: string): boolean => /^\s*\|.*\|\s*$/.test(line);
const isDelimiter = (line: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-");

/** Every pipe table in a markdown source, skipping fenced code. */
export function parseTables(source: string): TableInfo[] {
  const lines = source.split("\n");
  const tables: TableInfo[] = [];
  let fence: string | null = null;
  let generated = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const mark = fenceMatch[1] ?? "";
      if (fence === null) fence = mark[0] ?? null;
      else if (mark[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    if (/<!--\s*BEGIN GENERATED/.test(line)) generated = true;
    if (/<!--\s*END GENERATED/.test(line)) generated = false;
    if (!isRow(line) || !isDelimiter(lines[i + 1] ?? "")) continue;
    const header = splitRow(line);
    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length && isRow(lines[j] ?? "")) {
      rows.push(splitRow(lines[j] ?? ""));
      j++;
    }
    const longestCell = Math.max(0, ...header.map((c) => c.length), ...rows.flatMap((r) => r.map((c) => c.length)));
    tables.push({ line: i + 1, header, rows, longestCell, generated });
    i = j - 1;
  }
  return tables;
}

export interface PinnedTable {
  /** Page, relative to the docs content root. */
  readonly file: string;
  /** The table's header row, cell for cell. */
  readonly header: readonly string[];
  /** Repo-relative path of the test that parses this table. */
  readonly pinnedBy: string;
}

/**
 * Tables a code test parses as a table, so they cannot become entry lists.
 * `longCells` skips them: they are not counted against the cell cap or the
 * allowlist ceiling. An entry needs a test outside the docs that reads the
 * table's rows; "the text is long" is not a reason. `tests/docs-tables.test.ts`
 * fails when an entry's page, table or pinning test is gone.
 */
export const PINNED_TABLES: readonly PinnedTable[] = [
  {
    file: "reference/cli/diagnose.md",
    header: ["Reason", "What the trace shows"],
    pinnedBy: "packages/trace/tests/attribution-docs-table.test.ts",
  },
];

/** True when `table` on page `file` is one of the `pinned` tables (same page, same header row). */
export const isPinnedTable = (file: string, table: Pick<TableInfo, "header">, pinned: readonly PinnedTable[] = PINNED_TABLES): boolean =>
  pinned.some((p) => p.file === file && p.header.length === table.header.length && p.header.every((cell, i) => cell === table.header[i]));

/** Cells over `max` characters outside generated blocks and pinned tables, one record per cell. */
export function longCells(file: string, source: string, max = MAX_CELL_CHARS): LongCell[] {
  return parseTables(source)
    .filter((t) => !t.generated && !isPinnedTable(file, t))
    .flatMap((t) =>
      t.rows.flatMap((row, r) =>
        row.filter((cell) => cell.length > max).map((cell) => ({ file, line: t.line + 2 + r, rowKey: row[0] ?? "", chars: cell.length })),
      ),
    );
}

/** Docs content files as `{ file (relative to the docs root), source }`. */
export function loadDocSources(root = DOCS_ROOT): Array<{ file: string; source: string }> {
  return walkContent(root).map((path) => ({ file: relative(root, path), source: readFileSync(path, "utf8") }));
}

/** Allowlist key of a long cell: file plus the row's first cell. Stable when lines move. */
export const cellKey = (cell: Pick<LongCell, "file" | "rowKey">): string => `${cell.file} :: ${cell.rowKey}`;

if (import.meta.main) {
  const args = process.argv.slice(2);
  const topArg = args.indexOf("--top");
  const top = topArg >= 0 ? Number(args[topArg + 1]) : 30;
  const sources = loadDocSources();
  const all = sources.flatMap(({ file, source }) => parseTables(source).map((t) => ({ file, ...t })));
  if (args.includes("--over")) {
    const over = sources.flatMap(({ file, source }) => longCells(file, source));
    for (const c of over.sort((a, b) => cellKey(a).localeCompare(cellKey(b)))) console.log(`${c.chars}\t${cellKey(c)}`);
    console.log(`${over.length} cells over ${MAX_CELL_CHARS} characters outside generated blocks and pinned tables`);
  } else {
    const rows = all.reduce((n, t) => n + t.rows.length, 0);
    const count = (min: number): number => all.filter((t) => t.longestCell > min).length;
    console.log(`${sources.length} pages, ${all.length} tables, ${rows} rows`);
    console.log(`tables with 5+ columns: ${all.filter((t) => t.header.length >= 5).length}`);
    console.log(`tables with a cell over 160 chars: ${count(160)}; over ${MAX_CELL_CHARS}: ${count(MAX_CELL_CHARS)}`);
    console.log(`\nlongest\tcols\trows\tgenerated\tfile:line`);
    for (const t of [...all].sort((a, b) => b.longestCell - a.longestCell).slice(0, top)) {
      console.log(`${t.longestCell}\t${t.header.length}\t${t.rows.length}\t${t.generated ? "yes" : "no"}\t${t.file}:${t.line}`);
    }
  }
}
