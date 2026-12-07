/**
 * Guards a parent's `spawn-agent` / `spawn-agents` call must pass before a
 * child run starts: the model the child may run on, and the tools it asked for.
 *
 * Pure functions. `@reactive-agents/tools` defines the spawn tools but the
 * handler that starts the child lives in the runtime (it owns the parent's
 * model, tool surface and budget); that handler calls these so the decision
 * and its wording have one home.
 *
 * Model choice is an allowlist the developer sets (`allowedModels`), never free
 * text: a model the parent invents is a cost and security hole.
 */

/** A spawn call's `model` argument checked against the developer's allowlist. */
export type SpawnModelDecision =
  | { readonly ok: true; readonly model?: string }
  | { readonly ok: false; readonly refusal: string };

/**
 * Check the `model` a spawn call asked for.
 *
 * - No allowlist (undefined or empty): the `model` parameter is not exposed,
 *   so a `model` argument is refused too (no free-text model), unless absent.
 * - Allowlist set, no model asked: ok with no model (the child inherits the parent's).
 * - Allowlist set, model asked: must equal an allowed id exactly (case-exact).
 *
 * The refusal names the model and the allowed list so the parent's model can
 * retry with a valid id.
 */
export const resolveSpawnModel = (
  allowedModels: readonly string[] | undefined,
  requested: unknown,
): SpawnModelDecision => {
  if (requested === undefined || requested === null || requested === "") return { ok: true };
  const allowed = allowedModels ?? [];
  const asked = typeof requested === "string" ? requested : JSON.stringify(requested);
  if (allowed.length === 0) {
    return {
      ok: false,
      refusal:
        `Model "${asked}" refused: this agent does not allow choosing a sub-agent model. ` +
        `Omit "model"; the sub-agent runs on the parent's model.`,
    };
  }
  if (typeof requested === "string" && allowed.includes(requested)) return { ok: true, model: requested };
  return {
    ok: false,
    refusal: `Model "${asked}" refused: not in the allowed models [${allowed.join(", ")}]. Pick one of those or omit "model".`,
  };
};

/** The requested spawn `tools` split by whether the child can have them. */
export interface RequestedToolsReport {
  /** Requested names the child can have. */
  readonly granted: readonly string[];
  /** Requested names the child cannot have (not on the parent's tool surface). */
  readonly unavailable: readonly string[];
  /** True when tools were requested and none can be granted. */
  readonly allUnavailable: boolean;
  /** Text for the parent's model, naming what was dropped; undefined when nothing was. */
  readonly note?: string;
}

/**
 * Report which requested spawn `tools` the child cannot have, instead of
 * dropping them silently. `available` is what the parent itself may use (a
 * child inherits at most that). Decision: a partial miss still spawns, and the
 * result carries `note` so the parent sees the gap; when every requested tool is
 * unavailable the child would run with no useful tools, so the caller should
 * refuse the spawn with `note`.
 */
export const reportRequestedTools = (
  requested: readonly string[] | undefined,
  available: readonly string[],
): RequestedToolsReport => {
  const asked = [...new Set(requested ?? [])];
  const have = new Set(available);
  const granted = asked.filter((t) => have.has(t));
  const unavailable = asked.filter((t) => !have.has(t));
  if (unavailable.length === 0) return { granted, unavailable, allUnavailable: false };
  const allUnavailable = granted.length === 0;
  return {
    granted,
    unavailable,
    allUnavailable,
    note:
      `Requested tool${unavailable.length === 1 ? "" : "s"} not available to the sub-agent: ${unavailable.join(", ")}. ` +
      `A sub-agent can only use tools the parent can use. ` +
      (allUnavailable
        ? "None of the requested tools are available; the sub-agent was not started."
        : `It was started with: ${granted.join(", ")}.`),
  };
};
