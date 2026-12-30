/** Deterministic 3-state Check verdict: only strong, passing, claim-covering checks yield `"verified"`. */
export type CheckVerdict = "verified" | "unverified" | "failed";

/** Evidentiary strength of a declared check (`"weak"` and `"none"` always yield `"unverified"`). */
export type CheckStrength = "strong" | "weak" | "none";

/** A deterministic check declared for a run or task contract. */
export interface DeclaredCheck {
  /** Stable identifier of the declared check. */
  readonly id: string;
  /** Evidentiary strength of this check. */
  readonly strength: CheckStrength;
  /** Claim identifiers covered by this check. */
  readonly claimsCovered: readonly string[];
  /** Individual assertion results produced by this check. */
  readonly assertions: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly detail?: string;
  }[];
}

/** Input to {@link evaluateCheck}. */
export interface CheckEvaluationInput {
  /** Declared checks evaluated for the run; empty or absent yields `"unverified"`. */
  readonly checks?: readonly DeclaredCheck[];
  /** Contract claim identifiers that must all be covered for `"verified"`. */
  readonly contractClaims?: readonly string[];
}

/** Deterministic 3-state outcome of {@link evaluateCheck}. */
export interface CheckEvaluationResult {
  /** 3-state verdict: `"verified"`, `"unverified"`, or `"failed"`. */
  readonly verdict: CheckVerdict;
  /** Highest check strength observed among declared checks (`"none"` when absent). */
  readonly strength: CheckStrength;
  /** Total assertions evaluated across strong checks. */
  readonly assertionsRun: number;
  /** Names of failed assertions across strong checks. */
  readonly failedAssertions: readonly string[];
  /** Contract claims not covered by any strong check. */
  readonly uncoveredClaims: readonly string[];
  /** Short deterministic explanation for the verdict. */
  readonly reason: string;
}

/**
 * Deterministically evaluate declared checks into a 3-state {@link CheckVerdict}.
 * Weak/none/absent checks always yield `"unverified"`; any failed strong assertion
 * yields `"failed"`; `"verified"` requires strong checks with ≥1 assertion, all
 * passing, covering every contract claim (or ≥1 declared claim when omitted).
 */
export function evaluateCheck(input: CheckEvaluationInput): CheckEvaluationResult {
  const checks = input.checks ?? [];
  const contractClaims = input.contractClaims ?? [];
  const strong = checks.filter((c) => c.strength === "strong");
  const strength: CheckStrength =
    strong.length > 0 ? "strong" : checks.some((c) => c.strength === "weak") ? "weak" : "none";

  if (strong.length === 0) {
    return {
      verdict: "unverified",
      strength,
      assertionsRun: 0,
      failedAssertions: [],
      uncoveredClaims: [...contractClaims],
      reason: strength === "weak" ? "weak checks cannot verify claims" : "no strong checks declared",
    };
  }

  let assertionsRun = 0;
  const failedAssertions: string[] = [];
  const covered = new Set<string>();
  for (const check of strong) {
    for (const claim of check.claimsCovered) covered.add(claim);
    for (const a of check.assertions) {
      assertionsRun += 1;
      if (!a.passed) failedAssertions.push(a.name);
    }
  }
  const uncoveredClaims = contractClaims.filter((c) => !covered.has(c));

  const fail = (verdict: CheckVerdict, reason: string): CheckEvaluationResult => ({
    verdict,
    strength,
    assertionsRun,
    failedAssertions,
    uncoveredClaims,
    reason,
  });

  if (failedAssertions.length > 0) return fail("failed", `${failedAssertions.length} strong check assertion(s) failed`);
  if (assertionsRun === 0) return fail("unverified", "strong checks ran no assertions");
  if (contractClaims.length > 0 && uncoveredClaims.length > 0) return fail("unverified", `${uncoveredClaims.length} contract claim(s) uncovered`);
  if (contractClaims.length === 0 && covered.size === 0) return fail("unverified", "strong checks cover no claims");
  return fail("verified", "all strong checks passed and covered declared claims");
}
