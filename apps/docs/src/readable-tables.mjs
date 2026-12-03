/**
 * Build-time classes for markdown tables and entry lists, so the layout in
 * src/styles/custom.css ("Tables" and "Entry lists") needs no client script.
 *
 * This is a HAST plugin for Sätteri, the Markdown processor Astro 7 uses for
 * `.md` and `.mdx`. `readableTablesIntegration()` (bottom of this file) adds it
 * to the configured processor; astro.config.mjs lists that integration.
 *
 * Tables. Every markdown table is wrapped in `<div class="ra-table-wrap">`
 * (the horizontal scroll box) and gets classes from its content:
 *   - `ra-table-prose`: some body cell holds a sentence (over PROSE_CELL_CHARS).
 *     Under 640 px these stack: each row becomes a small card, and cells of a
 *     table with three or more columns carry `data-label` (their column header).
 *     ARIA table roles are set so the stacked rows stay a table to a screen reader.
 *   - `ra-table-sticky`: a long table (STICKY_MIN_ROWS rows, at most
 *     STICKY_MAX_COLS columns). Its header row stays under the site header while
 *     the table scrolls past. A sticky header and a scroll box exclude each
 *     other in CSS, so these tables do not scroll sideways at desktop widths.
 *   - `ra-col-prose` on the cells of a column that holds sentences, so CSS can
 *     give that column a minimum width.
 * Tables with only short facts keep plain horizontal scroll.
 *
 * Entry lists. Reference members with long descriptions are written as
 * headings and prose inside `<div class="api-entries">` (see
 * src/content/docs/reference/builder-api/safety-and-quality.md for the shape):
 *
 *   <div class="api-entries">
 *
 *   #### `withName`
 *
 *   *Signature:* `(name: string) => this`
 *
 *   Description as normal prose.
 *
 *   </div>
 *
 * Every heading in the list gets `api-entry-name`. The paragraph right after
 * one that opens with an emphasised label ending in a colon is the entry's
 * label line; it gets `api-entry-meta` and its labels `api-entry-label`.
 * Plain markdown was chosen over an Astro component because most reference
 * pages are `.md` (no components) and the markdown twin of a page is made from
 * its source, so the twin stays clean markdown (page-markdown.ts drops only
 * the wrapper).
 */

export const PROSE_CELL_CHARS = 60;
export const STICKY_MIN_ROWS = 12;
export const STICKY_MAX_COLS = 4;

const isElement = (node, tag) => node?.type === 'element' && (tag === undefined || node.tagName === tag);
const isHeading = (node) => isElement(node) && /^h[1-6]$/.test(node.tagName);
const kids = (node) => (Array.isArray(node?.children) ? node.children : []);

const classList = (node) => {
    const value = node?.properties?.class ?? node?.properties?.className;
    if (Array.isArray(value)) return value.map(String);
    return typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : [];
};

const addClass = (ctx, node, ...names) => {
    ctx.setProperty(node, 'class', [...new Set([...classList(node), ...names])].join(' '));
};

const rowsOf = (section) => kids(section).filter((n) => isElement(n, 'tr'));
const cellsOf = (row) => kids(row).filter((n) => isElement(n, 'td') || isElement(n, 'th'));

/**
 * What the table's content asks for. Pure: reads cell text through `textOf`
 * and returns the decision, so it can be tested without a processor.
 * @returns {{ columns: number, labels: string[], proseColumns: Set<number>, prose: boolean, sticky: boolean }}
 */
export function classifyTable(headerTexts, bodyRowTexts) {
    const labels = headerTexts.map((t) => t.trim());
    const proseColumns = new Set();
    for (const row of bodyRowTexts) {
        row.forEach((cell, i) => {
            if (cell.trim().length > PROSE_CELL_CHARS) proseColumns.add(i);
        });
    }
    return {
        columns: labels.length,
        labels,
        proseColumns,
        prose: proseColumns.size > 0,
        sticky: bodyRowTexts.length >= STICKY_MIN_ROWS && labels.length <= STICKY_MAX_COLS,
    };
}

function annotateTable(ctx, table) {
    const head = kids(table).find((n) => isElement(n, 'thead'));
    const body = kids(table).find((n) => isElement(n, 'tbody'));
    const headCells = rowsOf(head).flatMap(cellsOf);
    const bodyRows = rowsOf(body);
    const bodyCells = bodyRows.map(cellsOf);
    const { columns, labels, proseColumns, prose, sticky } = classifyTable(
        headCells.map((c) => ctx.textContent(c)),
        bodyCells.map((row) => row.map((c) => ctx.textContent(c))),
    );

    const tableClasses = [prose && 'ra-table-prose', sticky && 'ra-table-sticky'].filter(Boolean);
    if (tableClasses.length > 0) addClass(ctx, table, ...tableClasses);

    headCells.forEach((cell, i) => {
        if (proseColumns.has(i)) addClass(ctx, cell, 'ra-col-prose');
        if (prose) ctx.setProperty(cell, 'role', 'columnheader');
    });
    for (const row of bodyCells) {
        row.forEach((cell, i) => {
            if (proseColumns.has(i)) addClass(ctx, cell, 'ra-col-prose');
            if (!prose) return;
            ctx.setProperty(cell, 'role', 'cell');
            if (columns >= 3 && i > 0 && labels[i]) ctx.setProperty(cell, 'data-label', labels[i]);
            if (ctx.textContent(cell).trim() === '' && kids(cell).every((n) => n.type === 'text')) ctx.setProperty(cell, 'data-empty', '');
        });
    }
    if (prose) {
        // `display: block` on table parts (the stacked layout) drops their
        // implicit roles in some browsers; explicit roles keep them.
        ctx.setProperty(table, 'role', 'table');
        for (const section of [head, body]) if (section) ctx.setProperty(section, 'role', 'rowgroup');
        for (const row of [...rowsOf(head), ...bodyRows]) ctx.setProperty(row, 'role', 'row');
    }
    ctx.wrapNode(table, { type: 'element', tagName: 'div', properties: { class: 'ra-table-wrap' }, children: [] });
}

/** The heading of a block: the block itself, or the heading inside Starlight's anchor wrapper. */
const headingIn = (node) => {
    if (isHeading(node)) return node;
    if (isElement(node, 'div') && classList(node).includes('sl-heading-wrapper')) return kids(node).find(isHeading);
    return undefined;
};

const isMetaParagraph = (ctx, node) => {
    if (!isElement(node, 'p')) return false;
    const first = kids(node)[0];
    return isElement(first, 'em') && /:\s*$/.test(ctx.textContent(first));
};

/** Marks entry headings and their label lines among the block children of one entry list. */
function annotateEntries(ctx, children) {
    const blocks = children.filter((n) => n.type !== 'text' || n.value.trim() !== '');
    blocks.forEach((node, i) => {
        const heading = headingIn(node);
        if (!heading) return;
        addClass(ctx, heading, 'api-entry-name');
        const next = blocks[i + 1];
        if (!isMetaParagraph(ctx, next)) return;
        addClass(ctx, next, 'api-entry-meta');
        for (const child of kids(next)) if (isElement(child, 'em')) addClass(ctx, child, 'api-entry-label');
    });
}

const ENTRIES_OPEN = /^<div\s+class="api-entries"\s*>\s*$/;
const ENTRIES_CLOSE = /^<\/div>\s*$/;

const isEntriesElement = (node) => {
    if (isElement(node, 'div')) return classList(node).includes('api-entries');
    // MDX keeps a written `<div class="api-entries">` as a JSX node.
    if (node?.type === 'mdxJsxFlowElement' && node.name === 'div') {
        return (node.attributes ?? []).some(
            (a) => (a.name === 'class' || a.name === 'className') && String(a.value).split(/\s+/).includes('api-entries'),
        );
    }
    return false;
};

function walk(ctx, node, inNotContent) {
    const children = kids(node);
    if (children.length === 0) return;
    const skip = inNotContent || (isElement(node) && classList(node).includes('not-content'));

    if (isEntriesElement(node)) annotateEntries(ctx, children);
    // In `.md` pages the wrapper is a pair of `raw` HTML siblings: the entries
    // are the nodes between them.
    let open = -1;
    children.forEach((child, i) => {
        if (child.type !== 'raw') return;
        const value = child.value.trim();
        if (ENTRIES_OPEN.test(value)) open = i;
        else if (open >= 0 && ENTRIES_CLOSE.test(value)) {
            annotateEntries(ctx, children.slice(open + 1, i));
            open = -1;
        }
    });

    for (const child of children) {
        if (isElement(child, 'table')) {
            if (!skip) annotateTable(ctx, child);
        } else walk(ctx, child, skip);
    }
}

/** Sätteri HAST plugin: see the file header. */
export const readableTablesPlugin = {
    name: 'ra-readable-tables',
    after(root, ctx) {
        walk(ctx, root, false);
    },
};

/**
 * Astro integration that adds the plugin to the Sätteri processor. Listed
 * before `starlight()` in astro.config.mjs, so it sees headings before
 * Starlight wraps them in anchor links (both orders are handled).
 */
export function readableTablesIntegration() {
    return {
        name: 'ra-readable-tables',
        hooks: {
            'astro:config:setup': ({ config, logger }) => {
                const hastPlugins = config.markdown?.processor?.options?.hastPlugins;
                if (Array.isArray(hastPlugins)) hastPlugins.push(readableTablesPlugin);
                else logger.warn('The Markdown processor takes no HAST plugins; tables and entry lists are not classed.');
            },
        },
    };
}
