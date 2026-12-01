/**
 * What Pause and Stop tell the person once the host has answered. The framework ends a
 * live durable run at its next step and saves where it was (`agent.pauseRun` /
 * `stopRun`), so the answer says whether the run can be continued (`persisted`): a run
 * that is not using durable runs is only stopped. Pure wording; the requests live in the host app.
 */

/** A toast to show: tone, title and one plain line. */
export interface InterruptToast {
  readonly tone: "success" | "warning";
  readonly title: string;
  readonly detail: string;
}

/** What the host answered to Pause / Stop (`persisted`: the run was saved so Continue works). */
export type InterruptAnswer = { readonly ok: true; readonly persisted: boolean; readonly stopped?: boolean } | { readonly ok: false };

/**
 * The toast for a Pause or Stop. `where` is where Continue shows up ("under the reply" for
 * a chat, "on the Runs page" for a run list); `enable` tells the person how to turn on durable runs.
 */
export function interruptToast(kind: "pause" | "stop", answer: InterruptAnswer, where: string, enable: string): InterruptToast {
  const done = kind === "pause" ? "Paused" : "Stopped";
  if (!answer.ok) return { tone: "warning", title: `Could not ${kind} the run`, detail: "The server did not answer. Try again." };
  if (answer.stopped === false) return { tone: "warning", title: "Nothing was running", detail: "The run had already ended." };
  if (answer.persisted) return { tone: "success", title: done, detail: `${kind === "pause" ? "Resume" : "Continue"} picks up where it left off, ${where}.` };
  return {
    tone: "warning",
    title: "Stopped",
    detail: `This run is not using Durable runs, so there is nothing to continue from. ${enable} to pause and continue.`,
  };
}

/** What the host's immediate ack of a Pause / Stop / Terminate said. */
export type ControlAck =
  | { readonly ok: true; readonly accepted: boolean; readonly pending: boolean; readonly requestedAt?: number }
  | { readonly ok: false };

/**
 * Read the host's ack. A refusal is `{ ok: false }`; a body that is not JSON counts as an accepted
 * control (an older server answered `{ ok: true }` after the run ended). `pending` = a live durable
 * run is ending at its next step, so Continue will be offered once it lands.
 */
export async function controlAckOf(res: Response): Promise<ControlAck> {
  if (!res.ok) return { ok: false };
  const body = (await res.json().catch(() => ({}))) as { accepted?: unknown; outcome?: unknown; persisted?: unknown; requestedAt?: unknown };
  return {
    ok: true,
    accepted: body.accepted !== false,
    pending: body.outcome === "pending" || body.persisted === true,
    ...(typeof body.requestedAt === "number" ? { requestedAt: body.requestedAt } : {}),
  };
}
