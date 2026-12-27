/**
 * Evidence grounding — deterministic checks that numeric claims in the model's
 * answer appear in tool observation text, to block obvious price / figure hallucinations.
 *
 * Pure functions — no LLM calls. Conservative: only validates `$…` dollar amounts
 * with enough digits to be meaningful; skips when the evidence corpus is too thin.
 */
import type { ReasoningStep } from "../../../types/index.js";
import {
  endsInHedge,
  isDerivedMeasurement,
  throughputKind,
  timeUnitSeconds,
  type MeasurementKind,
  type TimeOperand,
} from "./measurement-conversion.js";

/**
 * Strip `cat -n` line-number gutters (`numberLines` in `@reactive-agents/tools`:
 * 1-based line number right-aligned to 6 chars followed by a tab) so gutter
 * digits never corroborate a fabricated measurement (GH #641).
 */
export function stripFileReadLineGutter(text: string): string {
  return text.replace(/^(?: {0,5}\d{1,6}|\d{7,})\t/gm, (match) =>
    // `padStart(6)` + `\t` has length >= 7; avoids stripping short TSV keys like `1\tfoo`.
    match.length >= 7 ? "" : match,
  );
}

/**
 * Normalize a `file-read` observation body for numeric grounding: unwrap JSON
 * range-read envelopes (`{ content, startLine, endLine, totalLines, ... }`) or
 * JSON-quoted strings so range metadata and line-number gutters cannot ground
 * fabricated measurements (GH #641).
 */
function normalizeFileReadBody(body: string): string {
  const trimmed = body.trim();
  let text = body;
  if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        text = parsed;
      } else if (
        typeof parsed === "object" &&
        parsed !== null &&
        "content" in parsed &&
        typeof (parsed as { content?: unknown }).content === "string"
      ) {
        text = (parsed as { content: string }).content;
      }
    } catch {
      // Not valid JSON — treat as raw file text.
    }
  }
  return text.replace(/^[ ]*\d+\t/gm, "");
}

/**
 * Concatenate non-system tool observation bodies from the step log.
 * Used as the authoritative evidence corpus for grounding checks.
 *
 * Prefers the FULL stored value (resolved via `storedKey`→scratchpad) over the
 * compressed step content — the inline preview is lossy, so figures past the
 * truncation cutoff would read as ungrounded against the compressed body.
 */
export function buildEvidenceCorpusFromSteps(
  steps: readonly ReasoningStep[],
  scratchpad?: ReadonlyMap<string, string>,
): string {
  const chunks: string[] = [];
  for (const s of steps) {
    if (s.type !== "observation") continue;
    const tr = s.metadata?.observationResult as { toolName?: string } | undefined;
    const tn = tr?.toolName;
    if (tn === "system" || tn === "final-answer") continue;
    const storedKey = s.metadata?.storedKey as string | undefined;
    const full = storedKey ? scratchpad?.get(storedKey) : undefined;
    const fact = s.metadata?.extractedFact as string | undefined;
    const rawBody = full ?? (typeof s.content === "string" ? s.content : "");
    const body = tn === "file-read" ? normalizeFileReadBody(rawBody) : rawBody;
    if (body.trim().length > 0) chunks.push(body);
    if (fact && fact.trim().length > 0) chunks.push(fact);
  }
  return chunks.join("\n\n");
}

function entityAliasMatch(lowerOutput: string, entity: string): boolean {
  if (lowerOutput.includes(entity)) return true;
  if (entity === "bitcoin" && (/\bbtc\b/.test(lowerOutput) || lowerOutput.includes("bitcoin"))) return true;
  if (entity === "ethereum" && (/\beth\b/.test(lowerOutput) || lowerOutput.includes("ethereum"))) return true;
  return false;
}

/**
 * When the task enumerates expected items (from {@link extractOutputFormat}'s `expectedEntities`),
 * require each to appear in the answer (with small ticker aliases for Bitcoin/Ethereum).
 */
export function validateExpectedEntitiesInOutput(
  output: string,
  expectedEntities: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly violations: readonly string[] } {
  if (expectedEntities.length === 0) return { ok: true };
  const lower = output.toLowerCase();
  const violations: string[] = [];
  for (const e of expectedEntities) {
    if (!entityAliasMatch(lower, e)) {
      violations.push(`task requires "${e}" in the answer but it was not found`);
    }
  }
  if (violations.length === 0) return { ok: true };
  return { ok: false, violations };
}

/** Parse a numeric token (handles $, commas, k/M/B suffixes) → value or null. */
function parseNumericValue(token: string): number | null {
  const cleaned = token.replace(/[$,~≈\\\s]/gi, "").replace(/approx\.?/gi, "").toLowerCase();
  const m = cleaned.match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  if (!m) {
    const plain = cleaned.match(/\d+(?:\.\d+)?/);
    return plain ? Number(plain[0]) : null;
  }
  const base = Number(m[1]);
  const mult = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9 : 1;
  return Number.isFinite(base) ? base * mult : null;
}

/** Extract candidate numeric values from text (dollar amounts + bare ≥3-digit numbers). */
function extractNumericValues(text: string): number[] {
  const values: number[] = [];
  for (const m of text.matchAll(/(?:~|≈|approx\.?\s*)?(?:\\)?\$\s?[\d,]+(?:\.\d+)?(?:\s?[kmbKMB])?/g)) {
    const v = parseNumericValue(m[0]);
    if (v !== null) values.push(v);
  }
  for (const m of text.matchAll(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d{3,}(?:\.\d+)?\b/g)) {
    const v = parseNumericValue(m[0]);
    if (v !== null) values.push(v);
  }
  return values;
}

/**
 * Severity for the always-on fabricated-measurement guard. `block` = reject
 * (suppress + retry, then degrade — handled by the runner, same as grounding
 * block-mode); `warn` = advisory; `off` = skip the check entirely.
 */
export type FabricationGuardMode = "off" | "warn" | "block";

/**
 * Resolve the active fabrication-guard mode. Precedence: an explicit per-run
 * value (e.g. a strategy/kernel caller's `ctx.fabricationGuard`) wins; else the
 * `RA_FABRICATION_GUARD` env killswitch (project convention — cf. RA_LAZY_TOOLS);
 * else the always-on default `block`. An unrecognised env value is
 * ignored (falls through to default) so a typo never silently disables the guard.
 */
export function resolveFabricationGuardMode(
  explicit?: FabricationGuardMode,
  env: NodeJS.ProcessEnv | undefined = typeof process !== "undefined" ? process.env : undefined,
): FabricationGuardMode {
  if (explicit === "off" || explicit === "warn" || explicit === "block") return explicit;
  const raw = env?.RA_FABRICATION_GUARD;
  if (raw === "off" || raw === "warn" || raw === "block") return raw;
  return "block";
}

/**
 * Pull every numeric value out of arbitrary text (units stripped). Distinct
 * from {@link extractNumericValues} — this keeps SMALL numbers (e.g. 40, 90)
 * because a fabricated benchmark like "90 ms" must corroborate against a "90"
 * anywhere in the tool-observation corpus, not just ≥3-digit figures.
 */
function extractAllNumbers(text: string): number[] {
  const values: number[] = [];
  for (const m of text.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)) {
    const v = parseNumericValue(m[0]);
    if (v !== null) values.push(v);
  }
  return values;
}

/**
 * One claimed empirical measurement scraped from the answer — the matched
 * phrase plus the numeric value asserted (already unit-normalised to its bare
 * magnitude; corroboration is magnitude-only, deliberately unit-agnostic).
 */
interface MeasurementClaim {
  readonly phrase: string;
  readonly value: number;
  /** The number as printed (its decimals set the rounding a conversion may differ by). */
  readonly raw: string;
  /** Which conversions can derive this claim from an observed value (`measurement-conversion.ts`). */
  readonly kind: MeasurementKind;
  /** Printed after a hedge (`~`, `≈`, "about"): a conversion may differ by a whole last-digit unit. */
  readonly hedged?: boolean;
}

/**
 * Patterns whose UNIT alone makes the number an empirical performance
 * measurement — timings and throughput. High-precision: counts, dollar figures,
 * dates, versions, and Big-O notation carry none of these units, so the guard
 * never fires on legitimate non-measurement numbers.
 */
const TIMING_PATTERNS: readonly RegExp[] = [
  // Timing with an explicit duration unit: "150 ms", "1.2s", "90ns", "3 seconds",
  // and short forms "172.6 h", "3 hrs", "117 s", "7.4 d" (audit 2026-11-10).
  // Group 2 is the unit: a conversion is checked in the claim's own unit.
  // A one-letter unit follows a space or a decimal ("117 s", "172.6h"), so
  // "1990s" is not a duration.
  /(\d+(?:,\d{3})*(?:\.\d+)?)\s*(ns|µs|us|ms|nanoseconds?|microseconds?|milliseconds?|seconds?|secs?\b|minutes?\b|mins?\b|hours?\b|hrs?\b|days?\b|weeks?\b|(?:(?<=\s)|(?<=\.\d+))[shd]\b)/gi,
];

const THROUGHPUT_PATTERNS: readonly RegExp[] = [
  // Throughput: "12000 ops/s", "5 MB/s", "300 qps", "2x faster/speedup".
  /(\d+(?:,\d{3})*(?:\.\d+)?)\s*(ops\/s(?:ec)?|requests?\/s(?:ec)?|qps|[kmg]b\/s|x\s*(?:faster|speed-?up))/gi,
];

/**
 * W5.1 (a) — a bare duration in prose is only a MEASUREMENT CLAIM when its
 * sentence carries a measurement context (a perf keyword or an explicit
 * measurement verb). GH #245: a no-tool reasoning answer that DERIVES a
 * duration ("the loop takes 10 ms per step") must not be scraped as a
 * fabricated benchmark. Throughput units are inherently perf and are NOT
 * context-gated.
 */
// A `totaltime` / `total_time` field echoed in the answer ("totaltime
// 611,400 s ≈ 167 hours") is a measurement context, and so is an average
// ("Average session length ≈ 117.4 min"). Audit 2026-11-10: both lines
// escaped the check. "Realtime (last 30 min)" stays a window, not a claim.
const MEASUREMENT_CONTEXT =
  /faster|slower|improv|speed-?up|speedup|reduc|gain|increase|decrease|optimiz|performance|perf\b|efficien|effective|throughput|latency|runtime|benchmark|better|worse|took|takes|taking|ran|runs|running|measur|elapsed|duration|\b(?:total_?)?time\b|average|\bavg\b|completed in|finished in/i;

/** Percentage claim: `N%`. Counted as a measurement ONLY when a perf keyword sits nearby. */
const PERCENT_PATTERN = /(\d+(?:\.\d+)?)\s*%/g;

/**
 * Performance keywords. A bare `N%` is treated as an empirical claim only when
 * one appears in the SAME sentence — so "28% performance improvement",
 * "improvement of approximately 28%, demonstrating the effectiveness of the
 * optimizations", and "reduced latency by 28%" all qualify, while "28% of
 * users" / "20% market share" do not. Sentence-scoping (not a char window)
 * keeps the percent branch precise while tolerating natural phrasing distance.
 */
const PERF_KEYWORD =
  /faster|slower|improv|speed-?up|speedup|reduc|gain|increase|decrease|optimiz|performance|perf\b|efficien|effective|throughput|latency|runtime|benchmark|better|worse/i;

/**
 * True at a sentence break: `!`, `?`, a newline, or a `.` that is not inside
 * a number. A decimal point is not a break (audit 2026-11-10: "~11.7 minutes
 * of time per visitor" was cut at "11." and lost its context).
 */
function isSentenceBreak(text: string, i: number): boolean {
  const ch = text[i];
  if (ch === "!" || ch === "?" || ch === "\n") return true;
  return ch === "." && !(/\d/.test(text[i - 1] ?? "") && /\d/.test(text[i + 1] ?? ""));
}

/** The sentence (split on . ! ? newline, decimal points excepted) containing char position `idx`. */
function sentenceAround(text: string, idx: number): string {
  let start = idx - 1;
  while (start >= 0 && !isSentenceBreak(text, start)) start--;
  let end = idx;
  while (end < text.length && !isSentenceBreak(text, end)) end++;
  return text.slice(start + 1, end);
}

/**
 * Scrape claimed empirical measurements from the answer: unit-bearing timings /
 * throughput (always), plus percentages whose sentence carries a perf keyword.
 */
function extractMeasurementClaims(output: string): MeasurementClaim[] {
  const claims: MeasurementClaim[] = [];
  for (const pat of TIMING_PATTERNS) {
    for (const m of output.matchAll(pat)) {
      const idx = m.index ?? 0;
      // W5.1 (a) — context gate (GH #245): a bare duration in reasoning prose
      // (a DERIVED value) is not a benchmark claim unless the sentence carries
      // a measurement context.
      if (!MEASUREMENT_CONTEXT.test(sentenceAround(output, idx))) continue;
      const value = parseNumericValue(m[1]);
      const seconds = timeUnitSeconds(m[2] ?? "");
      if (value !== null) {
        claims.push({
          phrase: m[0].trim(),
          value,
          raw: m[1] ?? "",
          kind: seconds === undefined ? { tag: "other" } : { tag: "time", seconds },
          hedged: endsInHedge(output.slice(Math.max(0, idx - 16), idx)),
        });
      }
    }
  }
  for (const pat of THROUGHPUT_PATTERNS) {
    for (const m of output.matchAll(pat)) {
      const value = parseNumericValue(m[1]);
      if (value !== null) claims.push({ phrase: m[0].trim(), value, raw: m[1] ?? "", kind: throughputKind(m[2] ?? "") });
    }
  }
  for (const m of output.matchAll(PERCENT_PATTERN)) {
    const idx = m.index ?? 0;
    if (!PERF_KEYWORD.test(sentenceAround(output, idx))) continue;
    const value = parseNumericValue(m[1]);
    if (value !== null) claims.push({ phrase: m[0].trim(), value, raw: m[1] ?? "", kind: { tag: "percent" } });
  }
  return claims;
}

/**
 * Always-on fabrication guard (default `block`). Detects empirical PERFORMANCE
 * measurements asserted in the final answer (timings, throughput, % speed-ups —
 * e.g. "Original 150 ms → Optimized 90 ms, 40% faster") whose magnitudes appear
 * NOWHERE in the tool-observation corpus. Such numbers cannot have been
 * measured — no tool produced them — so they are fabricated.
 *
 * High-precision by construction: only numbers carrying a perf unit/keyword are
 * candidates (counts, dollar figures, Big-O, sizes are ignored), and a claim is
 * a violation ONLY if unsupported by ANY corpus number within tolerance. When a
 * real benchmark/execution tool ran, its output lands in the corpus and grounds
 * the claim — the guard stays silent. This is the over-action failure mode W2:
 * the agent, pushed to "provide before/after benchmarks" with no execution tool,
 * invents the numbers (trace 01KW372HEJSGT80YYK3MCJFDPY, gpt-4o-mini rw-6).
 */
export function detectFabricatedMeasurement(
  output: string,
  evidence: string,
  tolerance = 0.01,
): { readonly ok: true } | { readonly ok: false; readonly violations: readonly string[]; readonly hard: boolean; readonly projection: boolean } {
  const claims = extractMeasurementClaims(output);
  if (claims.length === 0) return { ok: true };
  const cleanedEvidence = stripFileReadLineGutter(evidence);
  const corpus = extractAllNumbers(cleanedEvidence);
  // Values the answer itself reports that a tool produced: the only operands a
  // two-value derivation (a rate, a ratio, a percent change) may use.
  const corpusSet = new Set(corpus);
  const cited = [...new Set(extractAllNumbers(output).filter((n) => corpusSet.has(n)))];
  // Tool values the answer prints with a time unit: the only numerators of a time rate.
  const timeOperands: TimeOperand[] = claims.flatMap((c) =>
    c.kind.tag === "time" && corpusSet.has(c.value) ? [{ value: c.value, seconds: c.kind.seconds }] : [],
  );
  const violations: string[] = [];
  // `hard`: a violating claim is a number no observation holds. A percent counts only
  // with a perf word in its sentence AND an unsupported magnitude, so a figure present
  // in tool results or the task text stays allowed (grounded below); an invented one
  // is hard (zoo-live 2026-11-18: 7 of 15 rw-6 runs ended success on invented percents).
  let hard = false;
  let onlyTimeClaims = true;
  for (const claim of claims) {
    const grounded =
      corpus.some(
        (e) => Math.abs(claim.value - e) <= tolerance * Math.max(Math.abs(claim.value), Math.abs(e), 1),
      ) || isDerivedMeasurement(claim, corpusSet, cited, timeOperands);
    if (!grounded) {
      violations.push(`fabricated measurement "${claim.phrase}" — no tool observation produced this value`);
      hard = true;
      if (claim.kind.tag !== "time") onlyTimeClaims = false;
    }
  }
  if (violations.length === 0) return { ok: true };
  const projection = onlyTimeClaims && !COMPARATIVE_CLAIM.test(output) && TIMING_PATTERNS.some((p) => new RegExp(p).test(evidence));
  return { ok: false, violations, hard, projection };
}

/** A claimed comparison (improvement, before/after): an invented one is a fabricated benchmark result. */
const COMPARATIVE_CLAIM = /\bfaster\b|\bslower\b|speed-?up|improv|reduc|\bbetter\b|\bworse\b|\bgain|regress|\bversus\b|\bvs\.?\b|before.{0,24}after/i;

/**
 * Test-suite claim contradicted by the tool evidence — e.g. the answer says
 * "all tests have passed" while the last test-runner invocation in the
 * evidence corpus actually exited non-zero. Distinct from
 * {@link detectFabricatedMeasurement} (which polices UNGROUNDED numeric
 * claims — nothing in the corpus supports them) — this polices a
 * CONTRADICTED boolean claim, where the corpus contains the opposite of what
 * the model asserts. High-precision by construction: only fires when BOTH an
 * explicit test-suite-success phrase appears in the output AND an explicit
 * non-zero exit code appears in the evidence corpus; a corpus with no
 * exit-code signal (or only zero) never trips it, so a real pass is silent.
 *
 * Found via a real-model benchmark trace (cogito:14b, rw-7, 2026-08-15): the
 * model's code-execute call for `bun test` returned
 * `{"result":{"exitCode":1,...}}` (the test run failed), and the model's
 * final answer nonetheless read "All tests have passed successfully after
 * fixing the bugs in each file" — routed through `harness_synthesis`, which
 * only reformats `state.output`'s prose and never re-consults the tool
 * evidence, so nothing in the pipeline caught the contradiction.
 */
const TEST_SUCCESS_CLAIM_RE =
  /\ball\s+tests?\s+(?:have\s+)?(?:passed|pass(?:es|ing)?|succeed(?:ed)?)\b|tests?\s+(?:all\s+)?passed?\s+successfully\b|test\s+suite\s+passes?\b/i;
/** Matches a JSON-shaped non-zero exit code from a code-execute/test-runner tool result. */
const NONZERO_EXIT_CODE_RE = /"exitCode"\s*:\s*(-?[1-9]\d*)/;
/**
 * Matches a shell command that failed and printed nothing, as core
 * `renderShellResult` writes it: a whole corpus chunk, with an optional
 * one-paragraph note (a timeout) and an optional plan-step prefix. This result
 * was JSON, so the pattern above matched it. A failure WITH output never
 * matched and still does not: the check cannot tell a failed run that was fixed
 * and re-run from the last one. `shell-stderr-on-success.test.ts` pins the
 * pattern to the real renderer.
 */
const NO_OUTPUT_NONZERO_EXIT_RE =
  /(?:^|\n\n)(?:\[EXEC [^\]\n]+\] ✓ )?\(no output\)\n\n(?:\[note\]\n(?:(?!\n\n)[\s\S])+\n\n)?\[exit code (-?[1-9]\d*)\](?=\n\n|$)/;

export function detectContradictedTestClaim(
  output: string,
  evidence: string,
): { readonly ok: true } | { readonly ok: false; readonly violations: readonly string[] } {
  if (!TEST_SUCCESS_CLAIM_RE.test(output)) return { ok: true };
  const exitMatch = evidence.match(NONZERO_EXIT_CODE_RE) ?? evidence.match(NO_OUTPUT_NONZERO_EXIT_RE);
  if (!exitMatch) return { ok: true };
  return {
    ok: false,
    violations: [
      `claimed tests passed, but the tool evidence shows a test run exiting with code ${exitMatch[1]} (failure)`,
    ],
  };
}

/** An empirical claim classified against the tool-observation corpus. */
export interface ClassifiedClaim {
  readonly phrase: string;
  readonly value: number;
  readonly grounded: boolean;
}

/**
 * Classify EVERY empirical measurement claim in `output` against the corpus,
 * returning each claim's phrase, value, and grounded flag. Same extraction +
 * magnitude-corroboration logic as {@link detectFabricatedMeasurement} — but it
 * surfaces ALL claims (grounded and not) instead of only violation messages, so
 * the RunLedger can record them as first-class `claim` facts (audit 01-F2:
 * claims were previously extracted and DISCARDED). Empty when no claims.
 */
export function classifyMeasurementClaims(
  output: string,
  evidence: string,
  tolerance = 0.01,
): ClassifiedClaim[] {
  const claims = extractMeasurementClaims(output);
  if (claims.length === 0) return [];
  const corpus = extractAllNumbers(stripFileReadLineGutter(evidence));
  return claims.map((claim) => ({
    phrase: claim.phrase,
    value: claim.value,
    grounded: corpus.some(
      (e) => Math.abs(claim.value - e) <= tolerance * Math.max(Math.abs(claim.value), Math.abs(e), 1),
    ),
  }));
}

/**
 * Numeric grounding (opt-in). A figure in `output` is grounded iff some figure
 * in `evidence` is within `tolerance` (fractional). Tolerant value-match — NOT
 * substring — so $62,578 grounds against 62578.12 and $62.5k against 62500.
 * Skips when corpus is thin or output has no numeric claims (never false-reject).
 */
export function validateNumericGrounding(
  output: string,
  evidence: string,
  tolerance: number,
): { readonly ok: true } | { readonly ok: false; readonly violations: readonly string[] } {
  if (evidence.replace(/\s/g, "").length < 20) return { ok: true };
  const corpusValues = extractNumericValues(evidence);
  if (corpusValues.length === 0) return { ok: true };

  // Re-extract output dollar tokens for human-readable violation messages.
  const outDollarTokens = [...output.matchAll(/(?:~|≈|approx\.?\s*)?(?:\\)?\$\s?[\d,]+(?:\.\d+)?(?:\s?[kmbKMB])?/g)].map((m) => m[0]);
  const violations: string[] = [];
  for (const token of outDollarTokens) {
    const c = parseNumericValue(token);
    if (c === null) continue;
    const grounded = corpusValues.some((e) => Math.abs(c - e) <= tolerance * Math.max(Math.abs(c), Math.abs(e)));
    if (!grounded) violations.push(`unverified figure: ${token}`);
  }
  if (violations.length === 0) return { ok: true };
  return { ok: false, violations };
}

/** Matches a markdown table separator row (`|---|---|`, `|:--|--:|`, etc). */
const TABLE_SEPARATOR_RE = /^\s*\|?[\s:|-]+\|?\s*$/;

/** Extract the first cell of each markdown table DATA row (skips the header
 *  row and the `|---|---|` separator). */
function extractTableRowTitles(text: string): string[] {
  const lines = text.split("\n");
  const titles: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes("|")) continue;
    if (!TABLE_SEPARATOR_RE.test(line)) continue;
    // `line` is a separator row — the row above it is the header (skip), the
    // rows below it (until a non-table line) are data rows.
    for (let j = i + 1; j < lines.length; j++) {
      const row = lines[j];
      if (!row.includes("|") || TABLE_SEPARATOR_RE.test(row)) break;
      const firstCell = row.split("|").map((c) => c.trim()).find((c) => c.length > 0);
      if (firstCell) titles.push(firstCell.replace(/\*\*/g, "").trim());
    }
  }
  return titles;
}

/** Extract bold titles from bullet/numbered list items (`- **Title** — ...`).
 *  Group 2 captures a colon right after the closing `**` (`**Title**:`). */
const BOLD_LIST_ITEM_RE = /^\s*(?:[-*]|\d+[.)])\s+\*\*([^*]+)\*\*(\s*:)?/gm;
function extractBoldListTitles(text: string): string[] {
  return [...text.matchAll(BOLD_LIST_ITEM_RE)]
    // A title ending in ":" reads as "label: elaboration" — a category or
    // section header the model synthesized to organize its OWN answer, not
    // a standalone named-entity claim scraped from evidence (live false
    // positive, 2026-08-21: "**Improved Onboarding & Clarity:**" in a
    // legitimate commit-summary report, flagged as an invented entity).
    // The colon may sit inside the bold or right after it (`**Step One**:`);
    // both are the same label shape (2026-11-17 launch smoke test).
    .filter((m) => m[2] === undefined && !m[1].trim().endsWith(":"))
    .map((m) => m[1].trim());
}

/**
 * True when a candidate is shaped like a named entity rather than a label,
 * prose clause, CLI command, or numeric summary. The guard's target is a
 * wholesale-invented NAMED item — an episode title, headline or product line
 * ("Mike and the Forgotten Path"), which is a Title-Case multi-word phrase.
 * Purely structural (no word lists):
 * - Excludes single words ("**Multiplication**", "| Total |").
 * - Excludes inline-code spans (`` `rax diagnose list` ``, `` `cd` does not persist ``).
 * - Excludes sentence-terminal punctuation ("Durable by design.", "Diagnose the weekly burst.").
 * - Excludes internal em/en-dash elaborations ("Monolithic — you get everything or nothing").
 * - Excludes digit/stat-led bullets and percentage claims ("32 countries", "~1,173 pageviews", "Guides carry ~11%").
 * - Excludes sentence-case labels and prose clauses ("Snapshot table", "ETF flows",
 *   "I write it out as a markdown file", "Agent files must be valid JSON, not prose").
 * Known recall cost: invented single-word or all-lowercase names are not
 * flagged — accepted under this guard's precision-over-recall rule (warn-only, check 4e).
 */
function isEntityShaped(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 4 || !/[a-zA-Z]{3,}/.test(trimmed) || !/\S\s+\S/.test(trimmed)) {
    return false;
  }
  if (trimmed.includes("`")) return false;
  if (/[.!?]$/.test(trimmed)) return false;
  if (/\s[—–]\s/.test(trimmed)) return false;
  if (/^[~≈$€£+\-−]?\d/.test(trimmed) || trimmed.includes("%")) return false;
  if (!/^[A-Z]/.test(trimmed)) return false;

  const alphaWords = trimmed
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, ""))
    .filter((w) => w.length > 0);
  const capCount = alphaWords.filter((w) => /^[A-Z]/.test(w)).length;
  const lowerCount = alphaWords.length - capCount;
  if (lowerCount > 0 && capCount < 2) return false;

  const longWords = alphaWords.filter((w) => w.length >= 4);
  if (longWords.length > 0) {
    const longCapCount = longWords.filter((w) => /^[A-Z]/.test(w)).length;
    if (longCapCount * 2 < longWords.length) return false;
  }

  return true;
}

/** Extract distinctive lowercase alphabetic tokens (>=5 chars), splitting camelCase boundaries. */
function extractDistinctiveTokens(text: string): string[] {
  return text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z]{5,}/g) ?? [];
}

/**
 * Fabricated NARRATIVE/factual-entity guard (always-on, part of the fabrication-
 * guard family alongside {@link detectFabricatedMeasurement} and
 * {@link detectContradictedTestClaim}). Those two police ungrounded NUMBERS and
 * CONTRADICTED booleans; this one polices wholesale-invented NAMED ITEMS —
 * markdown table rows or bolded list entries presented as researched facts
 * (episode titles, product names, article headlines) that appear nowhere in
 * the tool-observation corpus.
 *
 * Found via a real-model trace (gemma4:e4b, `plan-execute-reflect`,
 * 2026-08-15): asked to research and table episode names/descriptions for a
 * TV season, the model got back 5 vague web-search snippets with no episode
 * breakdown, then its synthesis step INVENTED 9 complete episode titles +
 * descriptions wholesale ("Mike and the Forgotten Path", "The River's
 * Embrace" — none of these exist, none grounded in any observation). The
 * self-verify + final verifier both rubber-stamped it because nothing checked
 * narrative claims — only numbers.
 *
 * High-precision by construction, same discipline as the numeric guard:
 * - Only extracts candidates from STRUCTURED list positions (markdown table
 *   first-cell, or bolded bullet/numbered-list titles) — free-form prose
 *   claims are not policed here (that would need real NER, an LLM call, which
 *   this file deliberately avoids).
 * - Only counts ENTITY-SHAPED candidates (Title-Case multi-word, see `isEntityShaped`)
 *   and skips "label: elaboration" items — the model's own step/section labels
 *   are not researched claims.
 * - Requires >=2 candidates before firing at all — a single listed item is
 *   too little signal (could be a legitimate one-row summary).
 * - Grounds each candidate by exact normalized substring OR when at least half
 *   of its distinctive content tokens (>=5 chars) appear in the corpus (so
 *   Title-Case metric labels like "Active Visitors" / "Unique Events" ground
 *   against JSON keys `"visitors"` / `"events"`).
 * - Fires only when ALL candidates are ungrounded (zero overlap with the
 *   corpus), not just some — a mix of grounded/ungrounded rows is far more
 *   likely to be paraphrasing or formatting drift than fabrication, and this
 *   guard is tuned to catch wholesale invention (the trace's failure mode),
 *   not flag every imperfect table. Precision over recall, same tradeoff the
 *   numeric guard documents for Big-O/counts/dollar-figures.
 */
export function detectFabricatedListedEntities(
  output: string,
  evidence: string,
): { readonly ok: true } | { readonly ok: false; readonly violations: readonly string[] } {
  const candidates = [...extractTableRowTitles(output), ...extractBoldListTitles(output)].filter(
    isEntityShaped,
  );
  if (candidates.length < 2) return { ok: true };

  const corpusLower = evidence.toLowerCase().replace(/\s+/g, " ");
  const corpusTokens = new Set(extractDistinctiveTokens(evidence));
  const isGrounded = (title: string): boolean => {
    if (corpusLower.includes(title.toLowerCase().replace(/\s+/g, " "))) return true;
    const tokens = extractDistinctiveTokens(title);
    if (tokens.length === 0) return false;
    const matched = tokens.filter((t) => corpusTokens.has(t)).length;
    return matched * 2 >= tokens.length;
  };
  const ungrounded = candidates.filter((title) => !isGrounded(title));
  if (ungrounded.length < candidates.length) return { ok: true };

  return {
    ok: false,
    violations: [
      `${candidates.length} listed items (e.g. "${candidates[0]}"${
        candidates[1] ? `, "${candidates[1]}"` : ""
      }) appear nowhere in the tool evidence — likely invented, not researched`,
    ],
  };
}
