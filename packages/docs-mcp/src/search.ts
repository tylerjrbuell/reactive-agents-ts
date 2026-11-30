import { slugifyHeading as slug } from "./build/markdown.js";
import type { ContentBundle } from "./content.js";

/** What a search can return. */
export type ContentKind = "docs" | "skills" | "examples";

/** One ranked search result. */
export interface SearchHit {
  readonly kind: ContentKind;
  /** Docs route path, skill name or example path: the argument for `get_doc`, `get_skill` or `get_example`. */
  readonly id: string;
  readonly title: string;
  /** Docs-site URL (with the best section's anchor) for docs pages; absent for skills and examples. */
  readonly url?: string;
  /** Heading of the best-matching section, when it is not the top of the entry. */
  readonly section?: string;
  readonly snippet: string;
  readonly score: number;
}

/** Search options. */
export interface SearchOptions {
  /** Max hits (default 5). */
  readonly limit?: number;
  /** Restrict to some kinds (default all). */
  readonly kinds?: readonly ContentKind[];
}

interface Field {
  readonly tf: ReadonlyMap<string, number>;
  readonly length: number;
}

interface Section {
  readonly heading: string;
  readonly anchor: string;
  readonly text: string;
  readonly terms: ReadonlySet<string>;
}

interface Entry {
  readonly kind: ContentKind;
  readonly id: string;
  readonly title: string;
  readonly url: string | undefined;
  /** title, headings, body */
  readonly fields: readonly [Field, Field, Field];
  readonly sections: readonly Section[];
}

/** An in-memory BM25 index over a content bundle. Build once per process. */
export interface SearchIndex {
  readonly entries: readonly Entry[];
  readonly df: ReadonlyMap<string, number>;
  readonly avgLength: readonly [number, number, number];
}

const STOPWORDS = new Set(
  "a add an and are as at be by can do does for from how i in is it me my need of on or should that the this to use using want we what when where which with you your".split(
    " ",
  ),
);

/**
 * Lower-cased word tokens. Identifiers are indexed whole and by their camelCase / snake_case parts,
 * so `withMCP` matches `withmcp`, `with` and `mcp`. Stopwords are dropped.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9_]+/g)) {
    const word = m[0];
    const lower = word.toLowerCase();
    if (lower.length > 1 && !STOPWORDS.has(lower)) out.push(lower);
    const parts = word.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    if (parts.length < 2) continue;
    for (const p of parts) {
      const lp = p.toLowerCase();
      if (lp.length > 1 && !STOPWORDS.has(lp)) out.push(lp);
    }
  }
  return out;
}

const field = (text: string): Field => {
  const tf = new Map<string, number>();
  const tokens = tokenize(text);
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  return { tf, length: tokens.length };
};

/** Split markdown into heading-led sections (fences respected). The first section has no heading. */
function sections(markdown: string): Section[] {
  const out: Section[] = [];
  let heading = "";
  let buf: string[] = [];
  let fence: string | null = null;
  const flush = (): void => {
    const text = buf.join("\n").trim();
    if (text !== "" || heading !== "") out.push({ heading, anchor: slug(heading), text, terms: new Set(tokenize(`${heading}\n${text}`)) });
  };
  for (const line of markdown.split("\n")) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f && fence === null) fence = f[1] ?? "```";
    else if (fence !== null && line.trim().startsWith(fence)) fence = null;
    const h = fence === null ? /^#{1,6}\s+(.+?)\s*#*$/.exec(line) : null;
    if (h) {
      flush();
      heading = (h[1] ?? "").replace(/[`*_]/g, "");
      buf = [];
    } else buf.push(line);
  }
  flush();
  return out;
}

/** Build the search index for a bundle. */
export function buildSearchIndex(bundle: ContentBundle): SearchIndex {
  const entries: Entry[] = [];
  for (const d of bundle.docs)
    entries.push({
      kind: "docs",
      id: d.path,
      title: d.title,
      url: d.url,
      fields: [field(`${d.title} ${d.path}`), field(d.headings.map((h) => h.text).join("\n")), field(`${d.description}\n${d.body}`)],
      sections: sections(`${d.description}\n\n${d.body}`),
    });
  for (const s of bundle.skills)
    entries.push({
      kind: "skills",
      id: s.name,
      title: s.name,
      url: undefined,
      fields: [field(s.name), field(s.headings.map((h) => h.text).join("\n")), field(`${s.description}\n${s.body}`)],
      sections: sections(`${s.description}\n\n${s.body}`),
    });
  for (const e of bundle.examples)
    entries.push({
      kind: "examples",
      id: e.path,
      title: e.title,
      url: undefined,
      fields: [field(`${e.title} ${e.path}`), field(e.summary), field(e.source)],
      sections: [{ heading: "", anchor: "", text: `${e.summary}\n\n${e.source}`, terms: new Set(tokenize(e.source)) }],
    });

  const df = new Map<string, number>();
  const sums: [number, number, number] = [0, 0, 0];
  for (const e of entries) {
    const seen = new Set<string>();
    e.fields.forEach((f, i) => {
      sums[i as 0 | 1 | 2] += f.length;
      for (const t of f.tf.keys()) seen.add(t);
    });
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = Math.max(entries.length, 1);
  return { entries, df, avgLength: [sums[0] / n || 1, sums[1] / n || 1, sums[2] / n || 1] };
}

const FIELD_WEIGHTS = [3, 1.5, 1] as const;
/** Docs pages are the canonical answer; skills and examples rank slightly below at equal relevance. */
const KIND_WEIGHTS: Readonly<Record<ContentKind, number>> = { docs: 1, skills: 0.9, examples: 0.8 };
const TITLE_BONUS = 1;
const HEADING_BONUS = 0.3;
const K1 = 1.2;
const B = 0.75;

const idfOf = (index: SearchIndex, term: string): number => {
  const n = index.entries.length;
  const d = index.df.get(term) ?? 0;
  return Math.log(1 + (n - d + 0.5) / (d + 0.5));
};

function snippetOf(section: Section, terms: readonly string[]): string {
  const text = section.text.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  // Centre on the rarest term that occurs (terms arrive sorted by idf, highest first).
  let at = -1;
  for (const t of terms) {
    at = lower.indexOf(t);
    if (at >= 0) break;
  }
  const start = Math.max(0, at - 80);
  const end = Math.min(text.length, (at < 0 ? 0 : at) + 200);
  return `${start > 0 ? "..." : ""}${text.slice(start, end).trim()}${end < text.length ? "..." : ""}`;
}

/** Rank entries for a free-text query with field-weighted BM25. Empty for a query with no searchable words. */
export function search(index: SearchIndex, query: string, options: SearchOptions = {}): SearchHit[] {
  const limit = Math.max(1, Math.min(options.limit ?? 5, 50));
  const kinds = new Set(options.kinds ?? ["docs", "skills", "examples"]);
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return [];
  const idf = new Map(terms.map((t) => [t, idfOf(index, t)]));

  const scored: { entry: Entry; score: number }[] = [];
  for (const entry of index.entries) {
    if (!kinds.has(entry.kind)) continue;
    let score = 0;
    for (const t of terms) {
      let tfw = 0;
      entry.fields.forEach((f, i) => {
        const tf = f.tf.get(t) ?? 0;
        if (tf === 0) return;
        const norm = 1 - B + (B * f.length) / (index.avgLength[i as 0 | 1 | 2] ?? 1);
        tfw += (FIELD_WEIGHTS[i as 0 | 1 | 2] * tf) / norm;
      });
      if (tfw === 0) continue;
      // BM25F saturates the body quickly, so a title or heading hit adds a flat bonus on top:
      // a page named for the term beats a page that only mentions it often.
      const bonus = (entry.fields[0].tf.has(t) ? TITLE_BONUS : 0) + (entry.fields[1].tf.has(t) ? HEADING_BONUS : 0);
      score += (idf.get(t) ?? 0) * ((tfw * (K1 + 1)) / (tfw + K1) + bonus);
    }
    if (score > 0) scored.push({ entry, score: score * KIND_WEIGHTS[entry.kind] });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));

  const byIdf = [...terms].sort((a, b) => (idf.get(b) ?? 0) - (idf.get(a) ?? 0));
  return scored.slice(0, limit).map(({ entry, score }) => {
    let best: Section | undefined;
    let bestScore = -1;
    for (const s of entry.sections) {
      let sc = 0;
      for (const t of terms) if (s.terms.has(t)) sc += idf.get(t) ?? 0;
      if (sc > bestScore) {
        best = s;
        bestScore = sc;
      }
    }
    const section = best?.heading !== "" ? best?.heading : undefined;
    const url = entry.url !== undefined && best !== undefined && best.anchor !== "" ? `${entry.url}#${best.anchor}` : entry.url;
    return {
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      ...(url !== undefined ? { url } : {}),
      ...(section !== undefined ? { section } : {}),
      snippet: best !== undefined ? snippetOf(best, byIdf) : "",
      score: Math.round(score * 100) / 100,
    };
  });
}
