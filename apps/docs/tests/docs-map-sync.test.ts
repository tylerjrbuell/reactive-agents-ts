import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_PATH, DOCS_ROOT, extractSidebarText, loadPages, parseSidebar } from "../scripts/ia-inventory";
import { DOCS_MAP_GROUPS } from "../src/data/docs-map";

/**
 * The "Browse the docs" map (home page and 404) mirrors the sidebar's
 * top-level groups. These tests fail when the two drift: a sidebar group is
 * added, renamed, removed or reordered without the map, or a map link points
 * at a page that does not exist or is filed under another sidebar group.
 */
const config = readFileSync(CONFIG_PATH, "utf8");
const pages = loadPages(DOCS_ROOT);

/** Top-level sidebar group labels, in config order. */
function sidebarGroupLabels(): string[] {
  const raw = new Function(`return ${extractSidebarText(config)}`)() as Array<{ label?: string } | string>;
  return raw.map((g) => (typeof g === "string" ? g : (g.label ?? "?")));
}

/** "/guides/tools/" -> "guides/tools" (the slug form used by ia-inventory). */
const slugOfHref = (href: string) => href.replace(/^\/|\/$/g, "");

describe("docs map stays in step with the sidebar", () => {
  it("has the sidebar's top-level groups: same names, same order", () => {
    expect(DOCS_MAP_GROUPS.map((g) => g.name)).toEqual(sidebarGroupLabels());
  });

  it("every group heading links to the group's overview: the first sidebar link of the group", () => {
    const firstLinkOf = new Map<string, string>();
    for (const e of parseSidebar(config, pages)) {
      const top = e.group.split(" > ")[0] ?? "";
      if (!firstLinkOf.has(top)) firstLinkOf.set(top, e.slug);
    }
    for (const g of DOCS_MAP_GROUPS) {
      expect(g.overview).toMatch(/^\/[a-z0-9/-]+\/$/);
      expect({ group: g.name, overview: slugOfHref(g.overview) }).toEqual({ group: g.name, overview: firstLinkOf.get(g.name) ?? "" });
    }
    const src = readFileSync(resolve(import.meta.dir, "../src/components/DocsMap.astro"), "utf8");
    expect(src).toContain('<h3 class="ra-docsmap-name"><a href={g.overview}');
  });

  it("DocsMap.astro renders the shared groups, not a private list", () => {
    const src = readFileSync(resolve(import.meta.dir, "../src/components/DocsMap.astro"), "utf8");
    expect(src).toContain('import { DOCS_MAP_GROUPS as groups } from "../data/docs-map";');
    expect(src).not.toMatch(/const groups\s*=/);
  });

  it("every link is a trailing-slash route to an existing page", () => {
    const slugs = new Set(pages.map((p) => p.slug));
    for (const g of DOCS_MAP_GROUPS) {
      expect(g.links.length).toBeGreaterThanOrEqual(1);
      for (const l of g.links) {
        expect(l.href).toMatch(/^\/[a-z0-9/-]+\/$/);
        expect({ href: l.href, exists: slugs.has(slugOfHref(l.href)) }).toEqual({ href: l.href, exists: true });
      }
    }
  });

  it("every link sits under the sidebar group the map files it under", () => {
    const topGroupsOf = new Map<string, Set<string>>();
    for (const e of parseSidebar(config, pages)) {
      const top = e.group.split(" > ")[0] ?? "";
      if (!topGroupsOf.has(e.slug)) topGroupsOf.set(e.slug, new Set());
      topGroupsOf.get(e.slug)!.add(top);
    }
    for (const g of DOCS_MAP_GROUPS) {
      for (const l of g.links) {
        // A page can be listed twice (a Cookbook recipe also filed under its topic group).
        const found = topGroupsOf.get(slugOfHref(l.href)) ?? new Set<string>();
        expect({ href: l.href, inGroup: found.has(g.name) }).toEqual({ href: l.href, inGroup: true });
      }
    }
  });

  it("no link appears twice", () => {
    const hrefs = DOCS_MAP_GROUPS.flatMap((g) => g.links.map((l) => l.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });
});
