import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** One heading inside a page or skill, with the anchor the docs site renders for it. */
export interface Heading {
  readonly depth: number;
  readonly text: string;
  readonly anchor: string;
}

/**
 * The four Diátaxis kinds a docs page can be (its `type` frontmatter): tutorial (a lesson to follow),
 * how-to (steps to one goal), reference (facts to look up), explanation (how and why it works).
 * The docs site owns the list (`apps/docs/src/content/doc-kinds.ts`); a test pins the two together.
 * Called `DocType` here because `kind` already means docs / skills / examples in this package.
 */
export const DOC_TYPES = ["tutorial", "how-to", "reference", "explanation"] as const;
export type DocType = (typeof DOC_TYPES)[number];

/** True when `value` is one of the four {@link DOC_TYPES}. */
export const isDocType = (value: unknown): value is DocType => typeof value === "string" && (DOC_TYPES as readonly string[]).includes(value);

/** One docs-site page, as plain markdown (frontmatter, MDX imports and components stripped). */
export interface DocPage {
  /** Route path, e.g. `guides/tools/mcp-tools`; the root page is `index`. */
  readonly path: string;
  readonly title: string;
  readonly description: string;
  /** Absolute docs-site URL. */
  readonly url: string;
  readonly headings: readonly Heading[];
  readonly body: string;
  /** The page's Diátaxis kind (`type` frontmatter). */
  readonly docType: DocType;
  /** The page does a second kind's job too (`mixed: true` frontmatter); `docType` is the dominant kind. */
  readonly mixed: boolean;
  /** The What's New page or a per-release page under it. Left out of search unless asked for. */
  readonly releaseNote: boolean;
  /** Top-level sidebar group, e.g. `Build`. Empty for a page outside the sidebar (the home page). */
  readonly group: string;
  /** Sub-group path inside `group`, e.g. `Tools`; empty when the page is a direct item of the group. */
  readonly subgroup: string;
  /** 1-based place among the group's pages in sidebar reading order; 0 outside the sidebar. */
  readonly position: number;
  /** The page is its group's overview: the first link of the group. */
  readonly overview: boolean;
}

/** One consumer skill (`apps/docs/skills/<name>/SKILL.md`). */
export interface SkillEntry {
  readonly name: string;
  readonly description: string;
  readonly headings: readonly Heading[];
  /** SKILL.md without its frontmatter. */
  readonly body: string;
}

/** One runnable example from `apps/examples/src`. */
export interface ExampleEntry {
  /** Path relative to `apps/examples/src`, e.g. `tools/06-mcp-filesystem.ts`. */
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly language: "typescript" | "markdown";
  readonly source: string;
}

/** The content bundle `scripts/build-content.ts` writes to `generated/content.json`. */
export interface ContentBundle {
  /** 2 since docs pages carry their kind and sidebar place; a format 1 bundle is rejected. */
  readonly format: 2;
  /** Package version the content was built with (lockstep with `reactive-agents`). */
  readonly version: string;
  readonly docsBaseUrl: string;
  /** Top-level sidebar groups of the docs site, in sidebar order. */
  readonly groups: readonly string[];
  readonly docs: readonly DocPage[];
  readonly skills: readonly SkillEntry[];
  readonly examples: readonly ExampleEntry[];
}

/** Why the bundled content could not be loaded. */
export interface ContentError {
  readonly _tag: "ContentError";
  readonly reason: "missing" | "unreadable" | "invalid";
  readonly message: string;
}

/** Result of loading or validating a content bundle. */
export type ContentResult =
  | { readonly _tag: "Ok"; readonly bundle: ContentBundle }
  | ContentError;

/**
 * Where the bundled content lives, in load order. An npm install has `dist/content.js`: tsup builds it
 * from `generated/content.json` as its own entry, so it ships with the bundle and the shipped-assets
 * gate can see that statically. Repo code runs from `src/`, which has no `content.js`, and reads the
 * JSON that `scripts/build-content.ts` wrote.
 */
export const BUNDLED_CONTENT_URLS: readonly [URL, URL] = [
  new URL("./content.js", import.meta.url),
  new URL("../generated/content.json", import.meta.url),
];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const stringsOk = (v: Record<string, unknown>, keys: readonly string[]): boolean => keys.every((k) => isString(v[k]));

const isHeading = (v: unknown): v is Heading => isRecord(v) && typeof v["depth"] === "number" && stringsOk(v, ["text", "anchor"]);
const headingsOk = (v: Record<string, unknown>): boolean => Array.isArray(v["headings"]) && v["headings"].every(isHeading);

const isDocPage = (v: unknown): v is DocPage =>
  isRecord(v) &&
  stringsOk(v, ["path", "title", "description", "url", "body", "group", "subgroup"]) &&
  headingsOk(v) &&
  isDocType(v["docType"]) &&
  typeof v["mixed"] === "boolean" &&
  typeof v["releaseNote"] === "boolean" &&
  typeof v["overview"] === "boolean" &&
  typeof v["position"] === "number";
const isSkill = (v: unknown): v is SkillEntry => isRecord(v) && stringsOk(v, ["name", "description", "body"]) && headingsOk(v);
const isExample = (v: unknown): v is ExampleEntry =>
  isRecord(v) && stringsOk(v, ["path", "title", "summary", "source"]) && (v["language"] === "typescript" || v["language"] === "markdown");

/** Validate an unknown JSON value as a {@link ContentBundle}. */
export function parseContentBundle(raw: unknown): ContentResult {
  const invalid = (message: string): ContentError => ({ _tag: "ContentError", reason: "invalid", message });
  if (!isRecord(raw)) return invalid("content bundle is not an object");
  const { format, version, docsBaseUrl, groups, docs, skills, examples } = raw;
  if (format !== 2) return invalid(`unsupported content format ${String(format)} (this server reads format 2; rebuild the bundle)`);
  if (!isString(version) || !isString(docsBaseUrl)) return invalid("content bundle lacks version or docsBaseUrl");
  if (!Array.isArray(groups) || !groups.every(isString)) return invalid("content bundle has a malformed groups list");
  if (!Array.isArray(docs) || !docs.every(isDocPage)) return invalid("content bundle has a malformed docs list");
  if (!Array.isArray(skills) || !skills.every(isSkill)) return invalid("content bundle has a malformed skills list");
  if (!Array.isArray(examples) || !examples.every(isExample)) return invalid("content bundle has a malformed examples list");
  return { _tag: "Ok", bundle: { format, version, docsBaseUrl, groups, docs, skills, examples } };
}

/** Read and validate a content bundle from a file. */
export function loadContentFile(file: string | URL): ContentResult {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    const missing = isRecord(cause) && cause["code"] === "ENOENT";
    return {
      _tag: "ContentError",
      reason: missing ? "missing" : "unreadable",
      message: missing
        ? `content bundle not found at ${path} (in the repo, run \`bun run --cwd packages/docs-mcp build\`)`
        : `content bundle at ${path} is unreadable: ${String(cause)}`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    return { _tag: "ContentError", reason: "invalid", message: `content bundle at ${path} is not JSON: ${String(cause)}` };
  }
  return parseContentBundle(raw);
}

/** Load the content bundle shipped with this package. No network access. */
export async function loadBundledContent(): Promise<ContentResult> {
  const [moduleUrl, jsonUrl] = BUNDLED_CONTENT_URLS;
  if (!existsSync(fileURLToPath(moduleUrl))) return loadContentFile(jsonUrl);
  let mod: unknown;
  try {
    mod = await import(moduleUrl.href);
  } catch (cause) {
    return { _tag: "ContentError", reason: "unreadable", message: `content module ${moduleUrl.href} failed to load: ${String(cause)}` };
  }
  return parseContentBundle(isRecord(mod) ? mod["default"] : undefined);
}
