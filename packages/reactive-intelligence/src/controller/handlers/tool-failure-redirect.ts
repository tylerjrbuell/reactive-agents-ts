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
    const isEscalation = redirects.length >= 1;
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

    // A failure is often recoverable (missing file, bad arguments): do not
    // claim the tool is unavailable or order a final answer. Point at the
    // error and ask for a changed approach.
    // Rejected arguments: the tool works, so the fix is corrected arguments on
    // the same tool (never another tool; kernel recovery steer a591f253e).
    const text = route !== undefined
      ? `"${decision.failingTool}" has failed ${decision.streakCount} times in a row with the same call. ` +
        `Stop retrying it. You named \`${route}\` and have not tried it yet: try that route now. ` +
        `If you have the evidence you need, answer from it.`
      : decision.argumentsRejected === true
      ? `"${decision.failingTool}" rejected its arguments ${decision.streakCount} times in a row. ` +
        `Stop retrying the same call. Read the error above and call "${decision.failingTool}" again ` +
        `with corrected arguments that match its parameters. ` +
        `If you have the evidence you need, answer from it.`
      : `"${decision.failingTool}" has failed ${decision.streakCount} times in a row. ` +
        `Stop retrying that call. Read the error above, then change your approach: ` +
        `different arguments, a different tool, or the next step of the task. ` +
        `If you have the evidence you need, answer from it.`
    return Effect.succeed({
      applied: true,
      patches: [{ kind: "append-system-nudge" as const, text }],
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
