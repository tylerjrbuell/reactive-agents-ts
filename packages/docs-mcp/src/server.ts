// The low-level `Server` keeps tool inputs as plain JSON Schema without coupling
// consumers to a specific Zod version.
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
  type CacheHint,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import { headingText } from "./build/markdown.js";
import { DOC_TYPES, isDocType, type ContentBundle, type DocPage, type DocType, type ExampleEntry, type Heading, type SkillEntry } from "./content.js";
import { buildSearchIndex, intentOf, search, type ContentKind, type SearchHit, type SearchIndex } from "./search.js";

/** Server name advertised in the MCP handshake. */
export const SERVER_NAME = "reactive-agents-docs";

/** URI scheme of the docs and skills resources: `reactive-agents-docs://docs/<path>`, `reactive-agents-docs://skills/<name>`. */
export const RESOURCE_SCHEME = "reactive-agents-docs";

/** Tool names, in the order `tools/list` returns them. */
export const TOOL_NAMES = ["search_docs", "get_doc", "list_docs", "list_skills", "get_skill", "list_examples", "get_example", "version"] as const;
type ToolName = (typeof TOOL_NAMES)[number];

/**
 * Values of the `docType` argument of `search_docs` and `list_docs`: the four Diátaxis kinds, plus
 * `release-notes` for the What's New pages (reference pages that search leaves out unless asked).
 */
export const DOC_TYPE_FILTERS = [...DOC_TYPES, "release-notes"] as const;
type DocTypeFilter = (typeof DOC_TYPE_FILTERS)[number];
const isDocTypeFilter = (v: unknown): v is DocTypeFilter => isDocType(v) || v === "release-notes";

/** One sentence per kind, for the server instructions and the `docType` argument. */
const DOC_TYPE_HELP =
  "tutorial: a lesson to follow start to finish when learning. how-to: steps to reach one goal (add approval, connect an MCP server). " +
  "reference: exact signatures, options, flags and defaults to look up while writing a call. explanation: how and why a part works.";

const KIND_TOOL: Readonly<Record<ContentKind, ToolName>> = { docs: "get_doc", skills: "get_skill", examples: "get_example" };

/**
 * Query parameter on every docs-site URL the server hands out. It labels the link, so a visit a person
 * makes by opening it can be counted on the docs site as coming from this server. The server itself
 * sends nothing: it makes no network requests.
 */
export const DOCS_ATTRIBUTION = "utm_source=docs-mcp";

/**
 * A docs-site URL with {@link DOCS_ATTRIBUTION} added: before any `#anchor`, joined with `&` when the URL
 * already has a query string, and unchanged when it already carries a `utm_source`. The one place the
 * server builds an outgoing docs link; links inside page bodies are not rewritten.
 *
 * @example
 * attributedUrl("https://docs.reactiveagents.dev/guides/memory/#tiers")
 * // "https://docs.reactiveagents.dev/guides/memory/?utm_source=docs-mcp#tiers"
 */
export function attributedUrl(url: string): string {
  const hashAt = url.indexOf("#");
  const base = hashAt < 0 ? url : url.slice(0, hashAt);
  if (/[?&]utm_source=/.test(base)) return url;
  return `${base}${base.includes("?") ? "&" : "?"}${DOCS_ATTRIBUTION}${hashAt < 0 ? "" : url.slice(hashAt)}`;
}

/** Search hits as the server returns them: each docs URL attributed. */
const attributedHits = (hits: readonly SearchHit[]): SearchHit[] =>
  hits.map((h) => (h.url !== undefined ? { ...h, url: attributedUrl(h.url) } : h));

/** Route path for a docs reference: a route, a docs URL, a content file path, with or without `#anchor`. */
export function normalizeDocPath(input: string): { path: string; anchor: string | undefined } {
  const noOrigin = input.trim().replace(/^https?:\/\/[^/]+/i, "");
  const [beforeHash = "", anchor] = noOrigin.split("#", 2);
  const p = (beforeHash.split("?")[0] ?? "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^(apps\/docs\/)?src\/content\/docs\//, "")
    .replace(/\.mdx?$/, "")
    .replace(/(^|\/)index$/, "")
    .toLowerCase();
  return { path: p === "" ? "index" : p, anchor: anchor !== undefined && anchor !== "" ? anchor : undefined };
}

/** Example path relative to `apps/examples/src`, accepting repo-relative paths and a missing extension. */
export function normalizeExamplePath(input: string): string {
  return input
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^(apps\/examples\/)?src\//, "");
}

/** The markdown of one section: from the heading matching `ref` (text or anchor) to the next heading of the same or higher level. */
export function sectionOf(body: string, headings: readonly Heading[], ref: string): string | undefined {
  const want = ref.trim().replace(/^#/, "").toLowerCase();
  // Heading text is indexed without code ticks or emphasis, so a ref copied from the page (`--agent <file>` in ticks) matches too.
  const plain = headingText(want);
  const target = headings.find((h) => h.anchor === want || h.text.toLowerCase() === want || h.text.toLowerCase() === plain);
  if (target === undefined) return undefined;
  const lines = body.split("\n");
  let fence: string | null = null;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f && fence === null) fence = f[1] ?? "```";
    else if (fence !== null && line.trim().startsWith(fence)) fence = null;
    if (fence !== null) continue;
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (h === null) continue;
    const depth = (h[1] ?? "").length;
    if (start < 0) {
      if (depth === target.depth && headingText(h[2] ?? "") === target.text) start = i;
    } else if (depth <= target.depth) return lines.slice(start, i).join("\n").trim();
  }
  return start < 0 ? undefined : lines.slice(start).join("\n").trim();
}

const text = (body: string): CallToolResult => ({ content: [{ type: "text", text: body }] });

/** A tool-level error the calling model can read and recover from: an `isError` result with a typed `code`. */
function toolError(code: "not_found" | "invalid_params", message: string, details: Record<string, unknown> = {}): CallToolResult {
  return { content: [{ type: "text", text: `${code}: ${message}` }], structuredContent: { error: { code, ...details } }, isError: true };
}

/** A caller's argument as echoed in an error: cut, so an oversize argument does not come back whole. */
const echo = (value: string): string => (value.length > 200 ? `${value.slice(0, 200)}...` : value);

function notFound(kind: ContentKind, rawId: string, suggestions: readonly SearchHit[], hint: string): CallToolResult {
  const id = echo(rawId);
  const label = kind === "docs" ? "docs page" : kind === "skills" ? "skill" : "example";
  const lines = [`no ${label} "${id}".`];
  if (suggestions.length > 0) lines.push("Closest matches:", ...suggestions.map((s) => `- ${KIND_TOOL[kind]}("${s.id}") ${s.title}`));
  lines.push(hint);
  return toolError("not_found", lines.join("\n"), { kind, id, suggestions: suggestions.map((s) => s.id) });
}

/** A docs page's kind as shown in results: `how-to`, `how-to, mixed`, `reference, release notes`; the group follows when known. */
function kindLabel(p: { readonly docType?: DocType; readonly mixed?: boolean; readonly releaseNote?: boolean; readonly group?: string }): string {
  return `${p.docType ?? ""}${p.mixed === true ? ", mixed" : ""}${p.releaseNote === true ? ", release notes" : ""}${
    p.group !== undefined && p.group !== "" ? ` | ${p.group}` : ""
  }`;
}

/** First sentence-sized piece of a description, for one-line listings. */
const oneLine = (s: string): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
};

/** Group names compare without case, punctuation or "and": `reasoning and harness` finds `Reasoning & Harness`. */
const groupKey = (name: string): string =>
  name
    .toLowerCase()
    .replace(/\band\b/g, "")
    .replace(/[^a-z0-9]/g, "");

function formatHits(query: string, hits: readonly SearchHit[], version: string): string {
  if (hits.length === 0)
    return `No results for "${query}" in the Reactive Agents v${version} docs. Try fewer or different words, or browse with list_docs / list_skills / list_examples.`;
  const out = [`${hits.length} result(s) for "${query}" (Reactive Agents v${version}):`, ""];
  hits.forEach((h, i) => {
    out.push(`${i + 1}. [${h.kind}${h.docType !== undefined ? `: ${kindLabel(h)}` : ""}] ${h.title} -> ${KIND_TOOL[h.kind]}("${h.id}")`);
    if (h.url !== undefined) out.push(`   ${h.url}`);
    out.push(`   ${h.section !== undefined ? `${h.section}: ` : ""}${h.snippet}`);
  });
  return out.join("\n");
}

/** A whole page longer than this (about 5,000 tokens) is returned with a note that lists its sections. */
const LONG_PAGE_CHARS = 20_000;
/** Max examples `list_examples` returns for a query. */
const EXAMPLE_QUERY_LIMIT = 5;

/**
 * For a long page returned whole: one line that tells the caller how to fetch a single section next time.
 * The sections listed are the headings of the shallowest depth that has at least two, so a body that
 * opens with its own lone `#` title lists its `##` sections, not the title (which spans the whole page).
 */
function longPageNote(d: DocPage): string[] {
  if (d.body.length <= LONG_PAGE_CHARS) return [];
  const depths = [...new Set(d.headings.map((h) => h.depth))].sort((a, b) => a - b);
  const sections = depths.map((depth) => d.headings.filter((h) => h.depth === depth).map((h) => h.text)).find((names) => names.length >= 2);
  if (sections === undefined) return [];
  return [`Long page (${d.body.length} characters). To read one part, call get_doc with \`section\`: ${sections.join(" | ")}`, ""];
}

const docMarkdown = (d: DocPage, version: string, body: string = d.body): string =>
  [
    `# ${d.title}`,
    "",
    ...(d.description !== "" ? [`> ${d.description}`, ""] : []),
    `Source: ${attributedUrl(d.url)} (Reactive Agents v${version})`,
    `Kind: ${kindLabel({ ...d, group: d.subgroup !== "" ? `${d.group} > ${d.subgroup}` : d.group })}`,
    "",
    ...(body === d.body ? longPageNote(d) : []),
    body,
  ].join("\n");

const skillMarkdown = (s: SkillEntry, version: string): string =>
  [`<!-- skill: ${s.name} (Reactive Agents v${version}) -->`, `<!-- ${s.description} -->`, "", s.body].join("\n");

const exampleMarkdown = (e: ExampleEntry, version: string): string => {
  // A fence longer than any backtick run in the source, so markdown examples nest safely.
  const longest = Math.max(2, ...[...e.source.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return [
    `# ${e.title}`,
    "",
    `apps/examples/src/${e.path} (Reactive Agents v${version})`,
    "",
    `${fence}${e.language === "typescript" ? "ts" : "md"}`,
    e.source.trimEnd(),
    fence,
  ].join("\n");
};

type Args = Readonly<Record<string, unknown>>;
type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: CallToolResult };

const bad = (message: string): { ok: false; error: CallToolResult } => ({ ok: false, error: toolError("invalid_params", message) });

function requiredString(args: Args, key: string): Parsed<string> {
  const v = args[key];
  return typeof v === "string" && v.trim() !== "" ? { ok: true, value: v } : bad(`\`${key}\` must be a non-empty string`);
}

function optionalString(args: Args, key: string): Parsed<string | undefined> {
  const v = args[key];
  return v === undefined || typeof v === "string" ? { ok: true, value: v } : bad(`\`${key}\` must be a string`);
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const NO_ARGS: Tool["inputSchema"] = { type: "object", properties: {}, additionalProperties: false };

/** `tools/list` entries: names, descriptions, JSON Schema inputs. */
export const TOOLS: readonly Tool[] = [
  {
    name: "search_docs",
    title: "Search Reactive Agents docs",
    description:
      "Ranked keyword search over the Reactive Agents docs pages, consumer skills and examples for this framework version. " +
      "Returns titles, ids to pass to get_doc / get_skill / get_example, docs URLs and a short snippet. " +
      "Each docs page states its kind (tutorial, how-to, reference, explanation) and sidebar group; the wording of the query " +
      '("how do I ...", "what is ...", an API name) nudges the fitting kind up. Release notes appear only when the query names a version, ' +
      'a release, breaking changes or an upgrade. Use API names or plain words, e.g. "withMCP", "durable runs resume", "custom tool defineTool".',
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, description: "Words or API names to search for" },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Max results (default 5)" },
        kind: { type: "string", enum: ["all", "docs", "skills", "examples"], description: "Restrict to one content kind (default all)" },
        docType: {
          type: "string",
          enum: [...DOC_TYPE_FILTERS],
          description: `Return only docs pages of this type (skills and examples are left out). ${DOC_TYPE_HELP} release-notes: only the What's New pages.`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_doc",
    title: "Get a docs page",
    description:
      "Full markdown of one Reactive Agents docs page. `path` is the route from search_docs (e.g. guides/tools/mcp-tools); " +
      "a docs URL also works. Pass `section` (heading text or anchor) to get only that section of a long page.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Docs route, e.g. guides/quickstart, or a docs.reactiveagents.dev URL" },
        section: { type: "string", description: "Optional heading text or #anchor to return one section" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_docs",
    title: "Browse the docs by group",
    description:
      "The docs as the site's sidebar arranges them. No argument: every group with its overview page and page counts per kind. " +
      "`group`: that group's pages in reading order, each with its kind and a one-line description. " +
      "`docType`: every page of one kind (for example all tutorials), across groups or inside `group`. Read a page with get_doc. " +
      "Use it to see what exists on a topic; use search_docs when you have words to look for.",
    inputSchema: {
      type: "object",
      properties: {
        group: { type: "string", description: 'Group name from the no-argument call, e.g. "Build" or "Safety & Control"' },
        docType: { type: "string", enum: [...DOC_TYPE_FILTERS], description: "List only pages of this type" },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_skills",
    title: "List Reactive Agents skills",
    description: "Names and one-line descriptions of the Reactive Agents consumer skills (task recipes for coding agents). Read one with get_skill.",
    inputSchema: NO_ARGS,
    annotations: READ_ONLY,
  },
  {
    name: "get_skill",
    title: "Get a skill",
    description: "Full SKILL.md body of one Reactive Agents consumer skill, by name from list_skills (e.g. mcp-tool-integration).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", minLength: 1, description: "Skill name, e.g. tool-creation" } },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_examples",
    title: "List runnable examples",
    description:
      "Runnable Reactive Agents examples (apps/examples/src). Without `query`: every path and title. With `query`: up to 5 best matches with summaries, none when no example fits. Read one with get_example.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Optional words to rank examples by, e.g. streaming" } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "get_example",
    title: "Get an example",
    description: "Source of one runnable example, by path from list_examples or search_docs (e.g. tools/06-mcp-filesystem.ts).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", minLength: 1, description: "Example path relative to apps/examples/src" } },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "version",
    title: "Bundled framework version",
    description: "The Reactive Agents version these docs are pinned to, with content counts. Compare it with the project's installed reactive-agents version.",
    inputSchema: NO_ARGS,
    annotations: READ_ONLY,
  },
];

const isToolName = (name: string): name is ToolName => (TOOL_NAMES as readonly string[]).includes(name);

/**
 * Create the Reactive Agents docs MCP server over a content bundle. Read-only, no network access.
 * Every docs-site URL it returns carries `utm_source=docs-mcp` (see {@link attributedUrl}).
 *
 * Tools: `search_docs`, `get_doc`, `list_docs`, `list_skills`, `get_skill`, `list_examples`, `get_example`, `version`.
 * Docs pages carry their Diátaxis kind (tutorial, how-to, reference, explanation) and sidebar group:
 * `search_docs` and `get_doc` state them, `search_docs` filters by `docType`, `list_docs` browses by group.
 * Resources: every docs page (`reactive-agents-docs://docs/<path>`) and skill (`reactive-agents-docs://skills/<name>`).
 * A missing page, skill, example or section, or a bad argument, is an `isError` tool result whose
 * `structuredContent.error.code` is `not_found` or `invalid_params`; an unknown tool or resource URI is
 * an MCP `InvalidParams` protocol error.
 *
 * @example
 * ```ts
 * import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
 * import { createDocsServer, loadBundledContent } from "@reactive-agents/docs-mcp";
 *
 * const loaded = await loadBundledContent();
 * if (loaded._tag === "Ok") await createDocsServer(loaded.bundle).connect(new StdioServerTransport());
 * ```
 */
export function createDocsServer(bundle: ContentBundle): Server {
  const { version } = bundle;
  const docs = new Map(bundle.docs.map((d) => [d.path, d]));
  const skills = new Map(bundle.skills.map((s) => [s.name, s]));
  const examples = new Map(bundle.examples.map((e) => [e.path, e]));
  let index: SearchIndex | undefined;
  const idx = (): SearchIndex => (index ??= buildSearchIndex(bundle));
  const suggest = (q: string, kind: ContentKind): SearchHit[] => search(idx(), q.replace(/[/_.-]+/g, " "), { limit: 3, kinds: [kind], loose: true });

  const handlers: Readonly<Record<ToolName, (args: Args) => CallToolResult>> = {
    search_docs: (args) => {
      const query = requiredString(args, "query");
      if (!query.ok) return query.error;
      const limit = args["limit"];
      if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20))
        return toolError("invalid_params", "`limit` must be an integer from 1 to 20");
      const kind = args["kind"];
      if (kind !== undefined && kind !== "all" && kind !== "docs" && kind !== "skills" && kind !== "examples")
        return toolError("invalid_params", "`kind` must be one of all, docs, skills, examples");
      const kinds: readonly ContentKind[] | undefined = kind === undefined || kind === "all" ? undefined : [kind];
      const docType = args["docType"];
      if (docType !== undefined && !isDocTypeFilter(docType)) return toolError("invalid_params", `\`docType\` must be one of ${DOC_TYPE_FILTERS.join(", ")}`);
      if (docType !== undefined && (kind === "skills" || kind === "examples"))
        return toolError("invalid_params", "`docType` applies to docs pages; drop `kind` or set it to docs");
      const hits = attributedHits(
        search(idx(), query.value, {
          limit: limit ?? 5,
          ...(kinds !== undefined ? { kinds } : {}),
          ...(docType === "release-notes" ? { releaseNotes: "only" as const } : docType !== undefined ? { docTypes: [docType] } : {}),
        }),
      );
      // `intent`: the kind the query's wording favoured in ranking, so a caller can see why an order came out as it did.
      return {
        ...text(formatHits(query.value, hits, version)),
        structuredContent: { version, intent: intentOf(query.value)?.docType ?? null, results: hits },
      };
    },

    list_docs: (args) => {
      const group = optionalString(args, "group");
      if (!group.ok) return group.error;
      const docType = args["docType"];
      if (docType !== undefined && !isDocTypeFilter(docType)) return toolError("invalid_params", `\`docType\` must be one of ${DOC_TYPE_FILTERS.join(", ")}`);
      const wanted = group.value?.trim() ?? "";
      const inSidebar = bundle.docs.filter((d) => d.group !== "");
      const countKinds = (pages: readonly DocPage[]): Record<DocType, number> => {
        const counts: Record<DocType, number> = { tutorial: 0, "how-to": 0, reference: 0, explanation: 0 };
        for (const p of pages) counts[p.docType]++;
        return counts;
      };
      const kindCounts = (counts: Readonly<Record<DocType, number>>): string =>
        DOC_TYPES.filter((k) => counts[k] > 0)
          .map((k) => `${counts[k]} ${k}`)
          .join(", ");

      if (wanted === "" && docType === undefined) {
        const groups = bundle.groups.map((name) => {
          const pages = inSidebar.filter((d) => d.group === name);
          const releaseNotes = pages.filter((d) => d.releaseNote).length;
          return {
            group: name,
            overview: pages.find((d) => d.overview)?.path ?? null,
            pages: pages.length,
            kinds: countKinds(pages),
            ...(releaseNotes > 0 ? { releaseNotes } : {}),
          };
        });
        const lines = groups.map(
          (g) =>
            `- ${g.group}: ${g.pages} pages (${kindCounts(g.kinds)}${g.releaseNotes !== undefined ? `; ${g.releaseNotes} are release notes` : ""})` +
            (g.overview !== null ? `; overview get_doc("${g.overview}")` : ""),
        );
        return {
          ...text(
            [
              `${inSidebar.length} docs pages in ${groups.length} groups (Reactive Agents v${version}): ${kindCounts(countKinds(inSidebar))}.`,
              'Call list_docs with `group` for the pages of one group, or with `docType` for every page of one kind.',
              "",
              ...lines,
            ].join("\n"),
          ),
          structuredContent: { version, groups },
        };
      }

      let name: string | undefined;
      if (wanted !== "") {
        const key = groupKey(wanted);
        name = bundle.groups.find((g) => groupKey(g) === key);
        const partial = bundle.groups.filter((g) => key !== "" && groupKey(g).includes(key));
        if (name === undefined && partial.length === 1) name = partial[0];
        if (name === undefined)
          return toolError("not_found", `no docs group "${echo(wanted)}". Groups: ${bundle.groups.join(" | ")}`, {
            kind: "group",
            id: echo(wanted),
            suggestions: partial,
          });
      }
      const order = new Map(bundle.groups.map((g, i) => [g, i]));
      const pages = inSidebar
        .filter((d) => name === undefined || d.group === name)
        .filter((d) => docType === undefined || (docType === "release-notes" ? d.releaseNote : d.docType === docType && !d.releaseNote))
        .sort((a, b) => (order.get(a.group) ?? 0) - (order.get(b.group) ?? 0) || a.position - b.position);
      const rows = pages.map((d) => ({
        path: d.path,
        title: d.title,
        docType: d.docType,
        ...(d.mixed ? { mixed: true } : {}),
        ...(d.releaseNote ? { releaseNote: true } : {}),
        ...(d.overview ? { overview: true } : {}),
        group: d.subgroup !== "" ? `${d.group} > ${d.subgroup}` : d.group,
        description: oneLine(d.description),
      }));
      const lines: string[] = [];
      let section = "";
      rows.forEach((r, i) => {
        if (r.group !== section) lines.push(`${r.group}:`);
        section = r.group;
        const tags = [r.docType, ...(r.mixed === true ? ["mixed"] : []), ...(r.releaseNote === true ? ["release notes"] : []), ...(r.overview === true ? ["overview"] : [])];
        lines.push(`${i + 1}. [${tags.join(", ")}] ${r.title} -> get_doc("${r.path}")${r.description !== "" ? `\n   ${r.description}` : ""}`);
      });
      const what = `${docType !== undefined ? `${docType} ` : ""}page(s)${name !== undefined ? ` in ${name}` : ""}`;
      return {
        ...text(
          rows.length === 0
            ? `No ${what} (Reactive Agents v${version}).`
            : [`${rows.length} ${what}, in sidebar order (Reactive Agents v${version}):`, "", ...lines].join("\n"),
        ),
        structuredContent: { version, ...(name !== undefined ? { group: name } : {}), ...(docType !== undefined ? { docType } : {}), pages: rows },
      };
    },

    get_doc: (args) => {
      const path = requiredString(args, "path");
      if (!path.ok) return path.error;
      const section = optionalString(args, "section");
      if (!section.ok) return section.error;
      const ref = normalizeDocPath(path.value);
      const doc = docs.get(ref.path);
      if (doc === undefined) return notFound("docs", path.value, suggest(ref.path, "docs"), "Use search_docs to find a page path.");
      const wanted = section.value ?? ref.anchor;
      if (wanted === undefined) return text(docMarkdown(doc, version));
      const body = sectionOf(doc.body, doc.headings, wanted);
      if (body !== undefined) return text(docMarkdown(doc, version, body));
      return toolError("not_found", `no section "${echo(wanted)}" in ${doc.path}. Sections: ${doc.headings.map((h) => h.text).join(" | ")}`, {
        kind: "section",
        id: echo(wanted),
        page: doc.path,
      });
    },

    list_skills: () => {
      const list = bundle.skills.map((s) => ({ name: s.name, description: s.description }));
      return {
        ...text([`${list.length} skills (Reactive Agents v${version}):`, ...list.map((s) => `- ${s.name}: ${s.description}`)].join("\n")),
        structuredContent: { version, skills: list },
      };
    },

    get_skill: (args) => {
      const name = requiredString(args, "name");
      if (!name.ok) return name.error;
      const skill = skills.get(name.value.trim().toLowerCase());
      if (skill === undefined) return notFound("skills", name.value, suggest(name.value, "skills"), "Use list_skills for every name.");
      return text(skillMarkdown(skill, version));
    },

    list_examples: (args) => {
      const query = optionalString(args, "query");
      if (!query.ok) return query.error;
      const q = query.value?.trim() ?? "";
      if (q !== "") {
        // search() applies the relevance floor, so a query no example answers lists none.
        const rows = search(idx(), q, { limit: EXAMPLE_QUERY_LIMIT, kinds: ["examples"] }).map((h) => ({
          path: h.id,
          title: h.title,
          summary: examples.get(h.id)?.summary ?? "",
        }));
        const lines = rows.map((r) => `- ${r.path}: ${r.title}${r.summary !== "" ? `\n  ${r.summary}` : ""}`);
        return {
          ...text(rows.length === 0 ? `No examples match "${q}".` : [`${rows.length} example(s) for "${q}":`, ...lines].join("\n")),
          structuredContent: { version, examples: rows },
        };
      }
      const rows = bundle.examples.map((e) => ({ path: e.path, title: e.title }));
      return {
        ...text([`${rows.length} examples (Reactive Agents v${version}):`, ...rows.map((r) => `- ${r.path}: ${r.title}`)].join("\n")),
        structuredContent: { version, examples: rows },
      };
    },

    get_example: (args) => {
      const path = requiredString(args, "path");
      if (!path.ok) return path.error;
      const p = normalizeExamplePath(path.value);
      const example = examples.get(p) ?? examples.get(`${p}.ts`) ?? examples.get(`${p}.md`);
      if (example === undefined) return notFound("examples", path.value, suggest(p, "examples"), "Use list_examples for every path.");
      return text(exampleMarkdown(example, version));
    },

    version: () => {
      // `docsUrl` is a link to open, not a base to append routes to: it carries the attribution parameter.
      const info = {
        version,
        docsUrl: attributedUrl(bundle.docsBaseUrl),
        docs: bundle.docs.length,
        skills: bundle.skills.length,
        examples: bundle.examples.length,
      };
      return {
        ...text(
          `Reactive Agents docs v${version}: ${info.docs} docs pages, ${info.skills} skills, ${info.examples} examples. ` +
            `Bundled offline; matches reactive-agents@${version}. For another version, run @reactive-agents/docs-mcp@<that version>. ` +
            `Docs site: ${info.docsUrl}`,
        ),
        structuredContent: info,
      };
    },
  };

  // Bundled docs are immutable for a pinned package version, so public cache hints are accurate.
  const cacheHint: CacheHint = { ttlMs: 3_600_000, cacheScope: "public" };
  const server = new Server(
    { name: SERVER_NAME, version },
    {
      capabilities: { tools: {}, resources: {} },
      cacheHints: {
        "server/discover": cacheHint,
        "tools/list": cacheHint,
        "resources/list": cacheHint,
        "resources/templates/list": cacheHint,
        "resources/read": cacheHint,
      },
      instructions:
        `Documentation for the Reactive Agents TypeScript framework, pinned to v${version}. ` +
        "Use it before writing or changing code that imports reactive-agents or @reactive-agents/*: search_docs to find a page, " +
        "get_doc for a page or one section, get_skill for task recipes, get_example for runnable code. Prefer it over memory: the API changes between versions. " +
        `Every docs page is one of four kinds. ${DOC_TYPE_HELP} ` +
        "search_docs states the kind of each hit and takes `docType` to return one kind only. " +
        "Use search_docs when you have words to look for; use list_docs to browse: with no argument it lists the docs groups, with `group` the pages of one group in reading order.",
    },
  );

  server.setRequestHandler("tools/list", () => ({ tools: [...TOOLS] }));
  server.setRequestHandler("tools/call", (request) => {
    const { name, arguments: args } = request.params;
    // Unknown tool is a protocol error (the client asked for something the server never listed).
    if (!isToolName(name)) throw new ProtocolError(INVALID_PARAMS, `Unknown tool: ${name}`);
    return handlers[name](args ?? {});
  });

  const docUri = (path: string): string => `${RESOURCE_SCHEME}://docs/${path}`;
  const skillUri = (name: string): string => `${RESOURCE_SCHEME}://skills/${name}`;

  server.setRequestHandler("resources/list", () => ({
    resources: [
      ...bundle.docs.map((d) => ({ uri: docUri(d.path), name: d.path, title: d.title, description: d.description, mimeType: "text/markdown" })),
      ...bundle.skills.map((s) => ({ uri: skillUri(s.name), name: s.name, description: s.description, mimeType: "text/markdown" })),
    ],
  }));
  server.setRequestHandler("resources/templates/list", () => ({
    resourceTemplates: [
      { uriTemplate: `${RESOURCE_SCHEME}://docs/{+path}`, name: "docs", title: `Reactive Agents v${version} docs page`, mimeType: "text/markdown" },
      { uriTemplate: `${RESOURCE_SCHEME}://skills/{name}`, name: "skills", title: `Reactive Agents v${version} skill`, mimeType: "text/markdown" },
    ],
  }));
  server.setRequestHandler("resources/read", (request) => {
    const { uri } = request.params;
    const docPrefix = `${RESOURCE_SCHEME}://docs/`;
    const skillPrefix = `${RESOURCE_SCHEME}://skills/`;
    // A malformed percent-escape (`%E0%A4%A`) makes decodeURIComponent throw; it is an unknown URI, not a server fault.
    const decoded = (part: string): string => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    };
    if (uri.startsWith(docPrefix)) {
      const doc = docs.get(normalizeDocPath(decoded(uri.slice(docPrefix.length))).path);
      if (doc !== undefined) return { contents: [{ uri, mimeType: "text/markdown", text: docMarkdown(doc, version) }] };
    } else if (uri.startsWith(skillPrefix)) {
      const skill = skills.get(decoded(uri.slice(skillPrefix.length)));
      if (skill !== undefined) return { contents: [{ uri, mimeType: "text/markdown", text: skillMarkdown(skill, version) }] };
    }
    // Unknown URI: the MCP spec's resource-not-found is a protocol error, not a result.
    throw new ProtocolError(INVALID_PARAMS, `Resource not found: ${uri}`);
  });

  return server;
}
