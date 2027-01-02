/**
 * terminal-verdict-stamp.ts — the kernel's terminal verdict, stamped so the
 * runtime result boundary can reuse it instead of re-verifying with a lossy
 * evidence corpus (the boundary does not see the scratchpad, so stored tool
 * results are only saved-result notices there).
 *
 * The kernel records the stamp on its `deliverableDecision.kernelVerdict` at the
 * terminal verifier gate; `kernelTerminalMetadata` relays it as
 * `metadata.extensions.kernelVerdict`; `kernelVerdictOf` reads it back. The
 * runtime reuses it only when `outputHash` matches the output it ships, the run
 * succeeded, and the stamped severity is `pass` or `warn` (a `reject` or
 * `escalate` stamp is recomputed, so a gate disposition the stamp does not
 * carry, such as a grounding degrade, never turns into a wrong verdict).
 * Nothing here gates: success and the exit gate never read it.
 */
import { createHash } from "node:crypto";
import { checkSeverity, resolveResultSeverity, type VerificationResult, type VerificationSeverity } from "./verifier.js";

/** The kernel's terminal verdict over one exact output string. */
export interface KernelVerdict {
  /** Every check passed (a warn-only failure is `false` here; read `severity`). */
  readonly verified: boolean;
  /** Worst check severity: `escalate` > `reject` > `warn` > `pass`. */
  readonly severity: VerificationSeverity;
  readonly summary: string;
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly passed: boolean;
    readonly severity?: VerificationSeverity;
    readonly reason?: string;
  }>;
  /** Lowercase hex sha256 of the exact output string the kernel verified. */
  readonly outputHash: string;
}

/** Lowercase hex sha256 of `output` (utf-8). */
export function hashVerifiedOutput(output: string): string {
  return createHash("sha256").update(output, "utf8").digest("hex");
}

/** Stamp `verdict` (the verdict over exactly `verifiedContent`). */
export function stampKernelVerdict(verdict: VerificationResult, verifiedContent: string): KernelVerdict {
  return {
    verified: verdict.verified,
    severity: resolveResultSeverity(verdict),
    summary: verdict.summary,
    checks: verdict.checks.map((c) => ({
      name: c.name,
      passed: c.passed,
      severity: checkSeverity(c),
      ...(c.reason !== undefined ? { reason: c.reason } : {}),
    })),
    outputHash: hashVerifiedOutput(verifiedContent),
  };
}

const SEVERITIES: ReadonlySet<unknown> = new Set(["pass", "warn", "reject", "escalate"]);

const isStampCheck = (c: unknown): boolean => {
  if (typeof c !== "object" || c === null) return false;
  const severity: unknown = Reflect.get(c, "severity");
  const reason: unknown = Reflect.get(c, "reason");
  return (
    typeof Reflect.get(c, "name") === "string" &&
    typeof Reflect.get(c, "passed") === "boolean" &&
    (severity === undefined || SEVERITIES.has(severity)) &&
    (reason === undefined || typeof reason === "string")
  );
};

/**
 * Narrow an unknown value (a run result's extension payload) to a
 * {@link KernelVerdict}: every field and every check element is validated, so a
 * reader never maps over a malformed check. The one validator the runtime
 * boundary and {@link kernelVerdictOf} share.
 */
export const isKernelVerdict = (v: unknown): v is KernelVerdict => {
  if (typeof v !== "object" || v === null) return false;
  const checks: unknown = Reflect.get(v, "checks");
  return (
    typeof Reflect.get(v, "verified") === "boolean" &&
    SEVERITIES.has(Reflect.get(v, "severity")) &&
    typeof Reflect.get(v, "summary") === "string" &&
    typeof Reflect.get(v, "outputHash") === "string" &&
    Array.isArray(checks) &&
    checks.every(isStampCheck)
  );
};

/**
 * The kernel's terminal verdict carried on a run result
 * (`metadata.extensions.kernelVerdict`), or `undefined` when absent
 * (non-kernel paths).
 */
export function kernelVerdictOf(result: {
  readonly metadata?: { readonly extensions?: unknown } | undefined;
}): KernelVerdict | undefined {
  const ext = result.metadata?.extensions;
  if (typeof ext !== "object" || ext === null) return undefined;
  const v: unknown = Reflect.get(ext, "kernelVerdict");
  return isKernelVerdict(v) ? v : undefined;
}
