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
 * That covers the keys the index needs (title, description, name, slug, draft, type, mixed).
 *
 * Page bodies are not converted here: MDX components, imports and asides are turned into markdown by the
 * docs site's own conversion (see `loadDocsSite` in docs-site.ts).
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
