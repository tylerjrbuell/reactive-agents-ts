/**
 * Pure, deterministic helpers for `recall` in-entry search fallback and
 * structured JSON / NDJSON filter + aggregate queries.
 *
 * Security & determinism invariants:
 * - Zero `eval()` or `new Function()`.
 * - All RegExp compilations are length-bounded (<= 256 chars) and reject
 *   nested quantifiers to prevent ReDoS backtracking.
 * - Nested field lookup checks own properties only (prototype-safe).
 */

/** Maximum length allowed for a fallback RegExp pattern. */
export const RECALL_FALLBACK_MAX_PATTERN_LENGTH = 256;

/** Maximum number of sample matching records returned by structured queries. */
export const RECALL_QUERY_MAX_SAMPLE_MATCHES = 5;

/** Rejects nested quantifiers (e.g. `(a+)+`, `(.*)*`) to guard against catastrophic backtracking. */
const NESTED_QUANTIFIER_RE = /(\+|\*|\{\d+,?\d*\})\s*\)?\s*(\+|\*|\{\d+,?\d*\})/;

/** Detects JSON/regex escape or wildcard sequences that warrant escape-tolerant fallback. */
const ESCAPE_OR_REGEX_SYNTAX_RE = /(\\[\"'sdwb]|\.\*|\.\+)/i;

/** Preferred top-level property names for wrapper objects containing record arrays. */
const PREFERRED_RECORD_ARRAY_KEYS = ["items", "records", "rows", "data", "entries"] as const;

/** A single scored line match returned by recall in-entry search. */
export interface RecallLineMatch {
  readonly lineNumber: number;
  readonly line: string;
  readonly score: number;
  readonly matchedTerms: readonly string[];
  readonly exactPhrase: boolean;
}

/** Supported comparison operators for `recall` structured `filter` clauses. */
export type RecallFilterOp = "=" | "!=" | "<" | "<=" | ">" | ">=";

/** Parsed filter predicate (`field <op> value`). */
export interface RecallFilterPredicate {
  readonly field: string;
  readonly op: RecallFilterOp;
  readonly rawValue: string;
}

/** Supported deterministic reducers for `recall` structured `aggregate` clauses. */
export type RecallAggregateKind = "count" | "sum" | "avg" | "min" | "max";

/** Parsed aggregate reducer specification. */
export interface RecallAggregateSpec {
  readonly kind: RecallAggregateKind;
  readonly field?: string;
  readonly outputKey: string;
}

/** Successful structured query result returned by `recall({ key, filter, aggregate })`. */
export interface RecallStructuredQuerySuccess {
  readonly found: true;
  readonly key: string;
  readonly mode: "query";
  readonly matchedCount: number;
  readonly totalRecords: number;
  readonly aggregates: Readonly<Record<string, number | null>>;
  readonly sampleMatches: readonly Record<string, unknown>[];
  readonly truncated: false;
}

/** Error structured query result returned when payload, syntax, or field is invalid. */
export interface RecallStructuredQueryError {
  readonly found: true;
  readonly key: string;
  readonly mode: "query";
  readonly error: string;
  readonly availableKeys?: readonly string[];
}

/** Result union for `executeRecallStructuredQuery`. */
export type RecallStructuredQueryResult =
  | RecallStructuredQuerySuccess
  | RecallStructuredQueryError;

/**
 * Return `true` when `query` contains regex/JSON escape patterns
 * (`\"`, `\'`, `\s`, `\d`, `\w`, `\b`, `.*`, `.+`) eligible for
 * escape-tolerant fallback search when primary search yields 0 matches.
 */
export const hasRecallEscapeOrRegexSyntax = (query: string): boolean =>
  ESCAPE_OR_REGEX_SYNTAX_RE.test(query);

/**
 * Normalize escaped JSON quotes (`\"`, `\\"`, `\'`, `\\'`) and over-escaped
 * regex shorthands (`\\s`, `\\d`, `\\w`, `\\b`) into a clean pattern string.
 */
export const normalizeEscapedRecallPattern = (query: string): string =>
  query
    .trim()
    .replace(/\\+"/g, '"')
    .replace(/\\+'/g, "'")
    .replace(/\\{2,}([sdwbSDWB])/g, "\\$1");

/**
 * Compile a ReDoS-bounded case-insensitive `RegExp`, returning `undefined`
 * if the pattern exceeds length limits, contains nested quantifiers, or is
 * syntactically invalid.
 */
const compileBoundedRegex = (pattern: string): RegExp | undefined => {
  if (
    pattern.length === 0 ||
    pattern.length > RECALL_FALLBACK_MAX_PATTERN_LENGTH ||
    NESTED_QUANTIFIER_RE.test(pattern)
  ) {
    return undefined;
  }
  try {
    return new RegExp(pattern, "i");
  } catch {
    return undefined;
  }
};

/**
 * Extract unescaped alphanumeric/identifier tokens from an escaped regex/JSON
 * query for safe token-AND fallback matching.
 */
const extractFallbackTokens = (query: string): readonly string[] => {
  const cleaned = normalizeEscapedRecallPattern(query)
    .replace(/\\[sdwbSDWB][*+?]?/g, " ")
    .replace(/\.\*|\.\+/g, " ")
    .replace(/[\\"'`:;,()[\]{}|^$+*?]+/g, " ")
    .toLowerCase()
    .trim();
  if (!cleaned) return [];

  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of cleaned.split(/\s+/)) {
    if (raw.length > 0 && !seen.has(raw)) {
      seen.add(raw);
      tokens.push(raw);
    }
  }
  const meaningful = tokens.filter((t) => t.length > 1 || /\d/.test(t));
  return meaningful.length > 0 ? meaningful : tokens;
};

/**
 * Run a ReDoS-safe escape-tolerant fallback line search when primary search
 * returns 0 matches on a query containing JSON/regex escapes:
 * 1. Normalize escaped JSON quotes & over-escaped shorthands and run bounded regex.
 * 2. If 0 matches, relax `\s+` to `\s*` (flex-whitespace) for compact JSON lines.
 * 3. If still 0 matches or regex fails to compile, fall back to unescaped token-AND matching.
 */
export const runEscapeTolerantRecallFallback = (
  lines: readonly string[],
  query: string,
): RecallLineMatch[] => {
  const normalized = normalizeEscapedRecallPattern(query);

  const tryRegex = (pattern: string): RecallLineMatch[] => {
    const rx = compileBoundedRegex(pattern);
    if (rx === undefined) return [];
    const hits: RecallLineMatch[] = [];
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!;
      if (rx.test(line)) {
        hits.push({
          lineNumber: idx,
          line,
          score: 1,
          matchedTerms: [pattern],
          exactPhrase: false,
        });
      }
    }
    return hits;
  };

  const directHits = tryRegex(normalized);
  if (directHits.length > 0) return directHits;

  if (/\\s\+/.test(normalized)) {
    const flexPattern = normalized.replace(/\\s\+/g, "\\s*");
    const flexHits = tryRegex(flexPattern);
    if (flexHits.length > 0) return flexHits;
  }

  const tokens = extractFallbackTokens(query);
  if (tokens.length === 0) return [];

  const tokenHits: RecallLineMatch[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lower = line.toLowerCase();
    let allMatched = true;
    for (const token of tokens) {
      if (!lower.includes(token)) {
        allMatched = false;
        break;
      }
    }
    if (allMatched) {
      tokenHits.push({
        lineNumber: idx,
        line,
        score: tokens.length,
        matchedTerms: tokens,
        exactPhrase: false,
      });
    }
  }
  return tokenHits;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Unwrap an `http-get` response envelope (`{ status, statusText?, body }`)
 * when `body` is a JSON array, plain object, or JSON-encoded string of one.
 */
export const unwrapHttpEnvelope = (parsed: unknown): unknown => {
  if (!isPlainRecord(parsed)) return parsed;
  if (typeof parsed.status === "number" && Object.prototype.hasOwnProperty.call(parsed, "body")) {
    const body = parsed.body;
    if (Array.isArray(body) || isPlainRecord(body)) return body;
    if (typeof body === "string") {
      const trimmed = body.trim();
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          const inner = JSON.parse(trimmed) as unknown;
          if (Array.isArray(inner) || isPlainRecord(inner)) return inner;
        } catch {
          // Keep original parsed value when body is not valid JSON.
        }
      }
    }
  }
  return parsed;
};

/**
 * Extract an array from a JSON payload for `recall({ key, arrayStart })`,
 * unwrapping `http-get` `{ status, statusText, body }` envelopes and
 * wrapper objects containing a record array (`items`/`records`/`rows`/`data`/`entries`
 * or the largest array property).
 */
export const extractRecallArray = (
  raw: string,
): { readonly ok: true; readonly items: readonly unknown[] } | { readonly ok: false; readonly error: string } => {
  let parsed: unknown;
  try {
    parsed = unwrapHttpEnvelope(JSON.parse(raw));
  } catch {
    return { ok: false, error: "Stored value is not valid JSON" };
  }
  if (Array.isArray(parsed)) return { ok: true, items: parsed };
  const findInRecord = (obj: Record<string, unknown>): readonly unknown[] | undefined => {
    for (const prop of PREFERRED_RECORD_ARRAY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, prop) && Array.isArray(obj[prop])) {
        return obj[prop] as readonly unknown[];
      }
    }
    let largest: readonly unknown[] | undefined;
    for (const val of Object.values(obj)) {
      if (Array.isArray(val) && val.length > 0 && (largest === undefined || val.length > largest.length)) {
        largest = val;
      }
    }
    return largest;
  };
  if (isPlainRecord(parsed)) {
    const direct = findInRecord(parsed);
    if (direct !== undefined) return { ok: true, items: direct };
    if (isPlainRecord(parsed.result)) {
      const nested = findInRecord(parsed.result);
      if (nested !== undefined) return { ok: true, items: nested };
    }
  }
  return { ok: false, error: "Stored value is not a JSON array" };
};

/**
 * Extract a record array from a JSON array, `http-get` `{ status, body }`
 * envelope, wrapper object (`items`/`records`/`rows`/`data`/`entries` or
 * largest array-of-objects), or NDJSON payload.
 */
export const extractStructuredRecords = (
  raw: string,
):
  | { readonly ok: true; readonly records: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly error: string } => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Stored value is empty." };
  }

  try {
    const parsed = unwrapHttpEnvelope(JSON.parse(trimmed));
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return { ok: true, records: [] };
      }
      if (parsed.every(isPlainRecord)) {
        return { ok: true, records: parsed };
      }
      return { ok: false, error: "Stored JSON array does not contain object records." };
    }
    const extractFromRecord = (obj: Record<string, unknown>): readonly Record<string, unknown>[] | undefined => {
      for (const prop of PREFERRED_RECORD_ARRAY_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(obj, prop)) continue;
        const candidate = obj[prop];
        if (Array.isArray(candidate) && (candidate.length === 0 || candidate.every(isPlainRecord))) {
          return candidate;
        }
      }
      let largest: readonly Record<string, unknown>[] | undefined;
      for (const val of Object.values(obj)) {
        if (Array.isArray(val) && val.length > 0 && val.every(isPlainRecord)) {
          if (largest === undefined || val.length > largest.length) {
            largest = val;
          }
        }
      }
      return largest;
    };
    if (isPlainRecord(parsed)) {
      const direct = extractFromRecord(parsed);
      if (direct !== undefined) return { ok: true, records: direct };
      if (isPlainRecord(parsed.result)) {
        const nested = extractFromRecord(parsed.result);
        if (nested !== undefined) return { ok: true, records: nested };
      }
      return {
        ok: false,
        error: "Stored JSON object has no record array property (items/records/rows/data/entries or array of objects).",
      };
    }
  } catch {
    // Fall through to NDJSON parsing.
  }

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (nonEmptyLines.length > 0) {
    const records: Record<string, unknown>[] = [];
    let allObjects = true;
    for (const line of nonEmptyLines) {
      try {
        const parsedLine = JSON.parse(line) as unknown;
        if (!isPlainRecord(parsedLine)) {
          allObjects = false;
          break;
        }
        records.push(parsedLine);
      } catch {
        allObjects = false;
        break;
      }
    }
    if (allObjects && records.length > 0) {
      return { ok: true, records };
    }
  }

  return {
    ok: false,
    error: "Stored value is not a JSON array, wrapper object with record array, or NDJSON.",
  };
};

/** Resolve a dotted field path against a plain record without traversing prototypes. */
const getNestedField = (
  record: Record<string, unknown>,
  path: string,
): { readonly found: boolean; readonly value: unknown } => {
  const segments = path.split(".");
  let current: unknown = record;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!isPlainRecord(current) || !Object.prototype.hasOwnProperty.call(current, seg)) {
      return { found: false, value: undefined };
    }
    current = current[seg];
  }
  return { found: true, value: current };
};

/** Collect sorted unique leaf/dotted field paths detected across records (bounded depth <= 4). */
const collectAvailableKeys = (records: readonly Record<string, unknown>[]): readonly string[] => {
  const keys = new Set<string>();
  const walk = (obj: Record<string, unknown>, prefix: string, depth: number): void => {
    for (const k of Object.keys(obj)) {
      const fullPath = prefix ? `${prefix}.${k}` : k;
      const val = obj[k];
      if (isPlainRecord(val) && depth < 4 && Object.keys(val).length > 0) {
        walk(val, fullPath, depth + 1);
      } else {
        keys.add(fullPath);
      }
    }
  };
  for (const record of records) {
    walk(record, "", 0);
  }
  return [...keys].sort();
};

const toFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (s.length === 0) return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

const stripWrappingQuotes = (value: string): string => {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
};

const FILTER_CLAUSE_RE = /^([a-zA-Z0-9_.-]+)\s*(>=|<=|!=|=|>|<)\s*(.+)$/;

/** Parse a comma-separated `filter` string into typed predicates. */
export const parseFilterPredicates = (
  filterStr: string,
):
  | { readonly ok: true; readonly predicates: readonly RecallFilterPredicate[] }
  | { readonly ok: false; readonly error: string } => {
  const clauses = filterStr
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const predicates: RecallFilterPredicate[] = [];
  for (const clause of clauses) {
    const m = FILTER_CLAUSE_RE.exec(clause);
    if (m === null) {
      return {
        ok: false,
        error: `Invalid filter clause ${JSON.stringify(clause)}. Expected "field<op>value" with op in =, !=, <, <=, >, >=.`,
      };
    }
    predicates.push({
      field: m[1]!,
      op: m[2] as RecallFilterOp,
      rawValue: stripWrappingQuotes(m[3]!.trim()),
    });
  }
  return { ok: true, predicates };
};

const AGGREGATE_SPEC_RE = /^(sum|avg|min|max):([a-zA-Z0-9_.-]+)$/i;

/** Parse a comma-separated `aggregate` string into deterministic reducer specs. */
export const parseAggregateSpecs = (
  aggStr: string,
):
  | { readonly ok: true; readonly specs: readonly RecallAggregateSpec[] }
  | { readonly ok: false; readonly error: string } => {
  const clauses = aggStr
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const specs: RecallAggregateSpec[] = [];
  for (const clause of clauses) {
    if (clause.toLowerCase() === "count") {
      specs.push({ kind: "count", outputKey: "count" });
      continue;
    }
    const m = AGGREGATE_SPEC_RE.exec(clause);
    if (m === null) {
      return {
        ok: false,
        error: `Invalid aggregate spec ${JSON.stringify(clause)}. Expected count, sum:<field>, avg:<field>, min:<field>, or max:<field>.`,
      };
    }
    const kind = m[1]!.toLowerCase() as Exclude<RecallAggregateKind, "count">;
    const field = m[2]!;
    specs.push({ kind, field, outputKey: `${kind}:${field}` });
  }
  return { ok: true, specs };
};

const evaluatePredicate = (record: Record<string, unknown>, pred: RecallFilterPredicate): boolean => {
  const resolved = getNestedField(record, pred.field);
  if (!resolved.found) return false;
  const actual = resolved.value;

  const numActual = toFiniteNumber(actual);
  const numTarget = toFiniteNumber(pred.rawValue);
  if (numActual !== undefined && numTarget !== undefined) {
    switch (pred.op) {
      case "=":
        return numActual === numTarget;
      case "!=":
        return numActual !== numTarget;
      case "<":
        return numActual < numTarget;
      case "<=":
        return numActual <= numTarget;
      case ">":
        return numActual > numTarget;
      case ">=":
        return numActual >= numTarget;
    }
  }

  if (typeof actual === "boolean") {
    const lowerTarget = pred.rawValue.toLowerCase();
    if (lowerTarget === "true" || lowerTarget === "false") {
      const boolTarget = lowerTarget === "true";
      if (pred.op === "=") return actual === boolTarget;
      if (pred.op === "!=") return actual !== boolTarget;
    }
  }

  if (actual === null || actual === undefined) {
    const isNullTarget = pred.rawValue.toLowerCase() === "null";
    if (pred.op === "=") return actual === null && isNullTarget;
    if (pred.op === "!=") return !(actual === null && isNullTarget);
    return false;
  }

  const strActual = String(actual).toLowerCase();
  const strTarget = pred.rawValue.toLowerCase();
  switch (pred.op) {
    case "=":
      return strActual === strTarget;
    case "!=":
      return strActual !== strTarget;
    case "<":
      return strActual < strTarget;
    case "<=":
      return strActual <= strTarget;
    case ">":
      return strActual > strTarget;
    case ">=":
      return strActual >= strTarget;
  }
};

const cleanNumber = (n: number): number =>
  Number.isInteger(n) ? n : Number(n.toPrecision(12));

/**
 * Execute a deterministic, zero-eval structured `filter` + `aggregate` query
 * over a JSON array, wrapper object, or NDJSON recall entry.
 */
export const executeRecallStructuredQuery = (
  key: string,
  rawValue: string,
  options: { readonly filter?: string; readonly aggregate?: string },
): RecallStructuredQueryResult => {
  const extracted = extractStructuredRecords(rawValue);
  if (!extracted.ok) {
    return { found: true, key, mode: "query", error: extracted.error };
  }

  const records = extracted.records;
  const parsedFilter =
    options.filter !== undefined && options.filter.trim().length > 0
      ? parseFilterPredicates(options.filter)
      : { ok: true as const, predicates: [] as readonly RecallFilterPredicate[] };
  if (!parsedFilter.ok) {
    return { found: true, key, mode: "query", error: parsedFilter.error };
  }

  const parsedAgg =
    options.aggregate !== undefined && options.aggregate.trim().length > 0
      ? parseAggregateSpecs(options.aggregate)
      : { ok: true as const, specs: [] as readonly RecallAggregateSpec[] };
  if (!parsedAgg.ok) {
    return { found: true, key, mode: "query", error: parsedAgg.error };
  }

  const resolveField = (field: string): string | undefined => {
    if (records.some((r) => getNestedField(r, field).found)) return field;
    if (field.startsWith("result.")) {
      const stripped = field.slice("result.".length);
      if (stripped.length > 0 && records.some((r) => getNestedField(r, stripped).found)) {
        return stripped;
      }
    }
    return undefined;
  };

  let resolvedPredicates = parsedFilter.predicates;
  let resolvedSpecs = parsedAgg.specs;

  if (records.length > 0) {
    const nextPreds: RecallFilterPredicate[] = [];
    for (const p of parsedFilter.predicates) {
      const resolved = resolveField(p.field);
      if (resolved === undefined) {
        const availableKeys = collectAvailableKeys(records);
        return {
          found: true,
          key,
          mode: "query",
          error: `Unknown filter field ${JSON.stringify(p.field)}. Available keys: ${availableKeys.join(", ")}`,
          availableKeys,
        };
      }
      nextPreds.push(resolved === p.field ? p : { ...p, field: resolved });
    }
    resolvedPredicates = nextPreds;

    const nextSpecs: RecallAggregateSpec[] = [];
    for (const s of parsedAgg.specs) {
      if (s.field === undefined) {
        nextSpecs.push(s);
        continue;
      }
      const resolved = resolveField(s.field);
      if (resolved === undefined) {
        const availableKeys = collectAvailableKeys(records);
        return {
          found: true,
          key,
          mode: "query",
          error: `Unknown aggregate field ${JSON.stringify(s.field)}. Available keys: ${availableKeys.join(", ")}`,
          availableKeys,
        };
      }
      nextSpecs.push(resolved === s.field ? s : { ...s, field: resolved, outputKey: `${s.kind}:${resolved}` });
    }
    resolvedSpecs = nextSpecs;
  }

  const matched =
    resolvedPredicates.length === 0
      ? records
      : records.filter((rec) =>
          resolvedPredicates.every((pred) => evaluatePredicate(rec, pred)),
        );

  const aggregates: Record<string, number | null> = {};
  for (const spec of resolvedSpecs) {
    if (spec.kind === "count") {
      aggregates[spec.outputKey] = matched.length;
      continue;
    }
    const field = spec.field!;
    let count = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const rec of matched) {
      const resolved = getNestedField(rec, field);
      if (!resolved.found) continue;
      const n = toFiniteNumber(resolved.value);
      if (n === undefined) continue;
      count++;
      sum += n;
      if (n < min) min = n;
      if (n > max) max = n;
    }
    if (count === 0) {
      aggregates[spec.outputKey] = spec.kind === "sum" ? 0 : null;
    } else if (spec.kind === "sum") {
      aggregates[spec.outputKey] = cleanNumber(sum);
    } else if (spec.kind === "avg") {
      aggregates[spec.outputKey] = cleanNumber(sum / count);
    } else if (spec.kind === "min") {
      aggregates[spec.outputKey] = cleanNumber(min);
    } else {
      aggregates[spec.outputKey] = cleanNumber(max);
    }
  }

  return {
    found: true,
    key,
    mode: "query",
    matchedCount: matched.length,
    totalRecords: records.length,
    aggregates,
    sampleMatches: matched.slice(0, RECALL_QUERY_MAX_SAMPLE_MATCHES),
    truncated: false,
  };
};
