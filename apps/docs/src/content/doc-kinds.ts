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
 * Slug prefixes that need no `type`. Empty: every page declares a kind. Kept
 * so a future exemption is one visible entry here, pinned by
 * tests/docs-structure.test.ts.
 */
export const KIND_EXEMPT_PREFIXES: readonly string[] = [];

/**
 * Release notes: the What's New page and the per-release pages under it. They
 * are `type: reference` (dated facts to look up), and they are the one set of
 * reference pages listed outside the Reference group: a reader looks for
 * "what changed" under Help & More. The sidebar rule that allows this is in
 * docs-structure.ts (RELEASE_NOTES_GROUP).
 */
export const RELEASE_NOTES_PREFIX = "guides/whats-new";

/** True when `slug` is the What's New page or a release-notes page under it. */
export function isReleaseNotes(slug: string): boolean {
  return slug === RELEASE_NOTES_PREFIX || slug.startsWith(`${RELEASE_NOTES_PREFIX}/`);
}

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
