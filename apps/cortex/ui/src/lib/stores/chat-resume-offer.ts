import { get, writable } from "svelte/store";
import { isResumeIntent } from "../resume-offer.js";
import { startChatContinue, type ContinueBody } from "../loop-stop-resume.js";
import type { RunStopKind } from "../run-stop.js";
import { chatStore } from "./chat-store.js";
import { toast } from "./toast-store.js";

/** The resumable run the chat thread currently offers (`ChatContinueCard` publishes it). */
export interface ResumeOffer {
  readonly sessionId: string;
  /** The durable run id Resume / Continue picks up. */
  readonly runId: string;
  readonly kind: RunStopKind;
}

/** The offered run, `undefined` when none is. A composer 'continue' resumes this run instead of starting a new turn. */
export const resumeOffer = writable<ResumeOffer | undefined>(undefined);

type Resume = (sessionId: string, runId: string, body: ContinueBody) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;

let inFlight = false;

/**
 * Resume a stopped chat turn as a live turn: the run goes on in the background and the
 * page attaches to it, so the reply fills in while it works (Stop and Pause keep working).
 * The one resume path for the card's buttons and the composer. Never throws.
 */
export const resumeChatRun: Resume = async (sessionId, runId, body) => {
  if (inFlight) return { ok: true };
  inFlight = true;
  try {
    const out = await startChatContinue(sessionId, runId, body);
    if (!out.ok) return out;
    resumeOffer.set(undefined);
    const attached = await chatStore.resumeActiveTurn(sessionId);
    if (!attached) {
      // The run ended before the page could attach: its stored exchange is in the history.
      toast.info("The run continued", "Its reply is in the thread.");
      await chatStore.refreshActive();
    }
    return { ok: true };
  } finally {
    inFlight = false;
  }
};

/**
 * Composer hook: a bare "continue" / "resume" while a stopped turn is offered resumes that
 * same run and posts no new user turn. Returns `true` when it handled the text (also when the
 * resume was refused: the reason is shown, the text is not sent as a fresh turn), `false`
 * when the text is a normal message.
 */
export async function resumeOnBareContinue(
  text: string,
  offer: ResumeOffer | undefined = get(resumeOffer),
  resume: Resume = resumeChatRun,
  onError: (error: string) => void = (e) => toast.error("Could not resume the run", e),
): Promise<boolean> {
  if (offer === undefined || !isResumeIntent(text)) return false;
  const out = await resume(offer.sessionId, offer.runId, {});
  if (!out.ok) onError(out.error);
  return true;
}
