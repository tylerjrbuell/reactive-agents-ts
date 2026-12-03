/**
 * Docs structure rules (Diátaxis inside the domain groups) and the checks that
 * enforce them. `tests/docs-structure.test.ts` fails on any breach.
 *
 * Every page declares one Diátaxis kind in frontmatter (`type`, see
 * doc-kinds.ts). This file is test-only: it imports the Bun-only inventory
 * script, so nothing in the Astro build may import it.
 *
 * The sidebar in astro.config.mjs keeps its domain groups and follows these caps:
 *   - nesting depth at most 2 groups (3 under "Cortex Studio");
 *   - at most 9 direct items in a group, and never exactly one;
 *   - every top-level group opens on an overview link (an explanation page
 *     labelled "Overview", or "Introduction" in Get Started);
 *   - the links of a group are ordered tutorial, how-to, explanation (an
 *     "Overview" first link is exempt; sub-groups may sit anywhere);
 *   - reference pages sit only in the "Reference" group, and that group holds
 *     only reference pages apart from "Overview" links;
 *   - every page has exactly one sidebar entry (home and 404 have none).
 *
 * Two documented exceptions:
 *   - KIND_ORDER_EXEMPT_GROUPS: the direct links of "Get Started" follow the
 *     order a newcomer needs (Introduction, Installation, Quickstart, Your
 *     First Agent, then the rest), not kind order. Kind order put the install
 *     how-to after the two tutorials that need it. Sub-groups of an exempt
 *     group keep kind order.
 *   - RELEASE_NOTES_GROUP: release notes (doc-kinds.ts `isReleaseNotes`) are
 *     reference pages listed under "Help & More", and only there. They are
 *     outside kind ordering.
 *
 * Rationale and the per-group layout: wiki/Reference/Docs-IA-Proposal.md,
 * section "Diátaxis structure".
 */
import { extractSidebarText, type PageSource } from "../../scripts/ia-inventory";
import { isDocKind, isKindExempt, isReleaseNotes, type DocKind } from "./doc-kinds";

export const MAX_GROUP_DEPTH = 2;
/** Top-level groups allowed one more level, by label. */
export const DEEPER_GROUPS: Readonly<Record<string, number>> = { "Cortex Studio": 3 };
export const MAX_DIRECT_ITEMS = 9;
export const OVERVIEW_LABELS: readonly string[] = ["Overview", "Introduction"];
export const REFERENCE_GROUP = "Reference";
/** Groups (full path, " > " joined) whose direct links are in reading order, not kind order. */
export const KIND_ORDER_EXEMPT_GROUPS: readonly string[] = ["Get Started"];
/** The one top-level group outside Reference that lists release notes (reference pages). */
export const RELEASE_NOTES_GROUP = "Help & More";

/** Pages that are never in the sidebar: the home page and the 404 page (splash template). */
const NO_SIDEBAR_SLUGS: ReadonlySet<string> = new Set(["", "404"]);

export type SidebarNode =
  | { readonly kind: "link"; readonly label: string; readonly slug: string }
  | { readonly kind: "group"; readonly label: string; readonly items: readonly SidebarNode[] };

type RawItem =
  | string
  | {
      label?: string;
      link?: string;
      slug?: string;
      items?: RawItem[];
      autogenerate?: { directory: string };
    };

const normSlug = (s: string): string => s.replace(/^\/+|\/+$/g, "");

/** The sidebar of astro.config.mjs as a tree. `autogenerate` entries expand to the directory's pages. */
export function sidebarTree(configText: string, pages: ReadonlyArray<Pick<PageSource, "slug" | "frontmatter">>): SidebarNode[] {
  const raw = new Function(`return ${extractSidebarText(configText)}`)() as RawItem[];
  const autogen = (directory: string): SidebarNode[] => {
    const dir = normSlug(directory);
    return pages
      .filter((p) => p.slug.startsWith(`${dir}/`))
      .sort((a, b) => (a.frontmatter.order ?? Infinity) - (b.frontmatter.order ?? Infinity) || a.slug.localeCompare(b.slug))
      .map((p) => ({ kind: "link" as const, label: p.frontmatter.title, slug: p.slug }));
  };
  const walk = (items: RawItem[]): SidebarNode[] =>
    items.flatMap((item): SidebarNode[] => {
      if (typeof item === "string") return [{ kind: "link", label: item, slug: normSlug(item) }];
      const link = item.link ?? item.slug;
      if (link !== undefined) return /^https?:/.test(link) ? [] : [{ kind: "link", label: item.label ?? link, slug: normSlug(link) }];
      if (item.items) return [{ kind: "group", label: item.label ?? "?", items: walk(item.items) }];
      if (item.autogenerate) {
        const members = autogen(item.autogenerate.directory);
        // `{ autogenerate }` inside `items` lists its pages in place; with a label it is a group.
        return item.label ? [{ kind: "group", label: item.label, items: members }] : members;
      }
      return [];
    });
  return walk(raw);
}

const RANK: Readonly<Record<DocKind, number>> = { tutorial: 0, "how-to": 1, explanation: 2, reference: 3 };

/** Deepest group nesting in the tree (a top-level group is depth 1). */
export function maxGroupDepth(nodes: readonly SidebarNode[], depth = 0): number {
  let max = depth;
  for (const n of nodes) if (n.kind === "group") max = Math.max(max, maxGroupDepth(n.items, depth + 1));
  return max;
}

/** Number of links in the tree. */
export function countLinks(nodes: readonly SidebarNode[]): number {
  return nodes.reduce((n, node) => n + (node.kind === "link" ? 1 : countLinks(node.items)), 0);
}

/**
 * Every breach of the structure rules, one readable line each; empty when the
 * sidebar and the pages comply. `kindOf` maps a page slug to its declared kind.
 */
export function structureBreaches(
  tree: readonly SidebarNode[],
  kindOf: ReadonlyMap<string, DocKind | undefined>,
): string[] {
  const out: string[] = [];
  const seen = new Map<string, string>();

  const visit = (group: Extract<SidebarNode, { kind: "group" }>, path: readonly string[], cap: number): void => {
    const here = [...path, group.label];
    const name = here.join(" > ");
    const top = here[0] ?? "";
    if (here.length > cap) out.push(`depth: "${name}" is ${here.length} groups deep (cap ${cap})`);
    if (group.items.length > MAX_DIRECT_ITEMS) out.push(`size: "${name}" has ${group.items.length} direct items (cap ${MAX_DIRECT_ITEMS})`);
    if (group.items.length < 2) out.push(`one-child: "${name}" has ${group.items.length} item(s); list the page in the parent group`);

    const first = group.items[0];
    const opensOnOverview = first?.kind === "link" && OVERVIEW_LABELS.includes(first.label);
    if (here.length === 1) {
      if (!opensOnOverview) out.push(`overview: top-level group "${name}" must open on a link labelled ${OVERVIEW_LABELS.join(" or ")}`);
      else if (first.kind === "link" && kindOf.get(first.slug) !== "explanation") {
        out.push(`overview: "${name}" opens on /${first.slug}/, which is not \`type: explanation\``);
      }
    }

    let highest = -1;
    let highestLabel = "";
    group.items.forEach((item, i) => {
      if (item.kind === "group") return visit(item, here, cap);
      const prior = seen.get(item.slug);
      if (prior !== undefined) out.push(`duplicate: /${item.slug}/ is listed under "${prior}" and "${name}"`);
      else seen.set(item.slug, name);
      const kind = kindOf.get(item.slug);
      if (kind === undefined) return; // untyped: reported by pagesMissingKind unless exempt
      const isOverview = i === 0 && opensOnOverview;
      if (isReleaseNotes(item.slug) && kind === "reference") {
        if (top !== RELEASE_NOTES_GROUP) out.push(`release-notes: /${item.slug}/ is listed under "${name}"; release notes belong under ${RELEASE_NOTES_GROUP}`);
        return;
      }
      if (top === REFERENCE_GROUP) {
        if (kind !== "reference" && !isOverview) out.push(`reference: "${name}" lists /${item.slug}/ (${kind}); only reference pages and Overview links belong there`);
        return;
      }
      if (kind === "reference") {
        out.push(`reference: /${item.slug}/ is a reference page under "${name}"; list it in the ${REFERENCE_GROUP} group and link it from the pages it supports`);
        return;
      }
      if (isOverview || KIND_ORDER_EXEMPT_GROUPS.includes(name)) return;
      if (RANK[kind] < highest) out.push(`order: in "${name}", "${item.label}" (${kind}) comes after "${highestLabel}"; order is tutorial, how-to, explanation`);
      else {
        highest = RANK[kind];
        highestLabel = item.label;
      }
    });
  };

  for (const node of tree) {
    if (node.kind === "link") out.push(`top-level: "${node.label}" is a link; every top-level entry is a group`);
    else visit(node, [], DEEPER_GROUPS[node.label] ?? MAX_GROUP_DEPTH);
  }
  for (const slug of kindOf.keys()) {
    if (!NO_SIDEBAR_SLUGS.has(slug) && !seen.has(slug)) out.push(`missing: /${slug}/ has no sidebar entry`);
  }
  return out;
}

/** Slugs of pages with no valid `type` frontmatter (exempt prefixes excluded). */
export function pagesMissingKind(pages: ReadonlyArray<Pick<PageSource, "slug" | "frontmatter">>): string[] {
  return pages.filter((p) => !isDocKind(p.frontmatter.kind) && !isKindExempt(p.slug)).map((p) => p.slug);
}

/** slug -> declared kind, for `structureBreaches`. */
export function kindMap(pages: ReadonlyArray<Pick<PageSource, "slug" | "frontmatter">>): Map<string, DocKind | undefined> {
  return new Map(pages.map((p) => [p.slug, isDocKind(p.frontmatter.kind) ? p.frontmatter.kind : undefined]));
}

/** Indented outline of the tree: groups with their direct item count, links with their kind. */
export function renderTree(tree: readonly SidebarNode[], kindOf: ReadonlyMap<string, DocKind | undefined>, indent = ""): string[] {
  return tree.flatMap((n) =>
    n.kind === "group"
      ? [`${indent}${n.label} (${n.items.length})`, ...renderTree(n.items, kindOf, `${indent}  `)]
      : [`${indent}- ${n.label} [${kindOf.get(n.slug) ?? "untyped"}] /${n.slug}/`],
  );
}
