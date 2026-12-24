/**
 * The one place a refused posture escalation (a child asked for a wider tool posture than its parent)
 * becomes a service failure. Delegation legs, bot workers and team peer config all produce it, so the
 * code, HTTP status and message shape cannot drift per site.
 *
 * 422, not 400: the request is well-formed and the posture value is valid; it is the semantic rule
 * (child must narrow the parent, never widen it) that refuses it. Malformed posture values stay 400.
 */

/** HTTP status for a refused posture escalation. */
export const POSTURE_ESCALATION_STATUS = 422 as const;

/** Failure shape shared by every producer; assignable to each service's own `{ ok: false, ... }` result. */
export interface PostureEscalationRejection {
  readonly ok: false;
  readonly status: typeof POSTURE_ESCALATION_STATUS;
  readonly code: "posture-escalation-rejected";
  readonly error: string;
}

/**
 * Build the refusal. `grantee` names who was to receive the wider posture, e.g. `peer "research"`
 * or `worker "scout"`.
 */
export function postureEscalationRejection(
  parentPosture: string,
  childPosture: string,
  grantee: string,
): PostureEscalationRejection {
  return {
    ok: false,
    status: POSTURE_ESCALATION_STATUS,
    code: "posture-escalation-rejected",
    error: `Monotonic narrowing violation: parent posture "${parentPosture}" cannot grant "${childPosture}" to ${grantee} (child ⊆ parent required).`,
  };
}
