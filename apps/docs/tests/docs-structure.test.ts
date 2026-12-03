import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_PATH, DOCS_ROOT, loadPages } from "../scripts/ia-inventory";
import { DOC_KINDS, DOC_KIND_LABEL, KIND_EXEMPT_PREFIXES, missingKindError } from "../src/content/doc-kinds";
import {
  KIND_ORDER_EXEMPT_GROUPS,
  RELEASE_NOTES_GROUP,
  kindMap,
  maxGroupDepth,
  pagesMissingKind,
  sidebarTree,
  structureBreaches,
  type SidebarNode,
} from "../src/content/docs-structure";
import type { DocKind } from "../src/content/doc-kinds";

/**
 * Structure gate for the docs: Diátaxis kinds on every page and the sidebar
 * caps (rules in src/content/docs-structure.ts). The first block proves each
 * rule fires on a small made-up sidebar; the second runs the rules on the real
 * sidebar and pages and fails on any breach.
 */
const link = (label: string, slug: string): SidebarNode => ({ kind: "link", label, slug });
const group = (label: string, ...items: SidebarNode[]): SidebarNode => ({ kind: "group", label, items });
const kinds = (entries: Record<string, DocKind>): Map<string, DocKind | undefined> => new Map(Object.entries(entries));

const OK_KINDS = kinds({ o: "explanation", t: "tutorial", h: "how-to", e: "explanation", r: "reference", ro: "explanation" });
const okTree = (): SidebarNode[] => [
  group("Start", link("Overview", "o"), link("Lesson", "t"), link("Task", "h"), link("Why", "e")),
  group("Reference", link("Overview", "ro"), link("API", "r")),
];

describe("docs structure rules", () => {
  it("accepts a compliant sidebar", () => {
    expect(structureBreaches(okTree(), OK_KINDS)).toEqual([]);
  });

  it("flags nesting deeper than the cap, and allows one more level under Cortex Studio", () => {
    const deep = (top: string): SidebarNode[] => [
      group(top, link("Overview", "o"), group("A", link("Lesson", "t"), group("B", link("Task", "h"), link("Why", "e")))),
    ];
    const k = kinds({ o: "explanation", t: "tutorial", h: "how-to", e: "explanation" });
    expect(structureBreaches(deep("Build"), k).filter((b) => b.startsWith("depth:"))).toHaveLength(1);
    expect(structureBreaches(deep("Cortex Studio"), k)).toEqual([]);
    expect(maxGroupDepth(deep("Build"))).toBe(3);
  });

  it("flags a group with more than 9 direct items", () => {
    const many = Array.from({ length: 9 }, (_, i) => link(`Task ${i}`, `h${i}`));
    const k = kinds({ o: "explanation", ...Object.fromEntries(many.map((m) => [(m as { slug: string }).slug, "how-to"])) });
    const breaches = structureBreaches([group("Build", link("Overview", "o"), ...many)], k);
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toStartWith("size:");
  });

  it("flags a one-child group", () => {
    const tree = [group("Build", link("Overview", "o"), group("Solo", link("Task", "h")))];
    const breaches = structureBreaches(tree, kinds({ o: "explanation", h: "how-to" }));
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toStartWith("one-child:");
  });

  it("flags a top-level group that does not open on an explanation page labelled Overview", () => {
    const k = kinds({ t: "tutorial", h: "how-to" });
    expect(structureBreaches([group("Build", link("Lesson", "t"), link("Task", "h"))], k)[0]).toStartWith("overview:");
    // Right label, wrong kind.
    expect(structureBreaches([group("Build", link("Overview", "h"), link("Lesson", "t"))], k)[0]).toStartWith("overview:");
    // A sub-group first is not an overview either.
    const nested = [group("Build", group("Sub", link("Lesson", "t"), link("Task", "h")), link("Overview", "o"))];
    expect(structureBreaches(nested, kinds({ o: "explanation", t: "tutorial", h: "how-to" })).some((b) => b.startsWith("overview:"))).toBe(true);
  });

  it("flags links out of tutorial, how-to, explanation order", () => {
    const tree = [group("Build", link("Overview", "o"), link("Why", "e"), link("Task", "h"))];
    const breaches = structureBreaches(tree, kinds({ o: "explanation", e: "explanation", h: "how-to" }));
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toStartWith("order:");
  });

  it("flags a reference page outside Reference, and a non-reference page inside it", () => {
    const outside = [group("Build", link("Overview", "o"), link("API", "r"), link("Task", "h"))];
    expect(structureBreaches(outside, kinds({ o: "explanation", r: "reference", h: "how-to" }))[0]).toStartWith("reference:");
    const inside = [group("Reference", link("Overview", "o"), link("API", "r"), link("Task", "h"))];
    expect(structureBreaches(inside, kinds({ o: "explanation", r: "reference", h: "how-to" }))[0]).toStartWith("reference:");
  });

  it("flags a page listed twice and a page with no entry", () => {
    const twice = [group("Build", link("Overview", "o"), link("Task", "h")), group("More", link("Overview", "o2"), link("Task again", "h"))];
    expect(structureBreaches(twice, kinds({ o: "explanation", o2: "explanation", h: "how-to" }))[0]).toStartWith("duplicate:");
    const absent = structureBreaches(okTree(), kinds({ ...Object.fromEntries(OK_KINDS) as Record<string, DocKind>, lost: "how-to" }));
    expect(absent).toEqual(["missing: /lost/ has no sidebar entry"]);
    // Home and 404 use the splash template and have no sidebar entry.
    expect(structureBreaches(okTree(), kinds({ ...Object.fromEntries(OK_KINDS) as Record<string, DocKind>, "": "explanation", "404": "reference" }))).toEqual([]);
  });

  it("reports a page without `type`, release notes included", () => {
    const fm = (kind: string | null) => ({ title: "T", description: "", order: null, topic: null, related: null, audience: null, kind, mixed: false, raw: "" });
    const pages = [
      { slug: "guides/a", frontmatter: fm("how-to") },
      { slug: "guides/b", frontmatter: fm(null) },
      { slug: "guides/c", frontmatter: fm("guide") },
      { slug: "guides/whats-new/v0-1", frontmatter: fm(null) },
    ];
    expect(pagesMissingKind(pages)).toEqual(["guides/b", "guides/c", "guides/whats-new/v0-1"]);
    // The build fails on the same pages (docs-loader-with-meta.ts).
    expect(missingKindError("guides/b", undefined)).toContain("missing `type`");
    expect(missingKindError("guides/a", "how-to")).toBeUndefined();
    expect(missingKindError("guides/whats-new", undefined)).toContain("missing `type`");
  });

  it("lets the exempt group (Get Started) order its direct links for a newcomer; its sub-groups keep kind order", () => {
    const k = kinds({ o: "explanation", i: "how-to", t: "tutorial" });
    const direct = [group(KIND_ORDER_EXEMPT_GROUPS[0] ?? "", link("Introduction", "o"), link("Install", "i"), link("Lesson", "t"))];
    expect(structureBreaches(direct, k)).toEqual([]);
    // The same links in any other group breach the order rule.
    expect(structureBreaches([group("Build", link("Overview", "o"), link("Install", "i"), link("Lesson", "t"))], k)[0]).toStartWith("order:");
    const nested = [group(KIND_ORDER_EXEMPT_GROUPS[0] ?? "", link("Introduction", "o"), group("Sub", link("Why", "e"), link("Task", "h")))];
    expect(structureBreaches(nested, kinds({ o: "explanation", e: "explanation", h: "how-to" })).filter((b) => b.startsWith("order:"))).toHaveLength(1);
  });

  it("allows release notes (reference pages) under Help & More only", () => {
    const k = kinds({ o: "explanation", h: "how-to", "guides/whats-new": "reference", "guides/whats-new/v0-1": "reference" });
    const notes = [link("Latest", "guides/whats-new"), link("v0.1", "guides/whats-new/v0-1")];
    expect(structureBreaches([group(RELEASE_NOTES_GROUP, link("Overview", "o"), link("Task", "h"), group("What's New", ...notes))], k)).toEqual([]);
    const elsewhere = structureBreaches([group("Build", link("Overview", "o"), link("Task", "h"), group("What's New", ...notes))], k);
    expect(elsewhere.filter((b) => b.startsWith("release-notes:"))).toHaveLength(2);
    // Any other reference page under Help & More still breaches.
    const other = structureBreaches([group(RELEASE_NOTES_GROUP, link("Overview", "o"), link("API", "r"), link("Task", "h"))], kinds({ o: "explanation", r: "reference", h: "how-to" }));
    expect(other[0]).toStartWith("reference:");
  });
});

describe("the docs follow the structure rules", () => {
  const pages = loadPages(DOCS_ROOT);
  const tree = sidebarTree(readFileSync(CONFIG_PATH, "utf8"), pages);

  it("every page declares its Diátaxis kind", () => {
    expect(pagesMissingKind(pages)).toEqual([]);
  });

  it("the sidebar has no structure breach", () => {
    expect(structureBreaches(tree, kindMap(pages))).toEqual([]);
  });

  it("no page is exempt from `type`, and only Get Started is exempt from kind order", () => {
    expect([...KIND_EXEMPT_PREFIXES]).toEqual([]);
    expect([...KIND_ORDER_EXEMPT_GROUPS]).toEqual(["Get Started"]);
  });

  it("the content schema, the loader and the title badge use the one kind list", () => {
    expect(Object.keys(DOC_KIND_LABEL).sort()).toEqual([...DOC_KINDS].sort());
    const read = (p: string) => readFileSync(resolve(import.meta.dir, p), "utf8");
    expect(read("../src/content.config.ts")).toContain("type: z.enum(DOC_KINDS)");
    expect(read("../src/content/docs-loader-with-meta.ts")).toContain("missingKindError(entry.id");
    expect(read("../src/components/PageTitle.astro")).toContain("DOC_KIND_LABEL");
  });
});
