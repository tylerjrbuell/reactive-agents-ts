import type { Heading } from "../content.js";

/** Top-level scalar frontmatter keys and the body after the frontmatter block. */
export interface SplitFrontmatter {
  readonly data: Readonly<Record<string, string>>;
  readonly body: string;
}

const unquote = (v: string): string => {
  const t = v.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) return t.slice(1, -1);
  return t;
};

/**
 * Split a `---` YAML frontmatter block off a markdown file. Reads top-level scalar keys only
 * (`key: value`, quoted values, and `>`/`|` block scalars); nested maps and lists are skipped.
 * That covers the keys the index needs (title, description, name, slug, draft).
 */
export function splitFrontmatter(source: string): SplitFrontmatter {
  const text = source.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { data: {}, body: text };
  const end = text.indexOf("\n---", 4);
  if (end < 0) return { data: {}, body: text };
  const lines = text.slice(4, end).split("\n");
  const afterFence = text.indexOf("\n", end + 4);
  const body = afterFence < 0 ? "" : text.slice(afterFence + 1);
  const data: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i] ?? "");
    if (!m) continue;
    const key = m[1] ?? "";
    const value = (m[2] ?? "").trim();
    const block = /^([>|])[-+]?$/.exec(value);
    if (block) {
      const parts: string[] = [];
      while (i + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[i + 1] ?? "")) parts.push((lines[++i] ?? "").trim());
      data[key] = (block[1] === ">" ? parts.join(" ") : parts.join("\n")).trim();
    } else if (value !== "") {
      data[key] = unquote(value);
    }
  }
  return { data, body };
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

/** True when `line` closes a fence opened with `marker`. */
const closesFence = (line: string, marker: string): boolean => {
  const t = line.trim();
  const ch = marker[0] ?? "`";
  return t.length >= marker.length && [...t].every((c) => c === ch);
};

/** A JSX component tag (capitalised name), opening, closing or self-closing, on one line. */
const COMPONENT_TAG = /<\/?[A-Z][\w.]*(?:\s+[^<>]*?)?\s*\/?>/g;
/** An MDX comment `{/* ... *\/}` on one line. */
const MDX_COMMENT = /\{\/\*[\s\S]*?\*\/\}/g;

/**
 * Turn MDX into plain markdown for an LLM reader: drop ESM `import`/`export` statements, MDX
 * comments and JSX component tags (keeping their children), leave code fences untouched.
 */
export function mdxToMarkdown(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  let mode: "text" | "import" | "comment" | "tag" = "text";
  for (const line of lines) {
    if (fence !== null) {
      out.push(line);
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    if (mode === "import") {
      if (/from\s+['"][^'"]+['"];?\s*$/.test(line)) mode = "text";
      continue;
    }
    if (mode === "comment") {
      if (line.includes("*/}")) mode = "text";
      continue;
    }
    if (mode === "tag") {
      const close = line.indexOf(">");
      if (close < 0) continue;
      mode = "text";
      const rest = line.slice(close + 1);
      if (rest.trim() !== "") out.push(rest);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1] ?? "```";
      out.push(line);
      continue;
    }
    if (/^import\s/.test(line)) {
      const single = /^import\s+['"][^'"]+['"];?\s*$/.test(line) || /from\s+['"][^'"]+['"];?\s*$/.test(line);
      if (!single) mode = "import";
      continue;
    }
    if (/^export\s+(const|let|function|default)\s/.test(line)) continue;
    let text = line.replace(MDX_COMMENT, "");
    if (text.includes("{/*")) {
      mode = "comment";
      text = text.slice(0, text.indexOf("{/*"));
    }
    // Tags only outside inline code: `Layer<R>` in backticks is prose, not a component.
    const segments = text.split("`");
    const hadTag = segments.some((s, i) => i % 2 === 0 && /<\/?[A-Z]/.test(s));
    const last = segments.length - 1;
    const stripped = segments.map((s, i) => (i % 2 === 0 ? s.replace(COMPONENT_TAG, "") : s));
    text = stripped.join("`");
    const unterminated = last % 2 === 0 ? /<[A-Z][\w.]*(?:\s[^>]*)?$/.exec(stripped[last] ?? "") : null;
    if (unterminated) {
      mode = "tag";
      text = text.slice(0, text.length - ((stripped[last] ?? "").length - unterminated.index));
    }
    if ((hadTag || mode !== "text") && text.trim() === "") continue;
    out.push(hadTag ? text.trim() : text);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The anchor github-slugger (Starlight's slugger) produces for a heading. */
export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Plain heading text: inline code ticks, emphasis and link syntax removed. */
export const headingText = (raw: string): string =>
  raw
    .replace(/\s+#+\s*$/, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .trim();

/** ATX headings outside code fences. */
export function extractHeadings(markdown: string): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1] ?? "```";
      continue;
    }
    const m = /^(#{1,6})\s+(.+)$/.exec(line);
    if (!m) continue;
    const text = headingText(m[2] ?? "");
    if (text !== "") out.push({ depth: (m[1] ?? "#").length, text, anchor: slugifyHeading(text) });
  }
  return out;
}
