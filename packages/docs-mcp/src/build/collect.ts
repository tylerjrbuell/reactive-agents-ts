import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { ContentBundle, DocPage, ExampleEntry, SkillEntry } from "../content.js";
import { extractHeadings, mdxToMarkdown, splitFrontmatter } from "./markdown.js";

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

function collectDocs(dir: string): DocPage[] {
  const pages: DocPage[] = [];
  for (const file of walk(dir)) {
    const ext = extname(file);
    if (ext !== ".md" && ext !== ".mdx") continue;
    const rel = relative(dir, file);
    const { data, body } = splitFrontmatter(readFileSync(file, "utf8"));
    if (data["draft"] === "true") continue;
    const path = data["slug"] !== undefined ? data["slug"].replace(/^\/+|\/+$/g, "") || "index" : docPathOf(rel);
    if (path === "404") continue;
    // Site-relative links (`](/guides/x/)`) become absolute so they work outside the site.
    const markdown = (ext === ".mdx" ? mdxToMarkdown(body) : body.trim()).replace(/\]\(\/(?!\/)/g, `](${DOCS_BASE_URL}`);
    pages.push({
      path,
      title: data["title"] ?? path,
      description: data["description"] ?? "",
      url: docUrlOf(path),
      headings: extractHeadings(markdown),
      body: markdown,
    });
  }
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

/** Title and summary from a leading JSDoc block or `//` comment run. */
export function describeTypeScript(source: string, fallbackTitle: string): { title: string; summary: string } {
  const text = source.replace(/\r\n/g, "\n").replace(/^#!.*\n/, "");
  let comment: string[] = [];
  const jsdoc = /^\s*\/\*\*([\s\S]*?)\*\//.exec(text);
  if (jsdoc) comment = (jsdoc[1] ?? "").split("\n").map((l) => l.replace(/^\s*\*\s?/, ""));
  else {
    const lineComments = /^(?:\s*\/\/.*\n)+/.exec(text);
    if (lineComments) comment = lineComments[0].split("\n").map((l) => l.replace(/^\s*\/\/\s?/, ""));
  }
  return titleAndSummary(comment, fallbackTitle);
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

function collectExamples(dir: string): ExampleEntry[] {
  const out: ExampleEntry[] = [];
  for (const file of walk(dir)) {
    const ext = extname(file);
    if (ext !== ".ts" && ext !== ".md") continue;
    const path = toPosix(relative(dir, file));
    const source = readFileSync(file, "utf8");
    const language = ext === ".ts" ? "typescript" : "markdown";
    const { title, summary } = language === "typescript" ? describeTypeScript(source, path) : describeMarkdown(source, path);
    out.push({ path, title, summary, language, source });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Build the content bundle from a repo checkout: docs pages, consumer skills and examples.
 * Deterministic for a given tree (sorted, no timestamps), so the bundle diffs cleanly.
 */
export function collectContent(repoRoot: string, version: string): ContentBundle | CollectError {
  for (const rel of Object.values(CONTENT_SOURCES)) {
    if (!existsSync(join(repoRoot, rel))) return { _tag: "CollectError", message: `content source missing: ${join(repoRoot, rel)}` };
  }
  const bundle: ContentBundle = {
    format: 1,
    version,
    docsBaseUrl: DOCS_BASE_URL,
    docs: collectDocs(join(repoRoot, CONTENT_SOURCES.docs)),
    skills: collectSkills(join(repoRoot, CONTENT_SOURCES.skills)),
    examples: collectExamples(join(repoRoot, CONTENT_SOURCES.examples)),
  };
  if (bundle.docs.length === 0 || bundle.skills.length === 0 || bundle.examples.length === 0)
    return { _tag: "CollectError", message: "a content source produced no entries" };
  return bundle;
}
