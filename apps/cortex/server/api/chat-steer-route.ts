import { Elysia, t } from "elysia";
import type { ChatSessionService } from "../services/chat-session-service.js";
import { steerRefusalText, steerStatusOf } from "../services/chat-turn-steering.js";

/**
 * Steer the chat turn that is running: `POST /api/chat/sessions/:id/chat/steer` `{ text, runId? }`.
 * `runId` (from the stream's `ChatRunStarted`) pins the request to that run: when the session's live turn
 * is another run, or none, the answer is 409 `no-live-run`.
 *
 * The text is user input for the live run (the framework's `RunHandle.steer`): the kernel applies
 * it before its next model call, and the turn's stream then carries `SteeringApplied`
 * `{ id, iteration }`. It is not a new chat turn. A message the run ended without applying comes
 * back on the stream's end as `unconsumedSteering`.
 *
 * - 200 `{ accepted: true, id }`: queued.
 * - 409 `{ accepted: false, reason }`: no turn is running (`no-live-run`) or the run's queue is full (`queue-full`).
 * - 422 `{ accepted: false, reason }`: the text is empty or too long.
 * - 404: unknown session.
 */
export const chatSteerRoute = (svc: ChatSessionService) =>
  new Elysia({ prefix: "/api/chat" }).post(
    "/sessions/:sessionId/chat/steer",
    ({ params, body, set }) => {
      if (!svc.getSession(params.sessionId)) {
        set.status = 404;
        return { error: "Session not found" };
      }
      // A request that names its run (the stream's `ChatRunStarted`) steers only that run: one that raced a
      // turn boundary names the turn that ended, and must not steer the next one.
      if (body.runId !== undefined && body.runId !== svc.turnStops.steering.runOf(params.sessionId)) {
        set.status = steerStatusOf("no-live-run");
        return { accepted: false as const, reason: "no-live-run" as const, error: steerRefusalText("no-live-run") };
      }
      const receipt = svc.turnStops.steering.steer(params.sessionId, body.text);
      if (receipt.accepted) return receipt;
      set.status = steerStatusOf(receipt.reason);
      return { accepted: false as const, reason: receipt.reason, error: steerRefusalText(receipt.reason) };
    },
    { body: t.Object({ text: t.String(), runId: t.Optional(t.String()) }) },
  );
