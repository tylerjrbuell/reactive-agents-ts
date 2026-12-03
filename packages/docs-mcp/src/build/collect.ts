import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { DOC_TYPES, isDocType, type ContentBundle, type DocPage, type ExampleEntry, type SkillEntry } from "../content.js";
import { loadDocsSite, type DocsSite } from "./docs-site.js";
import { extractHeadings, splitFrontmatter } from "./markdown.js";

/** Public docs site. Page URLs are `<base><path>/`. */
export const DOCS_BASE_URL = "https://docs.reactiveagents.dev/";

/** Repo-relative source directories the bundle is built from. */
export const CONTENT_SOURCES = {
  docs: "apps/docs/src/content/docs",
  skills: "apps/docs/skills",
  examples: "apps/examples/src",
} as const;

/** Why a content source could not be collected. */
export interface CollectError {
  readonly _tag: "CollectError";
  readonly message: string;
}

const toPosix = (p: string): string => p.split(sep).join("/");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** Docs route path for a content file: `guides/tools/mcp-tools.mdx` -> `guides/tools/mcp-tools`; `a/index.mdx` -> `a`. */
export function docPathOf(relFile: string): string {
  const noExt = toPosix(relFile).replace(/\.mdx?$/, "");
  if (noExt === "index") return "index";
  return noExt.replace(/\/index$/, "");
}

/** Absolute docs URL for a route path. */
export const docUrlOf = (path: string): string => (path === "index" ? DOCS_BASE_URL : `${DOCS_BASE_URL}${path}/`);

/**
 * Collect the docs pages. Each page's body is converted by the docs site's own markdown-twin conversion
 * (`site.toMarkdown`): component tags become text, links become absolute page URLs. Its kind comes from
 * `type` frontmatter and its group and place from the sidebar. A page with no valid `type` fails the build.
 */
function collectDocs(dir: string, site: DocsSite): DocPage[] | CollectError {
  const pages: DocPage[] = [];
  const untyped: string[] = [];
  for (const file of walk(dir)) {
    const ext = extname(file);
    if (ext !== ".md" && ext !== ".mdx") continue;
    const rel = relative(dir, file);
    const { data, body } = splitFrontmatter(readFileSync(file, "utf8"));
    if (data["draft"] === "true") continue;
    const path = data["slug"] !== undefined ? data["slug"].replace(/^\/+|\/+$/g, "") || "index" : docPathOf(rel);
    if (path === "404") continue;
    const slug = path === "index" ? "" : path;
    const docType = data["type"];
    if (!isDocType(docType)) {
      untyped.push(`${toPosix(rel)} (type: ${docType ?? "none"})`);
      continue;
    }
    const markdown = site.toMarkdown(body, { mdx: ext === ".mdx", slug });
    const place = site.places.get(slug);
    pages.push({
      path,
      title: data["title"] ?? path,
      description: data["description"] ?? "",
      url: docUrlOf(path),
      headings: extractHeadings(markdown),
      body: markdown,
      docType,
      mixed: data["mixed"] === "true",
      releaseNote: site.isReleaseNotes(slug),
      group: place?.group ?? "",
      subgroup: place?.subgroup ?? "",
      position: place?.position ?? 0,
      overview: place?.overview ?? false,
    });
  }
  if (untyped.length > 0)
    return { _tag: "CollectError", message: `docs pages without a \`type\` of ${DOC_TYPES.join(", ")}: ${untyped.join("; ")}` };
  return pages.sort((a, b) => a.path.localeCompare(b.path));
}

function collectSkills(dir: string): SkillEntry[] {
  const skills: SkillEntry[] = [];
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const { data, body } = splitFrontmatter(readFileSync(file, "utf8"));
    const text = body.trim();
    skills.push({ name: data["name"] ?? name, description: data["description"] ?? "", headings: extractHeadings(text), body: text });
  }
  return skills;
}

/** Lines of the header comment of a TypeScript file: the leading JSDoc block or `//` comment run. Empty when there is none. */
function headerComment(source: string): string[] {
  const text = source.replace(/\r\n/g, "\n").replace(/^#!.*\n/, "");
  const jsdoc = /^\s*\/\*\*([\s\S]*?)\*\//.exec(text);
  if (jsdoc) return (jsdoc[1] ?? "").split("\n").map((l) => l.replace(/^\s*\*\s?/, ""));
  const lineComments = /^(?:\s*\/\/.*\n)+/.exec(text);
  return lineComments ? lineComments[0].split("\n").map((l) => l.replace(/^\s*\/\/\s?/, "")) : [];
}

/** Title and summary from a leading JSDoc block or `//` comment run. */
export function describeTypeScript(source: string, fallbackTitle: string): { title: string; summary: string } {
  return titleAndSummary(headerComment(source), fallbackTitle);
}

/** Title (first `#` heading or first line) and first paragraph of a markdown file. */
export function describeMarkdown(source: string, fallbackTitle: string): { title: string; summary: string } {
  const lines = splitFrontmatter(source).body.split("\n");
  const h = lines.findIndex((l) => /^#\s+/.test(l));
  if (h < 0) return titleAndSummary(lines, fallbackTitle);
  return titleAndSummary([(lines[h] ?? "").replace(/^#\s+/, ""), ...lines.slice(h + 1)], fallbackTitle);
}

function titleAndSummary(lines: readonly string[], fallbackTitle: string): { title: string; summary: string } {
  const trimmed = lines.map((l) => l.trim());
  const start = trimmed.findIndex((l) => l !== "");
  if (start < 0) return { title: fallbackTitle, summary: "" };
  const title = trimmed[start] ?? fallbackTitle;
  const rest = trimmed.slice(start + 1);
  const pStart = rest.findIndex((l) => l !== "");
  if (pStart < 0) return { title, summary: "" };
  const pEnd = rest.findIndex((l, i) => i > pStart && l === "");
  const paragraph = rest.slice(pStart, pEnd < 0 ? undefined : pEnd).join(" ");
  return { title, summary: paragraph.length > 300 ? `${paragraph.slice(0, 297)}...` : paragraph };
}

/** Why a `.ts` or `.md` file under `apps/examples/src` is left out of the example index. */
export type ExampleExclusionReason =
  /** `*.test.ts`: a test of an example, not an example. */
  | "test-file"
  /** `README.md`: a directory listing, not runnable code. */
  | "readme"
  /** A file beside or below an `index.ts`: part of a multi-file demo that only runs through that `index.ts`. */
  | "demo-module"
  /** Header comment says `xfail`, `Aspirational` or `GAP STATEMENT`: it documents a missing feature and is expected to fail. */
  | "expected-failure"
  /** Header comment title says `Live probe`: a maintainer's check of framework internals against a live model. */
  | "internal-probe"
  /** No header comment to summarize it, so a result row could not say what it shows. */
  | "no-summary";

/** One file left out of the example index, with the reason. */
export interface ExcludedExample {
  readonly path: string;
  readonly reason: ExampleExclusionReason;
}

const EXPECTED_FAILURE = /\bxfail\b|\baspirational\b|GAP STATEMENT/i;
const INTERNAL_PROBE = /^live (\w+ )?probe\b/i;

/**
 * The one rule for what the example index holds: a runnable, user-facing entry file that says what it shows.
 * Returns why `path` is left out, or `undefined` when it is indexed. Whatever is indexed can be pasted into
 * user code by a coding agent, so the rule runs when the bundle is built: an excluded file is in no search
 * result, no listing and no `get_example` answer.
 *
 * Checked in order:
 * 1. `test-file`: `*.test.ts`.
 * 2. `readme`: `README.md`.
 * 3. `demo-module`: any file in a directory tree that has an `index.ts`, except that `index.ts`.
 * 4. `expected-failure`: the header comment contains `xfail`, `Aspirational` or `GAP STATEMENT`.
 * 5. `internal-probe`: the header comment's title starts with `Live probe`.
 * 6. `no-summary`: no summary can be derived from the header comment (or, for markdown, the first paragraph).
 *
 * Markers are read from the header comment only: a working example that mentions `xfail` in its body stays.
 *
 * Expected-failure files and maintainer probes live in `apps/examples/internal/`, outside the indexed
 * folder, so rules 4 and 5 normally match nothing. They stay as a guard for a file put in the wrong place.
 *
 * @param path Path relative to `apps/examples/src`, with `/` separators.
 * @param source File contents.
 * @param demoDirs Directories (relative, `/` separators) that contain an `index.ts`.
 */
export function exampleExclusion(path: string, source: string, demoDirs: ReadonlySet<string>): ExampleExclusionReason | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/\.test\.ts$/.test(name)) return "test-file";
  if (/^readme\.md$/i.test(name)) return "readme";
  const parts = path.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (demoDirs.has(dir) && path !== `${dir}/index.ts`) return "demo-module";
  }
  if (name.endsWith(".ts")) {
    const header = headerComment(source);
    if (EXPECTED_FAILURE.test(header.join("\n"))) return "expected-failure";
    if (INTERNAL_PROBE.test(describeTypeScript(source, "").title)) return "internal-probe";
    if (describeTypeScript(source, "").summary === "") return "no-summary";
  } else if (describeMarkdown(source, "").summary === "") return "no-summary";
  return undefined;
}

/**
 * Collect the example index from `apps/examples/src`: every `.ts` and `.md` file that passes
 * {@link exampleExclusion}, plus the list of files left out and why.
 */
export function collectExamples(dir: string): { examples: ExampleEntry[]; excluded: ExcludedExample[] } {
  const files = walk(dir)
    .filter((f) => extname(f) === ".ts" || extname(f) === ".md")
    .map((file) => ({ file, path: toPosix(relative(dir, file)) }));
  const demoDirs = new Set(files.filter((f) => f.path.endsWith("/index.ts")).map((f) => f.path.slice(0, -"/index.ts".length)));
  const examples: ExampleEntry[] = [];
  const excluded: ExcludedExample[] = [];
  for (const { file, path } of files) {
    const source = readFileSync(file, "utf8");
    const reason = exampleExclusion(path, source, demoDirs);
    if (reason !== undefined) {
      excluded.push({ path, reason });
      continue;
    }
    const language = extname(file) === ".ts" ? "typescript" : "markdown";
    const { title, summary } = language === "typescript" ? describeTypeScript(source, path) : describeMarkdown(source, path);
    examples.push({ path, title, summary, language, source });
  }
  const byPath = (a: { path: string }, b: { path: string }): number => a.path.localeCompare(b.path);
  return { examples: examples.sort(byPath), excluded: excluded.sort(byPath) };
}

/**
 * Build the content bundle from a repo checkout: docs pages, consumer skills and examples.
 * Deterministic for a given tree (sorted, no timestamps), so the bundle diffs cleanly.
 *
 * Async because it imports the docs site's sources for the page kinds, the sidebar and the markdown
 * conversion (see `loadDocsSite`); run it under Bun.
 */
export async function collectContent(repoRoot: string, version: string): Promise<ContentBundle | CollectError> {
  for (const rel of Object.values(CONTENT_SOURCES)) {
    if (!existsSync(join(repoRoot, rel))) return { _tag: "CollectError", message: `content source missing: ${join(repoRoot, rel)}` };
  }
  const site = await loadDocsSite(repoRoot);
  if ("_tag" in site) return site;
  const drift = [...DOC_TYPES].sort().join() !== [...site.kinds].sort().join();
  if (drift) return { _tag: "CollectError", message: `docs site kinds (${site.kinds.join(", ")}) differ from DOC_TYPES (${DOC_TYPES.join(", ")})` };
  const docs = collectDocs(join(repoRoot, CONTENT_SOURCES.docs), site);
  if ("_tag" in docs) return docs;
  const bundle: ContentBundle = {
    format: 2,
    version,
    docsBaseUrl: DOCS_BASE_URL,
    groups: site.groups,
    docs,
    skills: collectSkills(join(repoRoot, CONTENT_SOURCES.skills)),
    examples: collectExamples(join(repoRoot, CONTENT_SOURCES.examples)).examples,
  };
  if (bundle.docs.length === 0 || bundle.skills.length === 0 || bundle.examples.length === 0)
    return { _tag: "CollectError", message: "a content source produced no entries" };
  return bundle;
}
