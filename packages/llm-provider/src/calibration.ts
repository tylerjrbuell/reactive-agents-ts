/**
 * ModelCalibration — per-model behavior measurements that drive harness adaptation.
 *
 * Calibration data answers questions that cannot be derived from model card, tier,
 * or general LLM knowledge.
 *
 * Lookup ({@link loadCalibration}): the model id is normalized
 * ({@link normalizeModelId}: lowercase, ":" and whitespace become "-") and
 * matched by EXACT file name, first readable file wins:
 *   1. in-memory cache (per process)
 *   2. shipped record: `calibrations/<id>.json` next to this module (src or
 *      dist), then `../src/calibrations/<id>.json`
 *   3. user cache: `~/.reactive-agents/calibrations/<id>.json`
 * A record carrying a `digest` is then checked against the live Ollama digest;
 * on mismatch it is dropped (undefined) and a recalibrate signal is published
 * (model-digest.ts). No live digest known means the record is kept.
 *
 * An unprobed model gets NO record: there is no family, prefix or tier
 * fallback here (`qwen3:8b` does not borrow `qwen3:4b`). The runtime resolver
 * (`calibration-resolver.ts`) then returns undefined unless the user opted in
 * to community or learned tiers, and every consumer takes its "absent" branch
 * (tier defaults). Why no family layer: traits differ inside a name family and
 * an architecture family, see
 * wiki/Research/Harness-Reports/2026-12-02-calibration-by-class-spike.md.
 *
 * Fields that change a run (census 2026-12-02, same report):
 * - parallelCallCapability → parallel-call system-prompt hint ("reliable"
 *   only) and blueprint strategy worker cap (blueprint.ts)
 * - observationHandling → recall force-on (think.ts) and recall readiness
 *   (tool-call-refusals.ts)
 * - optimalToolResultChars → ProfileOverrides.toolResultMaxChars, applied to
 *   the runtime ContextProfile (kernel loop runner)
 * - toolCallDialect → a confident "none" prior selects the text-parse driver
 *   (providers/local.ts); blueprint cap
 * - systemPromptAttention → final-answer tool description pruning
 *   (weak/moderate); every shipped record says "strong", so a no-op today
 * - classifierReliability → classifier bypass (opt-in learned/community only)
 * - actOrAnswer → act-or-answer `auto` resolver (switch is off by default)
 * - digest (optional) → staleness gate above
 *
 * Fields with NO effect (deprecated, removal in the next minor):
 * `steeringCompliance` (no reader since `279b61fb`), `knownToolAliases` and
 * `knownParamAliases` (every healing call site passes empty maps). The
 * reasoning harness plan also raises `guard.scaffoldingLevel` from
 * systemPromptAttention "weak" / observationHandling "hallucinate-risk", but
 * nothing reads `scaffoldingLevel`: that bump changes nothing either.
 *
 * Scorer artifact: `steeringCompliance`, `systemPromptAttention` and
 * `optimalToolResultChars` are identical in all 9 shipped records (hybrid /
 * strong / 2000). The old v2 scorers produced that, not the models (see
 * calibration-scoring.ts); no record was re-probed after the v3 fix. The 2000
 * is still live: probed local models get 2000 chars, unprobed ones 1200.
 */
import { Schema } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveReactiveAgentsHome } from "@reactive-agents/core";
import type { ProviderAdapter } from "./adapter.js";
import { checkDigest, getLiveDigest, reportModelDigestStale } from "./model-digest.js";
import type { ToolCallObservation } from "@reactive-agents/memory";

/**
 * Structural shape for ContextProfile fields that calibration may override.
 * Kept minimal here to avoid a runtime dependency on @reactive-agents/reasoning.
 * Downstream callers spread this into their full ContextProfile.
 */
export interface ProfileOverrides {
  toolResultMaxChars?: number;
  toolResultPreviewItems?: number;
  maxIterations?: number;
  temperature?: number;
  maxTokens?: number;
}

// ── Schema ────────────────────────────────────────────────────────────────────

export const ModelCalibrationSchema = Schema.Struct({
  /** The model identifier (e.g., "gemma4:e4b", "llama3.2:3b") */
  modelId: Schema.String,

  /** ISO timestamp of calibration run */
  calibratedAt: Schema.String,

  /** Probe suite version — old calibrations degrade gracefully when this increments */
  probeVersion: Schema.Number,

  /** Number of probe runs averaged for stability */
  runsAveraged: Schema.Number,

  /**
   * Does this model follow steering better in system prompt, user message, or both?
   *
   * @deprecated No effect: nothing reads this field (its only consumer was
   * deleted in `279b61fb`). All 9 shipped records say "hybrid", an artifact of
   * the old v2 scorer, not a model trait. Removal in the next minor release.
   */
  steeringCompliance: Schema.Literal("system-prompt", "user-message", "hybrid"),

  /** Can this model reliably batch independent tool calls in one turn? */
  parallelCallCapability: Schema.Literal("reliable", "partial", "sequential-only"),

  /** Given compressed preview + recall hint, does it call recall or hallucinate? */
  observationHandling: Schema.Literal("uses-recall", "needs-inline-facts", "hallucinate-risk"),

  /**
   * After 4+ turns, does the model still follow system prompt rules?
   *
   * Read by final-answer description pruning (weak/moderate). All 9 shipped
   * records say "strong" (old v2 scorer artifact), so it is a no-op today.
   * The harness-plan `scaffoldingLevel` bump from "weak" has no reader.
   */
  systemPromptAttention: Schema.Literal("strong", "moderate", "weak"),

  /**
   * Optimal chars per tool result before hallucination starts.
   *
   * Live (sets `toolResultMaxChars`). All 9 shipped records say 2000 because
   * the old v2 probe stopped at 2000, so the value is a probe ceiling, not a
   * measured optimum.
   */
  optimalToolResultChars: Schema.Number,

  /**
   * Content digest of the model weights measured (Ollama). Optional: shipped
   * calibrations carry none (version-controlled claims). When present and the
   * live digest differs, {@link loadCalibration} treats the record as stale
   * and returns undefined (tier defaults) and emits a recalibrate signal.
   */
  digest: Schema.optionalWith(Schema.String, { exact: true }),

  /** Derived from observed classifier false-positive rate. "low" → skip the classifier LLM call. */
  classifierReliability: Schema.optionalWith(
    Schema.Literal("high", "low", "skip"),
    { exact: true },
  ),

  /**
   * How the harness should force a tool call when the model answers instead of
   * acting: "proactive" forces up front, "retry" forces only after a missed
   * act, "off" never forces. Absent = unknown (consumer decides).
   * Consumer: reasoning act-or-answer `auto` resolver (harness-config.ts).
   * Evidence (live A/B k=3, 2026-11-06): cogito:8b proactive 0.56/0.85 vs off
   * 0.00/0.04; qwen3:4b proactive 0.00, retry 0.15, off 0.07 (forced JSON
   * writes fail). See wiki/Research/Harness-Reports/2026-11-06-canonical-failure-modes.md.
   */
  actOrAnswer: Schema.optionalWith(
    Schema.Literal("proactive", "retry", "off"),
    { exact: true },
  ),

  // ── Tool calling dialect ──
  toolCallDialect: Schema.optionalWith(
    Schema.Literal("native-fc", "text-parse", "none"),
    { exact: true, default: () => "none" as const },
  ),

  // ── Learned alias maps (populated after N≥3 observations) ──
  /**
   * @deprecated No effect: no producer writes it and every tool-healing call
   * site passes an empty map, so a value here never reaches healing. Removal
   * in the next minor release.
   */
  knownToolAliases: Schema.optionalWith(
    Schema.Record({ key: Schema.String, value: Schema.String }),
    { exact: true },
  ),
  /**
   * @deprecated No effect: no producer writes it and every tool-healing call
   * site passes an empty map, so a value here never reaches healing. Removal
   * in the next minor release.
   */
  knownParamAliases: Schema.optionalWith(
    Schema.Record({
      key: Schema.String,
      value: Schema.Record({ key: Schema.String, value: Schema.String }),
    }),
    { exact: true },
  ),
});

export type ModelCalibration = typeof ModelCalibrationSchema.Type;

// ── Loader ────────────────────────────────────────────────────────────────────

const calibrationCache = new Map<string, ModelCalibration | null>();
const dialectClaimCache = new Map<string, DialectPriorClaim | null>();

/**
 * Normalize a model ID for filename matching.
 * Examples: "gemma4:e4b" → "gemma4-e4b", "Llama3.2:3B" → "llama3.2-3b"
 */
export function normalizeModelId(modelId: string): string {
  return modelId.toLowerCase().replace(/:/g, "-").replace(/\s+/g, "-");
}

/**
 * Candidate file paths for a model's calibration JSON, in precedence order:
 * pre-baked (from src or dist module dir) then the user cache. Shared by
 * {@link loadCalibration} and {@link loadDialectPriorClaim} so both read the
 * exact same file.
 */
function calibrationCandidatePaths(modelId: string): string[] {
  const key = normalizeModelId(modelId);
  const prebakedCandidates: string[] = [];
  // Try pre-baked calibrations shipped with framework.
  // When running from source, import.meta.url resolves to src/calibration.ts → src/calibrations/<key>.json.
  // When running from dist, it resolves to dist/index.js → dist/calibrations/ (populated by build) or
  // ../src/calibrations/ as a fallback (for test/dev scenarios where dist was produced without copying).
  // import.meta.url is undefined on some bundled edge runtimes (e.g. workerd),
  // so this must not throw — fall through to just the user cache path there.
  try {
    const moduleDir = path.dirname(new URL(import.meta.url).pathname);
    prebakedCandidates.push(
      path.join(moduleDir, "calibrations", `${key}.json`),
      path.join(moduleDir, "..", "src", "calibrations", `${key}.json`),
    );
  } catch {
    // no resolvable module URL — skip pre-baked lookup
  }

  // Try user cache
  prebakedCandidates.push(path.join(resolveReactiveAgentsHome(), "calibrations", `${key}.json`));
  return prebakedCandidates;
}

/**
 * An EXPLICIT dialect claim from a calibration prior. GH #243: the schema
 * default (`toolCallDialect` absent → `"none"`) turned every pre-May prior
 * into a phantom "none" claim that could strand a tool-capable model. A prior
 * may influence routing ONLY when the field is literally present in the file.
 */
export interface DialectPriorClaim {
  readonly dialect: "native-fc" | "text-parse" | "none";
  readonly runsAveraged: number;
}

/**
 * Read the raw calibration JSON for an explicit `toolCallDialect` claim.
 * Returns undefined when no file exists OR the file omits the field — the
 * schema default is NOT treated as a claim (see {@link DialectPriorClaim}).
 * `runsAveraged` defaults to 0 when absent/non-numeric (zero confidence).
 */
export function loadDialectPriorClaim(modelId: string): DialectPriorClaim | undefined {
  const key = normalizeModelId(modelId);
  if (dialectClaimCache.has(key)) return dialectClaimCache.get(key) ?? undefined;
  let claim: DialectPriorClaim | null = null;
  for (const candidatePath of calibrationCandidatePaths(modelId)) {
    try {
      if (!fs.existsSync(candidatePath)) continue;
      const data = JSON.parse(fs.readFileSync(candidatePath, "utf-8")) as Record<string, unknown>;
      const dialect = data.toolCallDialect;
      if (dialect === "native-fc" || dialect === "text-parse" || dialect === "none") {
        const runs = data.runsAveraged;
        claim = {
          dialect,
          runsAveraged: typeof runs === "number" && Number.isFinite(runs) ? runs : 0,
        };
      }
      // First existing file wins (explicit or not) — same precedence as
      // loadCalibration, which also stops at the first readable file.
      break;
    } catch {
      // Ignore parse errors, try next path
    }
  }
  dialectClaimCache.set(key, claim);
  return claim ?? undefined;
}

/**
 * Load a pre-baked or cached calibration for the given modelId.
 * Returns undefined if no calibration exists.
 *
 * Lookup order:
 *   1. In-memory cache (per process)
 *   2. Pre-baked JSON in packages/llm-provider/src/calibrations/<normalized-id>.json
 *   3. User cache at ~/.reactive-agents/calibrations/<normalized-id>.json
 */
export function loadCalibration(modelId: string): ModelCalibration | undefined {
  const cal = loadCalibrationRecord(modelId);
  if (cal === undefined || cal.digest === undefined) return cal;
  // Digest-bearing record: trust it only while the live weights match. The
  // live digest is registered by the Ollama capability probe; absent => unknown
  // => unchanged behavior.
  const verdict = checkDigest(cal.digest, getLiveDigest("ollama", modelId));
  if (verdict.status !== "stale") return cal;
  reportModelDigestStale({
    kind: "calibration",
    provider: "ollama",
    model: modelId,
    recordedDigest: cal.digest,
    liveDigest: verdict.live ?? "",
    action: "recalibrate",
  });
  return undefined;
}

function loadCalibrationRecord(modelId: string): ModelCalibration | undefined {
  const key = normalizeModelId(modelId);
  if (calibrationCache.has(key)) return calibrationCache.get(key) ?? undefined;

  for (const candidatePath of calibrationCandidatePaths(modelId)) {
    try {
      if (!fs.existsSync(candidatePath)) continue;
      const data = JSON.parse(fs.readFileSync(candidatePath, "utf-8"));
      const cal = Schema.decodeUnknownSync(ModelCalibrationSchema)(data);
      calibrationCache.set(key, cal);
      return cal;
    } catch {
      // Ignore parse errors, try next path
    }
  }

  calibrationCache.set(key, null);
  return undefined;
}

/**
 * Clear the in-memory calibration cache. Primarily for testing.
 */
export function clearCalibrationCache(): void {
  calibrationCache.clear();
  dialectClaimCache.clear();
}

// ── Compile calibration to adapter + profile overrides ───────────────────────

/**
 * Compile a ModelCalibration into a runtime ProviderAdapter overlay +
 * ProfileOverrides.
 *
 * The adapter overlay is layered ON TOP of the tier adapter by
 * `selectAdapter` (see `composeAdapters` in adapter.js) — it can refine tier
 * behavior but never removes it. Today the overlay is EMPTY: every measured
 * behavioral intent that IS delivered goes through a non-adapter channel
 * (see module header — blueprint batch cap, recall force-on; the harness-plan
 * scaffolding bump is written but unread). Earlier versions compiled `systemPromptPatch` / `toolGuidance`
 * overrides here, but those hooks lost their only call sites in `279b61fb`
 * and were removed from the ProviderAdapter contract (2026-07-19); the writes
 * were dead. If a future calibration field needs per-turn prompt shaping,
 * add the hook back WITH a kernel call site first, then compile it here.
 *
 * profileOverrides apply to the runtime ContextProfile (tool result sizing)
 * and ARE read — the kernel loop runner spreads them into the active profile.
 */
export function buildCalibratedAdapter(
  calibration: ModelCalibration,
): { adapter: ProviderAdapter; profileOverrides: ProfileOverrides } {
  const adapter: ProviderAdapter = {};

  const profileOverrides: ProfileOverrides = {
    toolResultMaxChars: calibration.optimalToolResultChars,
  };

  return { adapter, profileOverrides };
}

// ── Alias Accumulation ──────────────────────────────────────────────────────

export const ALIAS_FREQUENCY_THRESHOLD = 3;

export interface AliasObservationState {
  readonly [attemptedName: string]: Readonly<{ target: string; count: number }>;
}

export function shouldWriteAlias(count: number): boolean {
  return count >= ALIAS_FREQUENCY_THRESHOLD;
}

export function accumulateAliasObservation(
  state: AliasObservationState,
  attempted: string,
  resolved: string,
): AliasObservationState {
  const existing = state[attempted];
  return {
    ...state,
    [attempted]: { target: resolved, count: (existing?.count ?? 0) + 1 },
  };
}

/** Returns the alias entries that have reached the frequency threshold. */
export function confirmedAliases(state: AliasObservationState): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [attempted, { target, count }] of Object.entries(state)) {
    if (shouldWriteAlias(count)) result[attempted] = target;
  }
  return result;
}

// ── Experience Summary ────────────────────────────────────────────────────────

export interface ExperienceSummary {
  readonly topWorkingParamPatterns: ReadonlyArray<{
    readonly tool: string;
    readonly params: Record<string, unknown>;
    readonly successRate: number;
    readonly occurrences: number;
  }>;
  readonly topErrorPatterns: ReadonlyArray<{
    readonly tool: string;
    readonly error: string;
    readonly recovery: string;
    readonly occurrences: number;
  }>;
  readonly lastUpdated: string;
}

export function materializeExperienceSummary(
  observations: readonly ToolCallObservation[],
): ExperienceSummary {
  const successByTool = new Map<string, Array<Record<string, unknown>>>();
  const errorByTool = new Map<string, Array<{ error: string; healing: string }>>();

  for (const obs of observations) {
    const tool = obs.toolNameResolved ?? obs.toolNameAttempted;
    if (obs.succeeded) {
      const existing = successByTool.get(tool) ?? [];
      existing.push(obs.paramsResolved);
      successByTool.set(tool, existing);
    } else if (obs.errorText) {
      const existing = errorByTool.get(tool) ?? [];
      const healing = obs.healingApplied
        .map((a) => `Use \`${a.to}\` not \`${a.from}\``)
        .join("; ");
      existing.push({ error: obs.errorText, healing });
      errorByTool.set(tool, existing);
    }
  }

  const topWorkingParamPatterns = [...successByTool.entries()].map(([tool, params]) => ({
    tool,
    params: params[0] ?? {},
    successRate: 1, // always 1.0 — only succeeded observations are stored here
    occurrences: params.length,
  }));

  const topErrorPatterns = [...errorByTool.entries()].flatMap(([tool, errors]) =>
    errors.map((e) => ({ tool, error: e.error, recovery: e.healing, occurrences: 1 })),
  );

  return { topWorkingParamPatterns, topErrorPatterns, lastUpdated: new Date().toISOString() };
}

export function formatToolGuidanceFromSummary(
  summary: ExperienceSummary | null,
  activeToolNames: readonly string[],
): string {
  if (!summary) return "";

  const relevantErrors = summary.topErrorPatterns.filter(
    (e) => activeToolNames.includes(e.tool) && e.recovery,
  );
  if (relevantErrors.length === 0) return "";

  const lines = ["Observed tool call patterns:"];
  for (const pattern of relevantErrors.slice(0, 3)) {
    lines.push(`- ${pattern.tool}: ${pattern.recovery}`);
  }
  return lines.join("\n");
}

