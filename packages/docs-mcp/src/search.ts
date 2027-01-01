import { slugifyHeading as slug } from "./build/markdown.js";
import type { ContentBundle, DocType } from "./content.js";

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
  /** Docs pages only: the page's Diátaxis kind (tutorial, how-to, reference, explanation). */
  readonly docType?: DocType;
  /** Docs pages only, present when true: the page also does a second kind's job. */
  readonly mixed?: true;
  /** Docs pages only, present when true: a release-notes page. */
  readonly releaseNote?: true;
  /** Docs pages only: the sidebar group, with its sub-group when the page is in one (`Build > Tools`). */
  readonly group?: string;
}

/** Search options. */
export interface SearchOptions {
  /** Max hits (default 5). */
  readonly limit?: number;
  /** Restrict to some kinds (default all). */
  readonly kinds?: readonly ContentKind[];
  /**
   * Skip the relevance floor and return the best `limit` entries that match any query word.
   * For "closest match" suggestions, where a weak match beats none. Default false.
   */
  readonly loose?: boolean;
  /**
   * Keep only docs pages of these Diátaxis kinds. Skills and examples have no kind, so with this set
   * they are left out.
   */
  readonly docTypes?: readonly DocType[];
  /**
   * Release notes (the What's New pages). `"auto"` (default): left out unless the query asks for them
   * (see {@link asksForReleaseNotes}). `"include"`: ranked like any page. `"only"`: nothing else is returned.
   * `loose` searches include them.
   */
  readonly releaseNotes?: "auto" | "include" | "only";
  /** Set false to rank by text match alone, without the intent boost (see {@link intentOf}). Default true. */
  readonly intentBoost?: boolean;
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
  /** Docs pages only. */
  readonly doc: { readonly docType: DocType; readonly mixed: boolean; readonly releaseNote: boolean; readonly group: string } | undefined;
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

/**
 * Words a reader uses for each kind of page, indexed with the page title. Only the tutorial list goes past
 * the kind's own name: "getting started" and "walkthrough" name no topic, so without it they match nothing useful.
 */
const KIND_WORDS: Readonly<Record<DocType, string>> = {
  tutorial: "tutorial walkthrough getting get started",
  "how-to": "how-to guide",
  reference: "reference",
  explanation: "explanation",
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
      doc: { docType: d.docType, mixed: d.mixed, releaseNote: d.releaseNote, group: d.subgroup !== "" ? `${d.group} > ${d.subgroup}` : d.group },
      // The words for the page's kind are searchable with its title: "tutorial" finds the tutorials.
      fields: [field(`${d.title} ${d.path} ${KIND_WORDS[d.docType]}`), field(d.headings.map((h) => h.text).join("\n")), field(`${d.description}\n${d.body}`)],
      sections: sections(`${d.description}\n\n${d.body}`),
    });
  for (const s of bundle.skills)
    entries.push({
      kind: "skills",
      id: s.name,
      title: s.name,
      url: undefined,
      doc: undefined,
      fields: [field(s.name), field(s.headings.map((h) => h.text).join("\n")), field(`${s.description}\n${s.body}`)],
      sections: sections(`${s.description}\n\n${s.body}`),
    });
  for (const e of bundle.examples)
    entries.push({
      kind: "examples",
      id: e.path,
      title: e.title,
      url: undefined,
      doc: undefined,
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

/** Only the start of a query is searched: a pasted file as `query` must not cost a scan per word. */
const MAX_QUERY_CHARS = 1000;
/**
 * Relevance floor, part 1 (coverage): a hit must match at least half of the query's words, or words
 * that carry at least a third of the query's total idf weight (its rare words). A word the index has
 * never seen weighs the most, so an entry that matches one word of an off-topic query is not a result.
 */
const MIN_WORD_COVERAGE = 1 / 2;
const MIN_IDF_COVERAGE = 1 / 3;
/** Relevance floor, part 2: a hit must score at least this share of the best hit's score. */
const MIN_RELATIVE_SCORE = 0.6;

/** What a query is after, as far as its wording shows: the kind of page that fits, and the next best. */
export interface QueryIntent {
  readonly docType: DocType;
  /** A second kind that also fits (a tutorial for a how-to question, and the reverse). */
  readonly alsoFits?: DocType;
  /** The query opens with an explicit explanation question ("what is", "why"), so the fitting kind gets the stronger boost. */
  readonly strong?: true;
}

const TUTORIAL_INTENT = /\b(getting started|get started|tutorial|walk-?through|step[- ]by[- ]step|first)\b/;
const EXPLANATION_LEAD = /^\s*(what is|what are|what's|whats|why)\b/;
const EXPLANATION_INTENT = /^\s*(what is|what are|what's|whats|why)\b|\bhow (does|do)\b.*\bworks?\b|\bconcepts?\b|\bdifferences?\b|\bvs\.?(\s|$)|\bversus\b|\bexplain/;
const HOW_TO_INTENT = /\bhow (do|can|should|would) (i|we|you)\b|\bhow to\b|\b(add|set ?up|connect|configure|enable|install|deploy)\b/;
/** An API name or flag, case-sensitive: `.withTools()`, `withMCP`, `maxIterations`, `AgentResult`, `run()`, `max_tokens`, `--provider`. */
const API_NAME = /\bwith[A-Z]\w*|(^|\s)--?[a-z][\w-]*|\w\(\)|\b[a-z]+[A-Z]\w*|\b[A-Z][a-z0-9]+[A-Z]\w*|\b[a-z]+_[a-z_]+\b/;
const REFERENCE_INTENT = /\b(flags?|signature|parameters?)\b/;

/**
 * Read the intent of a query from its wording alone. Checked in this order; the first match wins:
 * 1. tutorial: "getting started", "first", "tutorial", "walkthrough", "step by step".
 * 2. explanation: "what is", "why", "how does ... work", "concept", "difference", "vs", "explain".
 * 3. how-to: "how do I", "how to", "add", "set up", "connect", "configure", "enable", "install", "deploy".
 * 4. reference: an API name or flag (`.withTools()`, `withMCP`, `maxIterations`, `--provider`, `run()`),
 *    or "flags", "signature", "parameters".
 *
 * `undefined` when none applies: plain topic words carry no intent and get no boost.
 */
export function intentOf(query: string): QueryIntent | undefined {
  const q = query.slice(0, MAX_QUERY_CHARS);
  const lower = q.toLowerCase();
  if (TUTORIAL_INTENT.test(lower)) return { docType: "tutorial", alsoFits: "how-to" };
  if (EXPLANATION_INTENT.test(lower)) return EXPLANATION_LEAD.test(lower) ? { docType: "explanation", strong: true } : { docType: "explanation" };
  if (HOW_TO_INTENT.test(lower)) return { docType: "how-to", alsoFits: "tutorial" };
  if (API_NAME.test(q) || REFERENCE_INTENT.test(lower)) return { docType: "reference" };
  return undefined;
}

/**
 * Intent boost: a docs page of the kind the query is after scores 15% higher, and a page of the next-best
 * kind, or a `mixed` page (it does a second kind's job too), 7% higher. A query that opens with an explicit
 * explanation question ("what is", "why": `strong` intent) boosts explanation pages by 30% instead and does
 * not award the secondary boost to `mixed` non-explanation pages, so heading hits on a how-to page cannot
 * outrank the page that explains the topic. Small on purpose: it reorders results whose text scores are
 * within that margin and cannot lift a weak match over a strong one.
 */
const INTENT_BOOST = 1.15;
const INTENT_BOOST_STRONG = 1.3;
const INTENT_BOOST_SECOND = 1.07;

const RELEASE_NOTES_QUERY =
  /\bv?\d+\.\d+(\.\d+)?\b|\breleases?\b|\breleased\b|\bchange-?log\b|\bwhat'?s new\b|\bbreaking\b|\bupgrad(e|es|ed|ing)\b|\bmigrat(e|es|ed|ing|ion)\b/i;

/**
 * True when a query asks for release notes: it names a version (`0.19`, `v0.20.0`) or says release,
 * changelog, what's new, breaking, upgrade or migrate. Otherwise release notes are left out of results:
 * they repeat every feature name, so they would crowd out the page that documents the feature.
 */
export function asksForReleaseNotes(query: string): boolean {
  return RELEASE_NOTES_QUERY.test(query.slice(0, MAX_QUERY_CHARS));
}

/** True when `a` and `b` differ by at most one insertion, deletion, substitution or swap of two adjacent letters. */
function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (x: number, y: number): boolean => a.slice(i + x) === b.slice(i + y);
  return rest(1, 1) || rest(1, 0) || rest(0, 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(2, 2));
}

/**
 * Typo fallback: a query word of 5+ letters that the index has never seen becomes the most common
 * indexed word one edit away (`strem` -> `stream`). A word with no such neighbour stays as it is.
 * Shorter words are left alone: one edit turns `helm` into `help`.
 */
function resolveTerm(index: SearchIndex, term: string): string {
  if (index.df.has(term) || term.length < 5) return term;
  let best = term;
  let bestDf = 0;
  for (const [candidate, df] of index.df) {
    if (df < bestDf || (df === bestDf && candidate >= best)) continue;
    if (!withinOneEdit(term, candidate)) continue;
    best = candidate;
    bestDf = df;
  }
  return best;
}

/**
 * Rank entries for a free-text query with field-weighted BM25. Empty for a query with no searchable words.
 *
 * A relevance floor applies unless `options.loose` is set: a hit must match at least half of the query's
 * words (or its rare ones) and score at least 60% of the best hit. So a query the bundle cannot answer returns
 * few or no hits instead of `limit` weak ones.
 *
 * Docs pages carry their Diátaxis kind. The query's wording picks an intent ({@link intentOf}) and pages of
 * the fitting kind get a small, bounded boost (15%, or 30% for a leading "what is" / "why"). Release notes are left out unless the query asks for them
 * ({@link asksForReleaseNotes}) or `options.releaseNotes` says otherwise. `options.docTypes` filters by kind.
 */
export function search(index: SearchIndex, query: string, options: SearchOptions = {}): SearchHit[] {
  const limit = Math.max(1, Math.min(options.limit ?? 5, 50));
  const kinds = new Set(options.kinds ?? ["docs", "skills", "examples"]);
  const terms = [...new Set(tokenize(query.slice(0, MAX_QUERY_CHARS)).map((t) => resolveTerm(index, t)))];
  if (terms.length === 0) return [];
  const idf = new Map(terms.map((t) => [t, idfOf(index, t)]));
  const totalIdf = terms.reduce((sum, t) => sum + (idf.get(t) ?? 0), 0);

  const docTypes = options.docTypes !== undefined ? new Set(options.docTypes) : undefined;
  const releaseNotes = options.releaseNotes ?? "auto";
  const withReleaseNotes = releaseNotes !== "auto" || options.loose === true || asksForReleaseNotes(query);
  const intent = options.intentBoost === false ? undefined : intentOf(query);
  const boostOf = (doc: Entry["doc"]): number => {
    if (intent === undefined || doc === undefined) return 1;
    if (doc.docType === intent.docType) return intent.strong === true ? INTENT_BOOST_STRONG : INTENT_BOOST;
    return doc.docType === intent.alsoFits || (doc.mixed && intent.strong !== true) ? INTENT_BOOST_SECOND : 1;
  };

  let scored: { entry: Entry; score: number }[] = [];
  for (const entry of index.entries) {
    if (!kinds.has(entry.kind)) continue;
    if ((docTypes !== undefined || releaseNotes === "only") && entry.doc === undefined) continue;
    if (entry.doc !== undefined) {
      if (docTypes !== undefined && !docTypes.has(entry.doc.docType)) continue;
      if (entry.doc.releaseNote ? !withReleaseNotes : releaseNotes === "only") continue;
    }
    let score = 0;
    let matched = 0;
    let covered = 0;
    let maxHeadingIdf = 0;
    for (const t of terms) {
      let tfw = 0;
      entry.fields.forEach((f, i) => {
        const tf = f.tf.get(t) ?? 0;
        if (tf === 0) return;
        const norm = 1 - B + (B * f.length) / (index.avgLength[i as 0 | 1 | 2] ?? 1);
        tfw += (FIELD_WEIGHTS[i as 0 | 1 | 2] * tf) / norm;
      });
      if (tfw === 0) continue;
      matched++;
      const termIdf = idf.get(t) ?? 0;
      covered += termIdf;
      // BM25F saturates the body quickly, so a title or heading hit adds a flat bonus on top:
      // a page named for the term beats a page that only mentions it often.
      // Cap the heading bonus to at most one contribution per entry so multi-term headings cannot stack.
      if (entry.fields[1].tf.has(t) && termIdf > maxHeadingIdf) maxHeadingIdf = termIdf;
      const bonus = entry.fields[0].tf.has(t) ? TITLE_BONUS : 0;
      score += termIdf * ((tfw * (K1 + 1)) / (tfw + K1) + bonus);
    }
    score += maxHeadingIdf * HEADING_BONUS;
    if (score <= 0) continue;
    const covers = matched >= MIN_WORD_COVERAGE * terms.length || covered >= MIN_IDF_COVERAGE * totalIdf;
    if (options.loose !== true && !covers) continue;
    scored.push({ entry, score: score * KIND_WEIGHTS[entry.kind] * boostOf(entry.doc) });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  if (options.loose !== true) {
    const floor = (scored[0]?.score ?? 0) * MIN_RELATIVE_SCORE;
    scored = scored.filter((s) => s.score >= floor);
  }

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
      ...(entry.doc !== undefined
        ? {
            docType: entry.doc.docType,
            ...(entry.doc.mixed ? { mixed: true as const } : {}),
            ...(entry.doc.releaseNote ? { releaseNote: true as const } : {}),
            ...(entry.doc.group !== "" ? { group: entry.doc.group } : {}),
          }
        : {}),
    };
  });
}
