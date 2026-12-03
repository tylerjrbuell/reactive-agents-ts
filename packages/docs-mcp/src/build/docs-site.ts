import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CollectError } from "./collect.js";

/**
 * The docs site's own sources the content build reads, repo-relative. The build imports these modules
 * and calls their exports, so the kinds, the sidebar and the page-to-markdown conversion have one home
 * (the docs site) and are not copied here.
 */
export const DOCS_SITE_SOURCES = {
  /** `DOC_KINDS`, `isReleaseNotes`. */
  kinds: "apps/docs/src/content/doc-kinds.ts",
  /** `sidebarTree`, `OVERVIEW_LABELS`. */
  structure: "apps/docs/src/content/docs-structure.ts",
  /** `loadPages` (the page list `sidebarTree` takes). */
  inventory: "apps/docs/scripts/ia-inventory.ts",
  /** `sourceToAgentMarkdown`: the conversion behind the site's per-page markdown twins. */
  markdown: "apps/docs/src/agent-docs/page-markdown.ts",
  /** `AGENT_PROMPT`: the text the `<AgentPrompt />` component shows. */
  agentPrompt: "apps/docs/src/agent-docs/agent-prompt.ts",
  /** The `sidebar` array. */
  config: "apps/docs/astro.config.mjs",
  /** Packages, strategies, providers and lifecycle phases derived from code; the docs site's `facts:check` keeps it current. */
  facts: "apps/docs/src/data/framework-facts.json",
  /** The count snapshot: `tests`, and `testFiles` and `grandTotal` when it carries them. */
  testCount: "apps/docs/src/data/metrics-cache.json",} as const;

/**
 * What a `{metrics.<key>}` expression becomes when {@link loadSiteMetrics} has no value for the key.
 * The build prints the pages that hold it.
 */
export const UNRESOLVED_METRIC = "(count unavailable)";

/** The values {@link loadSiteMetrics} could read, by `{metrics.<key>}` key. */
export interface SiteMetrics {
  readonly values: Readonly<Record<string, number>>;
}

const METRIC_EXPRESSION =/\{metrics\.(\w+)(?:\.toLocaleString\(\))?\}/g;

/**
 * Values for the `{metrics.<key>}` expressions in docs pages, read from tracked files only
 * ({@link DOCS_SITE_SOURCES} `facts` and `testCount`).
 *
 * The docs site reads `apps/docs/src/data/metrics.json` instead. That file is gitignored and written by
 * the site's `prebuild`, so a fresh checkout does not have it and this build must never read it. The keys
 * here carry the same numbers that file gets from the same sources: `packages`, `packagesPrivate`,
 * `packagesTotal`, `strategies`, `providers`, `phases`, `tests`, and `testFiles` and `grandTotal` when
 * the `testCount` snapshot carries them as numbers (the site counts those two from the working tree and
 * the snapshot records the result). A key the tracked files do not give is absent, and
 * {@link fillUnresolvedMetrics} writes {@link UNRESOLVED_METRIC} in its place.
 *
 * Number formatting is not decided here: the site's page-to-markdown conversion ({@link DOCS_SITE_SOURCES}
 * `markdown`) writes each value the way the page asks for it (`.toLocaleString()` or plain).
 */
export function loadSiteMetrics(repoRoot: string): SiteMetrics | CollectError {
  const read = (rel: string): Record<string, unknown> | undefined => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(repoRoot, rel), "utf8"));
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const unreadable = (rel: string): CollectError => ({ _tag: "CollectError", message: `docs site: ${rel} is missing or is not a JSON object` });
  const facts = read(DOCS_SITE_SOURCES.facts);
  if (facts === undefined) return unreadable(DOCS_SITE_SOURCES.facts);
  const cache = read(DOCS_SITE_SOURCES.testCount);
  if (cache === undefined) return unreadable(DOCS_SITE_SOURCES.testCount);

  const values: Record<string, number> = {};
  const set = (key: string, value: unknown): void => {
    if (typeof value === "number" && Number.isFinite(value)) values[key] = value;
  };
  const lengthOf = (v: unknown): number | undefined => (Array.isArray(v) ? v.length : undefined);
  const packages: unknown = facts["packages"];
  if (Array.isArray(packages)) {
    const privateCount = packages.filter((p: unknown) => isRecord(p) && p["private"] === true).length;
    set("packagesTotal", packages.length);
    set("packagesPrivate", privateCount);
    set("packages", packages.length - privateCount);
  }
  const strategies: unknown = facts["strategies"];
  set("strategies", isRecord(strategies) ? lengthOf(strategies["canonical"]) : undefined);
  set("providers", lengthOf(facts["providers"]));
  set("phases", lengthOf(facts["phases"]));
  for (const key of ["tests", "testFiles", "grandTotal"]) set(key, cache[key]);
  return { values };
}

/**
 * Replace each `{metrics.<key>}` expression the conversion left in place (no value for the key) with
 * {@link UNRESOLVED_METRIC}, so no raw expression reaches a reader. Code fences are left as written.
 */
export function fillUnresolvedMetrics(markdown: string): string {
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== null) {
        if (marker !== undefined && marker.startsWith(fence) && line.trim() === marker) fence = null;
        return line;
      }
      if (marker !== undefined) {
        fence = marker;
        return line;
      }
      return line.replace(METRIC_EXPRESSION, UNRESOLVED_METRIC);
    })
    .join("\n");
}

/** Where a page sits in the docs sidebar. */
export interface SidebarPlace {
  /** Top-level group label. */
  readonly group: string;
  /** Sub-group path inside the group (` > ` joined); empty for a direct item. */
  readonly subgroup: string;
  /** 1-based place among the group's pages, in reading order. */
  readonly position: number;
  /** First link of the group, labelled as an overview. */
  readonly overview: boolean;
}

/** What the content build takes from the docs site. */
export interface DocsSite {
  /** The site's Diátaxis kind names (`DOC_KINDS`). */
  readonly kinds: readonly string[];
  /** Top-level sidebar groups, in order. */
  readonly groups: readonly string[];
  /** Sidebar place by page slug (the home page is `""` and has none). */
  readonly places: ReadonlyMap<string, SidebarPlace>;
  /** True for the What's New page and the release pages under it. */
  readonly isReleaseNotes: (slug: string) => boolean;
  /** A page source body as plain markdown: the site's markdown-twin conversion, links made absolute page URLs. */
  readonly toMarkdown: (body: string, page: { readonly mdx: boolean; readonly slug: string }) => string;
}

type SidebarNode =
  | { readonly kind: "link"; readonly label: string; readonly slug: string }
  | { readonly kind: "group"; readonly label: string; readonly items: readonly SidebarNode[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

const isSidebarNode = (v: unknown): v is SidebarNode =>
  isRecord(v) &&
  typeof v["label"] === "string" &&
  ((v["kind"] === "link" && typeof v["slug"] === "string") ||
    (v["kind"] === "group" && Array.isArray(v["items"]) && v["items"].every(isSidebarNode)));

/** An export of a loaded module as a callable, or `undefined` when it is not a function. */
function exportedFunction(mod: Record<string, unknown>, name: string): ((...args: readonly unknown[]) => unknown) | undefined {
  const fn = mod[name];
  if (typeof fn !== "function") return undefined;
  return (...args) => {
    const result: unknown = Reflect.apply(fn, undefined, args);
    return result;
  };
}

/** Every page of the sidebar tree with its place. A top-level entry that is not a group has no group and is skipped. */
function placesOf(tree: readonly SidebarNode[], overviewLabels: readonly string[]): { groups: string[]; places: Map<string, SidebarPlace> } {
  const groups: string[] = [];
  const places = new Map<string, SidebarPlace>();
  for (const top of tree) {
    if (top.kind !== "group") continue;
    groups.push(top.label);
    let position = 0;
    const visit = (items: readonly SidebarNode[], path: readonly string[]): void => {
      items.forEach((item, i) => {
        if (item.kind === "group") return visit(item.items, [...path, item.label]);
        position++;
        // A page listed twice keeps its first place (the docs structure test forbids duplicates).
        if (places.has(item.slug)) return;
        places.set(item.slug, {
          group: top.label,
          subgroup: path.join(" > "),
          position,
          overview: path.length === 0 && i === 0 && overviewLabels.includes(item.label),
        });
      });
    };
    visit(top.items, []);
  }
  return { groups, places };
}

/**
 * Load the docs site's structure and markdown conversion from a repo checkout.
 *
 * Imports the docs site's TypeScript sources at build time (see {@link DOCS_SITE_SOURCES}), so it needs a
 * runtime that imports `.ts` files: the content build runs under Bun. Nothing here ships in the package;
 * the published server reads only the bundle this build writes.
 */
export async function loadDocsSite(repoRoot: string): Promise<DocsSite | CollectError> {
  const fail = (message: string): CollectError => ({ _tag: "CollectError", message: `docs site: ${message}` });
  for (const rel of Object.values(DOCS_SITE_SOURCES)) if (!existsSync(join(repoRoot, rel))) return fail(`source missing: ${join(repoRoot, rel)}`);

  const S = DOCS_SITE_SOURCES;
  const mods: Record<string, unknown>[] = [];
  for (const rel of [S.kinds, S.structure, S.inventory, S.markdown, S.agentPrompt]) {
    try {
      const mod: unknown = await import(pathToFileURL(join(repoRoot, rel)).href);
      if (typeof mod !== "object" || mod === null) return fail(`${rel} did not load as a module`);
      mods.push({ ...mod });
    } catch (cause) {
      return fail(`${rel} failed to load: ${String(cause)}`);
    }
  }
  const [kindsMod = {}, structureMod = {}, inventoryMod = {}, markdownMod = {}, promptMod = {}] = mods;

  const kinds = kindsMod["DOC_KINDS"];
  const isReleaseNotes = exportedFunction(kindsMod, "isReleaseNotes");
  const sidebarTree = exportedFunction(structureMod, "sidebarTree");
  const overviewLabels = structureMod["OVERVIEW_LABELS"];
  const loadPages = exportedFunction(inventoryMod, "loadPages");
  const sourceToAgentMarkdown = exportedFunction(markdownMod, "sourceToAgentMarkdown");
  const agentPrompt = promptMod["AGENT_PROMPT"];
  if (!isStrings(kinds)) return fail(`${DOCS_SITE_SOURCES.kinds} has no DOC_KINDS list`);
  if (isReleaseNotes === undefined) return fail(`${DOCS_SITE_SOURCES.kinds} has no isReleaseNotes()`);
  if (sidebarTree === undefined || !isStrings(overviewLabels)) return fail(`${DOCS_SITE_SOURCES.structure} has no sidebarTree() or OVERVIEW_LABELS`);
  if (loadPages === undefined) return fail(`${DOCS_SITE_SOURCES.inventory} has no loadPages()`);
  if (sourceToAgentMarkdown === undefined) return fail(`${DOCS_SITE_SOURCES.markdown} has no sourceToAgentMarkdown()`);
  if (typeof agentPrompt !== "string") return fail(`${DOCS_SITE_SOURCES.agentPrompt} has no AGENT_PROMPT`);

  let tree: unknown;
  try {
    const pages = loadPages(join(repoRoot, "apps/docs/src/content/docs"));
    tree = sidebarTree(readFileSync(join(repoRoot, DOCS_SITE_SOURCES.config), "utf8"), pages);
  } catch (cause) {
    return fail(`could not read the sidebar: ${String(cause)}`);
  }
  const metrics = loadSiteMetrics(repoRoot);
  if ("_tag" in metrics) return metrics;
  if (!Array.isArray(tree) || !tree.every(isSidebarNode)) return fail("sidebarTree() returned an unexpected shape");
  const { groups, places } = placesOf(tree, overviewLabels);
  if (groups.length === 0) return fail("the sidebar has no groups");

  // No known slugs: the conversion then writes internal links as absolute page URLs, not `.md` twin URLs.
  const knownSlugs: ReadonlySet<string> = new Set();
  return {
    kinds,
    groups,
    places,
    isReleaseNotes: (slug) => isReleaseNotes(slug) === true,
    toMarkdown: (body, page) => {
      const out = sourceToAgentMarkdown(body, {
        mdx: page.mdx,
        pagePath: page.slug === "" ? "/" : `/${page.slug}/`,
        knownSlugs,
        agentPrompt,
        metrics: metrics.values,
      });
      if (typeof out !== "string") return "";
      // The site fills `{metrics.*}` in MDX pages only; in a `.md` page the braces are plain text.
      return page.mdx ? fillUnresolvedMetrics(out) : out;
    },
  };
}
