// packages/trace/src/legacy-lines.ts
//
// Upgrade a trace line written before a field was added to its event kind, so
// it loads instead of failing the kind's schema (`parseTrace`).
//
// Rule (2026-12-10, P7 fix 7): a field a later writer added is filled here only
// when that writer (`normalize.ts`) derives it, or defaults it, from data the
// old line already carries; the filled value is the one the writer would have
// written, through the same function. The event type keeps the field required,
// so no reader changes. A field with no such derivation is not filled here:
// it becomes optional only if every reader handles its absence, otherwise the
// trace is re-recorded.

import { entropyConfidenceOf, entropyModelTierOf, entropySourcesPresent } from "./normalize.js"

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)

const nullableNum = (v: unknown): number | null | undefined => (v === null || typeof v === "number" ? v : undefined)

/**
 * `entropy-scored` before 2026-09-14 carried only `composite` and `sources`.
 * `sourcesPresent` is derived from `sources`; `confidence`, `trajectoryShape`
 * and `modelTier` take the writer's absent-value defaults.
 */
function upgradeEntropyScored(x: Record<string, unknown>): Record<string, unknown> {
  if (
    "sourcesPresent" in x &&
    "confidence" in x &&
    "trajectoryShape" in x &&
    "modelTier" in x
  ) return x
  const s = isRecord(x.sources) ? x.sources : undefined
  const token = nullableNum(s?.token)
  const semantic = nullableNum(s?.semantic)
  // Malformed `sources`: leave the line as is, so the schema check names it.
  if (token === undefined || semantic === undefined) return x
  return {
    ...x,
    sourcesPresent: x.sourcesPresent ?? entropySourcesPresent({ token, semantic }),
    confidence: x.confidence ?? entropyConfidenceOf(undefined),
    trajectoryShape: x.trajectoryShape ?? "unknown",
    modelTier: x.modelTier ?? entropyModelTierOf(undefined),
  }
}

/**
 * Return `x` with the fields older writers left out filled in, per the rule
 * above; any other value is returned unchanged.
 *
 * @param x A value parsed from one JSONL trace line.
 */
export function upgradeLegacyLine(x: unknown): unknown {
  if (!isRecord(x)) return x
  if (x.kind === "entropy-scored") return upgradeEntropyScored(x)
  return x
}
