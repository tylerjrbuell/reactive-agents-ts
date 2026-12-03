/**
 * The four Diátaxis kinds a docs page can be. Every page declares one in
 * frontmatter (`type`): tutorial (learn by doing), how-to (reach a goal),
 * explanation (understand) or reference (look up). A page that clearly mixes
 * kinds also sets `mixed: true` and keeps its dominant kind.
 *
 * No imports: the content schema, the docs loader and PageTitle.astro all read
 * this file during the build. The sidebar rules built on it are in
 * docs-structure.ts.
 */
export const DOC_KINDS = ["tutorial", "how-to", "explanation", "reference"] as const;
export type DocKind = (typeof DOC_KINDS)[number];

/** Reader-facing badge text per kind (PageTitle.astro). */
export const DOC_KIND_LABEL: Readonly<Record<DocKind, string>> = {
  tutorial: "Tutorial",
  "how-to": "How-to guide",
  explanation: "Explanation",
  reference: "Reference",
};

/** What each kind is for; the badge tooltip. */
export const DOC_KIND_PURPOSE: Readonly<Record<DocKind, string>> = {
  tutorial: "Tutorial: a lesson you follow step by step",
  "how-to": "How-to guide: steps to reach one goal",
  explanation: "Explanation: background on how and why it works",
  reference: "Reference: facts to look up",
};

/** Section of the Introduction page that explains the four kinds. */
export const DOC_KIND_HELP_HREF = "/guides/introduction/#how-these-docs-are-organized";

/**
 * Slug prefixes that need no `type` yet. The release notes were being edited
 * by the release session when the kinds were added (2026-12-02). To close
 * this: give them `type: reference` and empty this list. Release notes are
 * listed under Help & More, and the sidebar rule keeps reference pages under
 * Reference (docs-structure.ts), so in the same change either move the two
 * release groups under Reference or add a release-notes exception to the rule.
 */
export const KIND_EXEMPT_PREFIXES: readonly string[] = ["guides/whats-new"];

/** True when the page at `slug` needs no `type` (see KIND_EXEMPT_PREFIXES). */
export function isKindExempt(slug: string): boolean {
  return KIND_EXEMPT_PREFIXES.some((p) => slug === p || slug.startsWith(`${p}/`));
}

export function isDocKind(value: unknown): value is DocKind {
  return typeof value === "string" && (DOC_KINDS as readonly string[]).includes(value);
}

/** Build error text for a page with no `type`, or undefined when it has one or is exempt. */
export function missingKindError(id: string, type: unknown): string | undefined {
  const slug = id.replace(/\.(mdx?|md)$/, "").replace(/(^|\/)index$/, "");
  if (isDocKind(type) || isKindExempt(slug)) return undefined;
  return `${id}: missing \`type\` frontmatter (one of ${DOC_KINDS.join(", ")})`;
}
