import { Effect } from "effect"
import type { InterventionHandler } from "../intervention.js"
import { asHandlerState } from "../handler-state.js"

export const toolFailureRedirectHandler: InterventionHandler<"tool-failure-redirect"> = {
  type: "tool-failure-redirect",
  description: "Inject redirect guidance when a tool has failed repeatedly; escalates to early-stop on second fire",
  defaultMode: "dispatch",
  execute: (decision, state, _ctx) => {
    // First dispatch: soft redirect nudge — ask the model to try a different approach
    // Second+ dispatch: hard stop — the model ignored the soft nudge, terminate the loop.
    // (After a nudge the evaluator only fires again when the pending batch
    // repeats an identical failing call, so a second fire means the model
    // retried the same call.)
    // Use controllerDecisionLog to count fires of THIS decision specifically;
    // budget.interventionsFiredThisRun (now tracked in W3 FIX-23 via
    // KernelState.meta.riBudget) counts ALL prior fires across decision types,
    // which is too broad for re-fire detection of a single decision class.
    // The kernel observer appends only APPLIED decisions, after dispatch, so
    // the log holds earlier nudges and not the decision being dispatched: one
    // prior entry means a nudge the model already saw. A suppressed redirect
    // is never logged, so it cannot turn the next one into an early stop.
    const decisionLog = asHandlerState(state).controllerDecisionLog ?? [];
    const redirects = decisionLog.filter((e) => e.startsWith("tool-failure-redirect"));
    const isEscalation = redirects.length >= 1 || decision.priorSteeringApplied === true;
    // A route the model named and never tried (kernel `untried-route.ts`) is
    // offered once before any early stop: the stop waits until a redirect that
    // named this route was ignored. One more nudge, never an unbounded one.
    const route = decision.untriedRoute;
    const routeOffered = route !== undefined && redirects.some((e) => e.includes(route));

    if (isEscalation && (route === undefined || routeOffered)) {
      return Effect.succeed({
        applied: true,
        patches: [{ kind: "early-stop" as const, reason: `"${decision.failingTool}" failed ${decision.streakCount} times; redirect nudge was ignored` }],
        cost: { tokensEstimated: 0, latencyMsEstimated: 0 },
        reason: `tool-streak-escalate-${decision.streakCount}`,
        telemetry: { failingTool: decision.failingTool, streakCount: decision.streakCount, escalated: true },
      })
    }

    // The redirect writes no text. It hands the kernel the facts it saw (tool,
    // streak, rejected arguments, a named untried route); the kernel's ONE
    // recovery decision picks retry or switch from them and from its own
    // record, and renders one line. Before this, the controller's "stop
    // retrying" nudge and the kernel's "retry X" steer shared one guidance
    // slot: the steer replaced the nudge in 14 of 17 forked activations and
    // contradicted it when both survived (guard fork ablation 2026-12-02).
    return Effect.succeed({
      applied: true,
      patches: [{
        kind: "tool-recovery" as const,
        tool: decision.failingTool,
        streak: decision.streakCount,
        ...(decision.argumentsRejected === true ? { argumentsRejected: true as const } : {}),
        ...(route !== undefined ? { route } : {}),
      }],
      cost: { tokensEstimated: 60, latencyMsEstimated: 0 },
      reason: `tool-streak-${decision.streakCount}`,
      telemetry: {
        failingTool: decision.failingTool,
        streakCount: decision.streakCount,
        escalated: false,
        ...(route !== undefined ? { untriedRoute: route } : {}),
      },
    })
  },
}
