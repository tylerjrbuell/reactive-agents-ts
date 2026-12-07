/**
 * True when a delegation result says its child run failed: a `SubAgentResult`
 * (`subAgentName` + `success: false`), or a batch (`results`) in which every
 * child failed. The delegation call itself completed, so the tool service
 * reports success; without this check a failed child satisfied the required
 * delegation and the run shipped as a verified success (GH #301). Keyed on the
 * payload shape (never a tool name); a batch with any succeeded child stays a
 * success, its failed children reach the parent through the child envelopes.
 */
export function delegationChildFailed(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const payload = value as { subAgentName?: unknown; success?: unknown; results?: unknown };
  if (Array.isArray(payload.results)) {
    return payload.results.length > 0 && payload.results.every(delegationChildFailed);
  }
  return typeof payload.subAgentName === "string" && payload.success === false;
}
