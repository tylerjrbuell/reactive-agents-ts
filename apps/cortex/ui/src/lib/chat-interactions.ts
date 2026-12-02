import type { InteractionQuestionWire } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "$lib/constants.js";

/**
 * A chat turn paused on `request_user_input` (server `chat-approvals.ts`). The agent asked
 * the user something; its user message waits off-thread until the reply resumes the run. The
 * card shown for it is `QuestionCard` from `@reactive-agents/svelte/components`; the reply rules
 * (`replyControl`, `choiceOptions`, `formFields`, `formValue`) are in `@reactive-agents/ui-core`.
 */
export interface ChatPendingInteractionWire {
  readonly runId: string;
  readonly sessionId: string;
  /** What the user last said before the question. */
  readonly userMessage: string;
  readonly interactionId: string;
  /** `form` | `choice` | `confirmation`; anything else gets a free-text reply box. */
  readonly kind: string;
  readonly prompt: string;
  readonly schema: unknown;
  /** Typed questions of a structured ask; the server derives them from the persisted schema. */
  readonly questions?: readonly InteractionQuestionWire[];
  readonly createdAt: number;
}

/** Server answer to a reply: the run finished, paused again, or failed. */
export type InteractionReplyResult =
  | { readonly ok: true; readonly status: "completed" | "awaiting-approval" | "awaiting-interaction" | "dismissed" }
  | { readonly ok: false; readonly status: number; readonly error: string };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** POST a reply (or dismiss) for a paused chat turn. Never throws; network errors come back as `ok: false`. */
export async function replyToChatInteraction(
  sessionId: string,
  runId: string,
  reply: { readonly value: unknown } | "dismiss",
  fetchFn: Fetch = (url, init) => fetch(url, init),
): Promise<InteractionReplyResult> {
  const verb = reply === "dismiss" ? "dismiss" : "respond";
  const url = `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/interactions/${encodeURIComponent(runId)}/${verb}`;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reply === "dismiss" ? {} : { value: reply.value }),
    });
    const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
    if (!res.ok) return { ok: false, status: res.status, error: body.error ?? `Request failed (${res.status})` };
    if (reply === "dismiss") return { ok: true, status: "dismissed" };
    const status = body.status === "awaiting-approval" || body.status === "awaiting-interaction" ? body.status : "completed";
    return { ok: true, status };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
