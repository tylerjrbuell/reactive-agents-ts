import { randomUUID } from "node:crypto";
import { Elysia, t } from "elysia";
import type { ChatSessionService } from "../services/chat-session-service.js";
import {
  steerRefusalText,
  steerStatusOf,
  validateSteerText,
  type SessionBackgroundWorkSummary,
} from "../services/chat-turn-steering.js";

/** Optional background-work and wake-turn dependencies for {@link chatSteerRoute}. */
export interface ChatSteerRouteDeps {
  /** Count running/waiting persistent workers attached to this session's Bot (if any). */
  readonly countActiveWorkers?: (sessionId: string) => number;
  /** Count running background processes scoped to this session or globally active. */
  readonly countActiveProcesses?: (sessionId: string) => Promise<number> | number;
  /** Start a non-blocking wake/continuation turn when steering arrives for a settled session with active background work. */
  readonly startWakeTurn?: (
    sessionId: string,
    text: string,
  ) => Promise<{ readonly started: boolean; readonly id?: string }> | { readonly started: boolean; readonly id?: string };
}

async function resolveBackgroundWork(
  svc: ChatSessionService,
  sessionId: string,
  deps: ChatSteerRouteDeps,
): Promise<SessionBackgroundWorkSummary> {
  const activeChildren = svc.turnStops.steering.activeChildrenOf(sessionId).length;
  const activeWorkers = Math.max(0, deps.countActiveWorkers?.(sessionId) ?? 0);
  const activeProcesses = Math.max(0, (await deps.countActiveProcesses?.(sessionId)) ?? 0);
  return {
    activeChildren,
    activeWorkers,
    activeProcesses,
    hasBackgroundWork: activeChildren > 0 || activeWorkers > 0 || activeProcesses > 0,
  };
}

/**
 * Steer the chat turn that is running: `POST /api/chat/sessions/:id/chat/steer` `{ text, runId? }`,
 * and inspect live steering + active background work via `GET /api/chat/sessions/:id/chat/steer/status`.
 *
 * `runId` (from the stream's `ChatRunStarted`) pins the request to that run: when the session's live turn
 * is another run, or none, the answer is 409 `no-live-run`.
 *
 * When a turn is active (including while waiting inside `tryAutoJoinBackgroundChildren()`), the framework's
 * `RunHandle.steer` queues the message and immediately wakes auto-join via `onSteeringQueued`.
 *
 * When a session's turn has already settled (`!isLive`) and no `runId` pins an ended turn, if persistent
 * background workers or background processes are still active, steering routes cleanly as a wake/continuation
 * turn with explicit status metadata (`mode: "wake-continuation"`) instead of returning `409 no-live-run`.
 */
export const chatSteerRoute = (svc: ChatSessionService, deps: ChatSteerRouteDeps = {}) =>
  new Elysia({ prefix: "/api/chat" })
    .get("/sessions/:sessionId/chat/steer/status", async ({ params, set }) => {
      if (!svc.getSession(params.sessionId)) {
        set.status = 404;
        return { error: "Session not found" };
      }
      const live = svc.turnStops.steering.isLive(params.sessionId);
      const runId = svc.turnStops.steering.runOf(params.sessionId);
      const backgroundWork = await resolveBackgroundWork(svc, params.sessionId, deps);
      return {
        live,
        ...(runId !== undefined ? { runId } : {}),
        ...backgroundWork,
        mode: live
          ? ("steer-live" as const)
          : backgroundWork.hasBackgroundWork
            ? ("wake-continuation" as const)
            : ("idle" as const),
      };
    })
    .post(
      "/sessions/:sessionId/chat/steer",
      async ({ params, body, set }) => {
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

        const backgroundWork = await resolveBackgroundWork(svc, params.sessionId, deps);

        if (svc.turnStops.steering.isLive(params.sessionId)) {
          const receipt = svc.turnStops.steering.steer(params.sessionId, body.text);
          if (receipt.accepted) {
            return backgroundWork.hasBackgroundWork
              ? { accepted: true as const, id: receipt.id, mode: "live" as const, backgroundWork }
              : receipt;
          }
          set.status = steerStatusOf(receipt.reason);
          return { accepted: false as const, reason: receipt.reason, error: steerRefusalText(receipt.reason) };
        }

        // Settled turn with active persistent background workers or background processes:
        // route live steering cleanly as a wake/continuation turn instead of returning 409.
        if (backgroundWork.hasBackgroundWork) {
          const valid = validateSteerText(body.text);
          if (!valid.ok) {
            set.status = steerStatusOf(valid.reason);
            return { accepted: false as const, reason: valid.reason, error: steerRefusalText(valid.reason) };
          }
          const wake = await deps.startWakeTurn?.(params.sessionId, valid.trimmed);
          const id = wake?.id ?? `wake-${randomUUID().slice(0, 8)}`;
          return {
            accepted: true as const,
            id,
            mode: "wake-continuation" as const,
            routedAsContinuation: true as const,
            started: wake?.started ?? false,
            backgroundWork,
          };
        }

        set.status = steerStatusOf("no-live-run");
        return { accepted: false as const, reason: "no-live-run" as const, error: steerRefusalText("no-live-run") };
      },
      { body: t.Object({ text: t.String(), runId: t.Optional(t.String()) }) },
    );
