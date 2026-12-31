import { get, writable } from "svelte/store";
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import { carryContext } from "../chat-context.js";
import { lastRealUserIndex } from "../chat-compaction.js";
import { hydrateTurn, mergeLivePausedContext } from "./chat-hydrate.js";
import { chatSteering } from "./chat-steering.js";
import { failTurn, requestTurnStopAnswer, streamAssistantTurn } from "./chat-stream.js";
import { friendlyChatError, interruptTurn, releaseHeldInterrupt, whenInterruptIdle } from "./chat-interrupt.js";
import {
  ATTACH_ACTIVE_TURN,
  chatStreamEndpoint,
  fetchActiveTurn,
  needsResumedUserTurn,
  parseActiveTurnInfo,
  resumedTurns,
  shouldResume,
  type ActiveTurnInfo,
} from "./chat-resume.js";
import type { ChatTotals } from "./chat-cost.js";
import { turnModelOf } from "../chat-live-config.js";
import { metaOf, requestOf, taggedDraftsOf, type DraftAttachment } from "../composer-attachments.js";
import { keepThumbs } from "./composer-attachments.js";
import { todoFromChecklist, type TodoItem } from "../todo-dock.js";
import type { ChatPendingApprovalWire } from "../chat-approvals.js";
import type { ChatPendingInteractionWire } from "../chat-interactions.js";
import type { ChatSession, ChatSessionConfigInput, ChatTurn } from "./chat-types.js";
import { patchChatSessionMeta, upsertChatSessionMeta } from "./chat-session-meta.js";
import { autonomicsStore } from "./autonomics-store.js";
import { clearSessionApprovals, dismissSessionApprovalToasts } from "./approval-watcher.js";

export type {
  AgentStreamEvent,
  ChatContext,
  ChatSession,
  ChatSessionConfigInput,
  ChatToolCall,
  ChatTurn,
  LiveTokenSplit,
  ReasoningStep,
} from "./chat-types.js";

// Rebuilding a turn from a server row (thinking, tool calls, strategy card) lives in chat-hydrate.ts.
export { hydrateTurn } from "./chat-hydrate.js";

type ChatState = {
  sessions: ChatSession[];
  activeSessionId: string | null;
  activeTurns: ChatTurn[];
  /** Persisted totals of the active session; absent until it loads. */
  activeTotals?: ChatTotals;
  /** The active conversation's to-do list (conversation-level, shown by the dock beside the input). */
  activeTodo: TodoItem[];
  /** Sources the session's documents config could not load (`DocumentIngestFailed`). */
  activeDocumentFailures: { source: string; reason: string }[];
  /** The active session's turns paused on an approval gate (rendered as approval cards). */
  activePendingApprovals: ChatPendingApprovalWire[];
  /** The active session's turns paused on a question (rendered as reply cards). */
  activePendingInteractions: ChatPendingInteractionWire[];
  sending: boolean;
  /** True while manual `/compact` is running on the active session. */
  compacting: boolean;
  loadingSession: boolean;
  error: string | null;
  streamReasoningSteps: boolean;
  /** Session has an `outputSchema`: only then is the partial-object preview derived while streaming. */
  structuredOutput: boolean;
};

function createChatStore() {
  const { subscribe, update } = writable<ChatState>({
    sessions: [],
    activeSessionId: null,
    activeTurns: [],
    activeTodo: [],
    activeDocumentFailures: [],
    activePendingApprovals: [],
    activePendingInteractions: [],
    sending: false,
    compacting: false,
    loadingSession: false,
    error: null,
    streamReasoningSteps: false,
    structuredOutput: false,
  });

  async function loadSessions() {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions`);
    const sessions = (await res.json()) as ChatSession[];
    update((s) => ({ ...s, sessions }));
    return sessions;
  }

  let selectSeq = 0;
  let selectAbortController: AbortController | null = null;
  let streamSeq = 0;

  /** Detach the active SSE reader (without stopping the server's detached turn). */
  function detachActiveStream(): void {
    streamSeq += 1;
    const prev = activeController;
    activeController = null;
    prev?.abort();
  }

  const EMPTY_ACTIVE = {
    activeTurns: [] as ChatTurn[],
    activeTotals: undefined as ChatTotals | undefined,
    activeTodo: [] as TodoItem[],
    activeDocumentFailures: [] as { source: string; reason: string }[],
    activePendingApprovals: [] as ChatPendingApprovalWire[],
    activePendingInteractions: [] as ChatPendingInteractionWire[],
  };

  /** Monotonic sequence bumped on every session select or new-chat intent (guards hydration races). */
  const navigationSeq = (): number => selectSeq;

  /** Synchronously reserve a fresh-thread transition before async defaults/POST settle. */
  function beginNewSession(): number {
    const prevId = get({ subscribe }).activeSessionId;
    if (prevId) dismissSessionApprovalToasts(prevId);
    const seq = ++selectSeq;
    selectAbortController?.abort();
    selectAbortController = null;
    if (activeController !== null || get({ subscribe }).sending) detachActiveStream();
    update((s) => ({ ...s, activeSessionId: null, ...EMPTY_ACTIVE, loadingSession: true, sending: false, compacting: false, error: null }));
    return seq;
  }

  async function selectSession(sessionId: string) {
    const current = get({ subscribe });
    // Already viewing and actively streaming this exact session: don't tear down or blank live progress.
    if (current.activeSessionId === sessionId && current.sending && activeController !== null) {
      if (current.loadingSession) {
        update((s) => (s.activeSessionId === sessionId ? { ...s, loadingSession: false } : s));
      }
      return;
    }

    const switching = current.activeSessionId !== sessionId;
    if (switching && current.activeSessionId) {
      dismissSessionApprovalToasts(current.activeSessionId);
    }

    const seq = ++selectSeq;
    selectAbortController?.abort();
    const fetchController = new AbortController();
    selectAbortController = fetchController;

    // Detach any SSE reader belonging to the previous session (server detached turn keeps running).
    if (activeController !== null || current.sending) {
      detachActiveStream();
    }

    update((s) => ({
      ...s,
      activeSessionId: sessionId,
      loadingSession: true,
      sending: false,
      compacting: false,
      error: null,
      ...(switching ? EMPTY_ACTIVE : {}),
    }));

    let res: Response;
    try {
      res = await fetch(
        `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}`,
        { signal: fetchController.signal },
      );
    } catch {
      if (seq !== selectSeq) return;
      update((s) => (s.activeSessionId === sessionId ? { ...s, loadingSession: false, error: "Failed to load session" } : s));
      return;
    }

    if (seq !== selectSeq) return;

    if (!res.ok) {
      update((s) => (s.activeSessionId === sessionId ? { ...s, loadingSession: false, error: "Session not found" } : s));
      return;
    }
    const session = (await res.json()) as ChatSession & { turns: ChatTurn[]; activeTurn?: unknown };
    if (seq !== selectSeq) return;

    let stillActive = false;
    update((s) => {
      if (s.activeSessionId !== sessionId) return s;
      stillActive = true;
      return {
        ...s,
        sessions: upsertChatSessionMeta(s.sessions, session),
        activeTurns: session.turns.map(hydrateTurn),
        activeTotals: session.totals,
        activeTodo: session.todo ?? [],
        activeDocumentFailures: session.documentFailures ?? [],
        activePendingApprovals: session.pendingApprovals ?? [],
        activePendingInteractions: session.pendingInteractions ?? [],
        loadingSession: false,
        streamReasoningSteps: session.agentConfig?.streamReasoningSteps === true,
        structuredOutput: session.agentConfig?.outputSchema != null,
      };
    });
    if (!stillActive || seq !== selectSeq) return;

    // If the session response already carries an active live turn snapshot, hydrate and attach immediately;
    // otherwise fall back to GET /chat/active (covers servers/tests that only serve /chat/active).
    const inlineActive = parseActiveTurnInfo(session.activeTurn);
    if (inlineActive) {
      attachResumedTurn(sessionId, inlineActive, seq, session.agentConfig);
    } else {
      void resumeActiveTurn(sessionId, seq, fetchController.signal, session.agentConfig);
    }
  }

  async function createSession(
    opts: { name?: string } & ChatSessionConfigInput,
    meta?: { readonly reservedSeq?: number },
  ): Promise<string> {
    const createSeq = meta?.reservedSeq ?? beginNewSession();
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    // A refused config (e.g. a workspace that does not exist) must surface, not create "undefined".
    if (!res.ok) {
      if (selectSeq === createSeq) {
        update((s) => ({ ...s, loadingSession: false }));
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? "Failed to create session");
    }
    const { sessionId } = (await res.json()) as { sessionId: string };
    await loadSessions();
    if (selectSeq !== createSeq) return sessionId;
    await selectSession(sessionId);
    return sessionId;
  }

  async function updateSessionConfig(sessionId: string, config: ChatSessionConfigInput): Promise<void> {
    const res = await fetch(
      `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/config`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({ error: "Failed to update session config" }))) as {
        error?: string;
      };
      throw new Error(body.error ?? "Failed to update session config");
    }
    const sessions = await loadSessions();
    const patched = sessions.find((s) => s.sessionId === sessionId);
    if (patched?.agentConfig?.isBotHomeChat === true || typeof patched?.agentConfig?.botId === "string") {
      void autonomicsStore.refresh();
    }
    await selectSession(sessionId);
  }

  /**
   * Patch the session's agent config in place (slash commands). Unlike
   * `updateSessionConfig` it does NOT reload the transcript, so the chat does not
   * flash its loading state; the server rebuilds the agent for the next turn.
   */
  async function patchSessionConfig(sessionId: string, patch: Record<string, unknown>): Promise<void> {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/config`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? "Failed to update session config");
    }
    update((s) => ({ ...s, sessions: patchChatSessionMeta(s.sessions, sessionId, patch) }));
    const sessions = await loadSessions();
    const patched = sessions.find((s) => s.sessionId === sessionId);
    if (patched?.agentConfig?.isBotHomeChat === true || typeof patched?.agentConfig?.botId === "string") {
      void autonomicsStore.refresh();
    }
  }

  async function deleteSession(sessionId: string) {
    clearSessionApprovals(sessionId);
    await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
    await loadSessions();
    update((s) => ({
      ...s,
      activeSessionId: s.activeSessionId === sessionId ? null : s.activeSessionId,
      activeTurns: s.activeSessionId === sessionId ? [] : s.activeTurns,
    }));
  }

  async function renameSession(sessionId: string, newName: string): Promise<void> {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName }),
    });
    if (!res.ok) {
      throw new Error("Failed to rename session");
    }
    await loadSessions();
  }

  /** Re-read the active session's turns so ids match the DB (needed by rewind / fork) and persisted traces hydrate. */
  async function refreshTurns(sessionId: string, opts: { onlyIfSameLength?: boolean; afterCompaction?: boolean } = {}): Promise<void> {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}`);
    if (!res.ok) return;
    const session = (await res.json()) as ChatSession & { turns: ChatTurn[] };
    update((s) => {
      if (s.activeSessionId !== sessionId) return s;
      // Preserve live pre-pause optimistic context (tool calls, thinking, narration) onto the
      // pending approval entry when the server row has not yet hydrated a richer trace, so
      // refreshTurns never wipes pre-pause work on approval pause.
      const pendingApprovals = mergeLivePausedContext(
        s.activeTurns,
        session.turns.length,
        session.pendingApprovals ?? [],
      );
      const pendingInteractions = session.pendingInteractions ?? [];
      s = {
        ...s,
        sessions: upsertChatSessionMeta(s.sessions, session),
        activeTotals: session.totals,
        activeTodo: session.todo ?? [],
        activeDocumentFailures: session.documentFailures ?? [],
        activePendingApprovals: pendingApprovals,
        activePendingInteractions: pendingInteractions,
      };
      // After a stream, only adopt server rows when they line up 1:1 with what we rendered —
      // never replace a richer local view with a shorter / different server view. A turn that
      // paused (approval or a question) renders its pre-pause context inside ChatApprovalCards
      // above the approval card, so activeTurns keeps the committed history cleanly without
      // duplicating the user bubble.
      const paused = pendingApprovals.length + pendingInteractions.length > 0;
      if (opts.onlyIfSameLength && session.turns.length !== s.activeTurns.length && !paused) return s;
      return { ...s, activeTurns: carryContext(s.activeTurns, session.turns.map(hydrateTurn), { afterCompaction: opts.afterCompaction === true }) };
    });
  }

  const refreshInFlight = new Map<string, Promise<void>>();

  /** POST a history utility; throws the server's message on failure. */
  async function utility<T>(sessionId: string, action: string, body: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(friendlyChatError(payload.error ?? `${action} failed`));
    return payload;
  }

  const activeId = (): string | null => get({ subscribe }).activeSessionId;

  /**
   * Listeners told after the transcript of a session was rewound, cleared or compacted.
   * Records tied to the thread (agent proposals) re-read themselves from the server then.
   */
  const historyListeners = new Set<(sessionId: string) => void>();
  const historyChanged = (sessionId: string): void => {
    for (const fn of historyListeners) fn(sessionId);
  };

  /** Rewind to before `turnId`'s exchange; returns the removed user message (to edit or resend). */
  async function rewind(turnId: number): Promise<string> {
    const sid = activeId();
    if (!sid) return "";
    await whenInterruptIdle(); // an edit right after Stop waits for the stop to settle
    const { userMessage } = await utility<{ userMessage: string }>(sid, "rewind", { turnId });
    historyChanged(sid);
    await refreshTurns(sid);
    return userMessage;
  }

  /** Regenerate the last answer: rewind the last exchange and resend its prompt. */
  async function rerun(): Promise<void> {
    // A compaction marker is a stand-in user row, never a message to resend.
    const active = get({ subscribe }).activeTurns;
    const lastUser = active[lastRealUserIndex(active)];
    if (!lastUser) return;
    const text = await rewind(lastUser.id);
    if (text) await sendMessageStream(text, { attachments: taggedDraftsOf(lastUser) });
  }

  async function clearContext(): Promise<void> {
    const sid = activeId();
    if (!sid) return;
    await utility(sid, "clear");
    historyChanged(sid);
    await refreshTurns(sid);
  }

  /** Summarise older turns into one exchange; returns how many rows were summarised (0 = nothing to compact). */
  async function compact(keepLast?: number): Promise<number> {
    const sid = activeId();
    if (!sid) return 0;
    update((s) => (s.activeSessionId === sid ? { ...s, compacting: true } : s));
    try {
      const { compacted } = await utility<{ compacted: number }>(sid, "compact", keepLast === undefined ? {} : { keepLast });
      historyChanged(sid);
      // The server's reading (the estimate on the summary row) is what the meter shows; no old reading rides along.
      await refreshTurns(sid, { afterCompaction: true });
      return compacted;
    } finally {
      update((s) => (s.activeSessionId === sid ? { ...s, compacting: false } : s));
    }
  }

  /** Replace a compaction summary with the user's edited text. */
  async function editSummary(turnId: number, content: string): Promise<void> {
    const sid = activeId();
    if (!sid) return;
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sid)}/summary`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnId, content }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? "Could not save the summary");
    }
    await refreshTurns(sid);
  }

  /** Fork into a new session (history up to `atTurnId`, or all) and switch to it. */
  async function fork(atTurnId?: number): Promise<string> {
    const sid = activeId();
    if (!sid) return "";
    const { sessionId } = await utility<{ sessionId: string }>(sid, "fork", atTurnId !== undefined ? { atTurnId } : {});
    await loadSessions();
    await selectSession(sessionId);
    return sessionId;
  }

  async function sendMessage(message: string): Promise<void> {
    let sessionId: string | null = null;
    update((s) => {
      sessionId = s.activeSessionId;
      return s;
    });
    if (!sessionId) return;

    const optimisticTurn: ChatTurn = {
      id: Date.now(),
      role: "user",
      content: message,
      tokensUsed: 0,
      ts: Date.now(),
    };
    update((s) => ({
      ...s,
      activeTurns: [...s.activeTurns, optimisticTurn],
      sending: true,
      error: null,
    }));

    const res = await fetch(
      `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId!)}/chat`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      },
    );

    if (!res.ok) {
      const body = (await res.json()) as { error: string };
      update((s) => ({
        ...s,
        sending: false,
        error: body.error ?? "Request failed",
        activeTurns: s.activeTurns.filter((t) => t.id !== optimisticTurn.id),
      }));
      return;
    }

    const payload = (await res.json()) as {
      reply: string;
      tokensUsed: number;
      toolsUsed?: string[];
      steps?: number;
      cost?: number;
    };
    const assistantTurn: ChatTurn = {
      id: Date.now() + 1,
      role: "assistant",
      content: payload.reply,
      tokensUsed: payload.tokensUsed,
      ts: Date.now(),
      ...(payload.toolsUsed && payload.toolsUsed.length > 0 ? { toolsUsed: payload.toolsUsed } : {}),
      ...(payload.steps != null ? { steps: payload.steps } : {}),
    };
    update((s) => ({ ...s, activeTurns: [...s.activeTurns, assistantTurn], sending: false }));
  }

  /** `skills`: skill names pinned for this message only (`/skill`); the session config is not changed. */
  async function sendMessageStream(message: string, opts: { readonly posture?: "execute" | "plan"; readonly skills?: readonly string[]; readonly attachments?: readonly DraftAttachment[] } = {}): Promise<void> {
    let sessionId: string | null = null;
    let structuredOutput = false;
    let runModel: { provider?: string; model?: string } = {};
    update((s) => {
      sessionId = s.activeSessionId;
      structuredOutput = s.structuredOutput;
      runModel = turnModelOf(s.sessions.find((x) => x.sessionId === s.activeSessionId)?.agentConfig);
      return s;
    });
    if (!sessionId) return;

    const attached = opts.attachments ?? [];
    keepThumbs(attached);
    const optimisticUserTurn: ChatTurn = {
      id: Date.now(),
      role: "user",
      content: message,
      tokensUsed: 0,
      ts: Date.now(),
      ...(attached.length > 0 ? { attachments: metaOf(attached) } : {}),
    };

    const assistantTurnId = Date.now() + 1;
    const assistantTurn: ChatTurn = {
      id: assistantTurnId,
      role: "assistant",
      content: "",
      tokensUsed: 0,
      ts: Date.now(),
      streaming: true,
      // The request is out and no token is back yet (B11).
      awaitingModelSince: Date.now(),
      // Pinned at send: a config change during the run applies to the NEXT turn, so this header must not follow it.
      ...runModel,
    };

    update((s) => ({
      ...s,
      activeTurns: [...s.activeTurns, optimisticUserTurn, assistantTurn],
      sending: true,
      error: null,
    }));

    await consumeTurnStream(sessionId!, assistantTurnId, structuredOutput, {
      body: {
        message,
        ...(opts.posture !== undefined ? { posture: opts.posture } : {}),
        ...(opts.skills && opts.skills.length > 0 ? { skills: [...opts.skills] } : {}),
        ...(requestOf(attached) ? { attachments: requestOf(attached) } : {}),
      },
    });
  }

  /**
   * Stream one turn into the assistant turn `assistantTurnId` and settle it. With a `body` the turn is
   * sent (POST); without one it attaches to the turn already running on the server (a resumed page).
   * Either way a dropped connection re-attaches from the last event seen: the turn is detached from
   * the connection server-side, so it kept running.
   */
  async function consumeTurnStream(
    sessionId: string,
    assistantTurnId: number,
    structuredOutput: boolean,
    source: { readonly body?: Record<string, unknown>; readonly insertedUserTurnId?: number },
  ): Promise<void> {
    const myStreamSeq = ++streamSeq;
    const isCurrentStream = (): boolean => myStreamSeq === streamSeq && get({ subscribe }).activeSessionId === sessionId;
    try {
      const controller = new AbortController();
      activeController = controller;
      const outcome = await streamAssistantTurn({
        endpoint: chatStreamEndpoint(sessionId),
        ...(source.body !== undefined ? { body: source.body } : {}),
        attach: ATTACH_ACTIVE_TURN,
        signal: controller.signal,
        assistantTurnId,
        structuredOutput,
        apply: (f) =>
          update((s) => (myStreamSeq === streamSeq && s.activeSessionId === sessionId ? { ...s, activeTurns: f(s.activeTurns) } : s)),
        onChecklist: (c) =>
          update((s) => (myStreamSeq === streamSeq && s.activeSessionId === sessionId ? { ...s, activeTodo: todoFromChecklist(c) } : s)),
        onSteering: (signal) => {
          if (myStreamSeq === streamSeq) chatSteering.signal(sessionId, signal);
        },
      });
      // If detached because the user switched to another session, exit silently without touching the new session's state.
      if (!isCurrentStream()) return;

      chatSteering.clearChips(sessionId); // a stream that closed without its end event leaves no chip behind
      if (activeController === controller) activeController = null;
      releaseHeldInterrupt(); // a Stop / Pause waiting on this stream is answered by its end

      if (outcome.preStreamFailure !== undefined) {
        if (source.body === undefined) {
          // A resumed turn that cannot be attached to ended while the page was away: its stored
          // exchange is in the history, so drop the placeholder bubbles and read it.
          const dropIds = new Set<number>([assistantTurnId]);
          if (source.insertedUserTurnId !== undefined) dropIds.add(source.insertedUserTurnId);
          update((s) =>
            myStreamSeq === streamSeq && s.activeSessionId === sessionId
              ? { ...s, sending: false, activeTurns: s.activeTurns.filter((t) => !dropIds.has(t.id)) }
              : s,
          );
          await refreshTurns(sessionId);
          return;
        }
        // Nothing streamed: the message stays and the reply ends as a failed turn with the
        // cause and Retry (B1), never an empty bubble or a banner that loses the text.
        const failed = outcome.preStreamFailure;
        update((s) =>
          myStreamSeq === streamSeq && s.activeSessionId === sessionId
            ? { ...s, sending: false, activeTurns: failTurn(s.activeTurns, assistantTurnId, failed) }
            : s,
        );
        return;
      }
      update((s) =>
        myStreamSeq === streamSeq && s.activeSessionId === sessionId
          ? { ...s, sending: false, ...(outcome.streamError !== undefined ? { error: outcome.streamError } : {}) }
          : s,
      );
      // A stopped or broken turn is persisted too (incomplete): re-sync so rewind / edit use the stored
      // row ids, not the optimistic client ones ("Turn <id> not found"). Keeps the local view when rows differ.
      await refreshTurns(sessionId, { onlyIfSameLength: true });
      // Active focused session: clear unread count locally and append a One Log read_marker server-side.
      if (isCurrentStream() && (typeof document === "undefined" || document.visibilityState !== "hidden")) {
        update((s) => ({
          ...s,
          sessions: s.sessions.map((sess) =>
            sess.sessionId === sessionId && sess.unreadCount !== 0 ? { ...sess, unreadCount: 0 } : sess,
          ),
        }));
        void fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/read`, {
          method: "POST",
        }).catch(() => {});
      }
      // Auto-naming lands server-side just after the first exchange (instant title, then a model-written one).
      if (outcome.streamError === undefined && isCurrentStream() && get({ subscribe }).activeTurns.length <= 2) {
        for (const delay of [0, 5_000, 12_000]) setTimeout(() => { void loadSessions().catch(() => {}); }, delay);
      }
    } catch (e) {
      if (!isCurrentStream()) return;
      const errorMsg = String(e);
      console.error("[Chat Stream] Exception:", errorMsg, e);
      activeController = null;
      releaseHeldInterrupt();
      update((s) =>
        myStreamSeq === streamSeq && s.activeSessionId === sessionId
          ? { ...s, sending: false, activeTurns: failTurn(s.activeTurns, assistantTurnId, e) }
          : s,
      );
    }
  }

  function attachResumedTurn(
    sessionId: string,
    info: ActiveTurnInfo,
    expectedSelectSeq?: number,
    agentConfig?: ChatSession["agentConfig"],
  ): boolean {
    if (expectedSelectSeq !== undefined && expectedSelectSeq !== selectSeq) return false;
    const snapshot = get({ subscribe });
    if (snapshot.activeSessionId !== sessionId || !shouldResume(info, { sending: snapshot.sending, turns: snapshot.activeTurns })) {
      return false;
    }
    const resolvedConfig = agentConfig ?? snapshot.sessions.find((x) => x.sessionId === sessionId)?.agentConfig;
    const { user, assistant } = resumedTurns(info, Date.now(), turnModelOf(resolvedConfig));
    const includeUser = needsResumedUserTurn(snapshot.activeTurns, info);
    const appended = includeUser ? [user, assistant] : [assistant];
    update((s) =>
      s.activeSessionId === sessionId ? { ...s, activeTurns: [...s.activeTurns, ...appended], sending: true, error: null } : s,
    );
    void consumeTurnStream(sessionId, assistant.id, snapshot.structuredOutput, {
      ...(includeUser ? { insertedUserTurnId: user.id } : {}),
    });
    return true;
  }

  /**
   * Re-attach to the session's turn if one is still running on the server (the page was reloaded or
   * closed while it ran, e.g. waiting on an approval or a question). The turn's events replay from the
   * start, which brings back its pending card, then follow it live to its end. A no-op when nothing
   * runs or this page is already streaming.
   */
  async function resumeActiveTurn(
    sessionId: string,
    expectedSelectSeq?: number,
    signal?: AbortSignal,
    agentConfig?: ChatSession["agentConfig"],
  ): Promise<boolean> {
    const info = await fetchActiveTurn(sessionId, fetch, signal);
    if (info === undefined) return false;
    return attachResumedTurn(sessionId, info, expectedSelectSeq, agentConfig);
  }

  /** Replace the conversation's to-do list (user edit); the next turn is seeded from it. Reverts on failure. */
  async function setTodo(items: TodoItem[]): Promise<void> {
    const sid = activeId();
    if (!sid) return;
    const previous = get({ subscribe }).activeTodo;
    update((s) => ({ ...s, activeTodo: items }));
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sid)}/todo`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      const body = (await res.json()) as { todo?: TodoItem[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? "Could not save the to-do list");
      if (body.todo) update((s) => (s.activeSessionId === sid ? { ...s, activeTodo: body.todo! } : s));
    } catch (e) {
      update((s) => (s.activeSessionId === sid ? { ...s, activeTodo: previous, error: e instanceof Error ? e.message : String(e) } : s));
    }
  }

  let activeController: AbortController | null = null;

  /**
   * Stop the running turn. "Stopping…" shows at once; the server answers at once too (stored as stopped by the user,
   * not a disconnect). A turn the server ended already is dropped here; a durable run still ending at its next step
   * keeps its stream until the server closes it (cutting it first would lose the saved place to continue from).
   * A request the server did not accept leaves the turn running (and stoppable again).
   */
  async function stop(): Promise<void> {
    const controller = activeController;
    if (!controller) return;
    const sid = activeId();
    if (!sid) {
      activeController = null;
      controller.abort();
      return;
    }
    const answer = await interruptTurn("stopping", () => requestTurnStopAnswer(sid));
    if (answer === undefined || !answer.ok || answer.pending) return;
    if (activeController === controller) activeController = null;
    controller.abort();
  }

  /** Clear the current session-level error banner. */
  function clearError(): void {
    update((s) => (s.error === null ? s : { ...s, error: null }));
  }

  return {
    subscribe,
    navigationSeq,
    beginNewSession,
    loadSessions,
    selectSession,
    createSession,
    updateSessionConfig,
    patchSessionConfig,
    editSummary,
    deleteSession,
    renameSession,
    sendMessage,
    sendMessageStream,
    stop,
    rewind,
    rerun,
    clearContext,
    clearError,
    setTodo,
    /** Attach to a turn the server started (goal segment, schedule fire) when one is running and this page is not streaming. */
    resumeActiveTurn,
    /** Re-read the active session's turns (a goal segment or schedule fire added turns server-side). */
    refreshActive: (): Promise<void> => {
      const sid = activeId();
      if (!sid || get({ subscribe }).sending) return Promise.resolve();
      // Coalesce: callers that arrive while a read for this session is in flight share it instead of piling on.
      const running = refreshInFlight.get(sid);
      if (running) return running;
      const p = refreshTurns(sid).finally(() => refreshInFlight.delete(sid));
      refreshInFlight.set(sid, p);
      return p;
    },
    compact,
    fork,
    /** Subscribe to rewind / clear / compact of a session; returns the unsubscribe. */
    onHistoryChange: (fn: (sessionId: string) => void): (() => void) => {
      historyListeners.add(fn);
      return () => void historyListeners.delete(fn);
    },
  };
}

export const chatStore = createChatStore();
