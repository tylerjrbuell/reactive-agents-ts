/**
 * The `request_user_input` waits agents hold in this process, for `CortexRunnerService.listPendingInteractions`:
 * durable pauses (read from each retained agent) plus live questions (no durable runs; desk runs and chats),
 * both registered in the shared `durableApprovals` registry.
 */
import { Effect } from "effect";
import type { InteractionQuestion } from "@reactive-agents/core";
import { durableApprovals } from "./durable-approvals.js";

/** One pending `request_user_input` wait. */
export interface PendingInteractionRow {
  readonly runId: string;
  readonly interactionId: string;
  readonly kind: string;
  readonly prompt: string;
  readonly schema: unknown;
  /** Typed questions of a structured ask; absent for a legacy `kind` + `schema` one. Answer with an id-keyed map. */
  readonly questions?: readonly InteractionQuestion[];
  readonly task: string;
  readonly updatedAt: number;
  /** Set on a live question (no durable runs): the agent asking and, for a chat, its session. */
  readonly agentId?: string;
  readonly chatSessionId?: string;
}

/** What a retained agent reports for one pending interaction (every field optional on the wire). */
interface ReportedInteraction {
  readonly runId?: string;
  readonly interactionId?: string;
  readonly kind?: string;
  readonly prompt?: string;
  readonly schema?: unknown;
  readonly questions?: readonly InteractionQuestion[];
  readonly task?: string;
  readonly updatedAt?: number;
}

/** Every pending interaction across paused runs and live questions in this process. */
export const listPendingInteractionRows = (): Effect.Effect<readonly PendingInteractionRow[], never> =>
  Effect.gen(function* () {
    const out: PendingInteractionRow[] = [];
    for (const entry of durableApprovals.list()) {
      // Chat-owned entries pause on approval gates only (no interaction rail in chat yet).
      const agent = entry.agent;
      if (!agent) continue;
      const pendings = yield* Effect.promise(() => agent.listPendingInteractions()).pipe(
        Effect.catchAll(() => Effect.succeed([] as readonly unknown[])),
      );
      for (const p of pendings as readonly ReportedInteraction[]) {
        // An agent lists every question of its durable store, and runs share stores (a continued or forked run
        // uses its origin's): an entry counts only for its own run, so each question is one row, and only of a
        // run held here. A question of any other run could not be answered in this process.
        if ((p.runId ?? entry.durableRunId) !== entry.durableRunId) continue;
        out.push({
          runId: entry.durableRunId,
          interactionId: p.interactionId ?? "",
          kind: p.kind ?? "",
          prompt: p.prompt ?? "",
          schema: p.schema ?? null,
          ...(p.questions !== undefined ? { questions: p.questions } : {}),
          task: p.task ?? "",
          updatedAt: p.updatedAt ?? entry.startedAt,
        });
      }
    }
    // Questions agents are waiting on live (no durable runs): desk runs and chats.
    const live = yield* Effect.promise(() => durableApprovals.listLiveInteractions());
    for (const r of live) {
      if (out.some((o) => o.runId === r.runId && o.interactionId === r.interactionId)) continue;
      out.push({
        runId: r.runId,
        interactionId: r.interactionId,
        kind: r.kind,
        prompt: r.prompt,
        schema: r.schema,
        ...(r.questions !== undefined ? { questions: r.questions } : {}),
        task: "",
        updatedAt: Date.now(),
        ...(r.chatSessionId !== undefined ? { chatSessionId: r.chatSessionId } : {}),
        agentId: r.agentId,
      });
    }
    return out;
  });
