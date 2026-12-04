// Readers of a verifier-verdict event use these predicates instead of
// `!verified` / `!passed`. A verdict with `verified: false` and severity `warn`
// is "verified with warnings, never gated": an advisory check (e.g.
// `output-not-fabricated-listed-entities`) did not pass, nothing refused the
// answer. Events from producers that predate `severity` fall back to
// `verified` / `passed`, so old traces read exactly as before.
import type { VerifierVerdictEvent } from "./events.js"

type CheckLike = VerifierVerdictEvent["checks"][number]

/** True when the verdict refused the answer: `verified: false` and not a warn-only severity. */
export const verdictRejected = (v: Pick<VerifierVerdictEvent, "verified" | "severity">): boolean =>
  !v.verified && v.severity !== "warn"

/** True when the verdict passed but carried advisory (warn) check failures. */
export const verdictWarned = (v: Pick<VerifierVerdictEvent, "verified" | "severity">): boolean =>
  !v.verified && v.severity === "warn"

/** True when the check failed in a way that counts (a failed `warn` check is advisory only). */
export const checkFailed = (c: Pick<CheckLike, "passed" | "severity">): boolean =>
  !c.passed && c.severity !== "warn"
