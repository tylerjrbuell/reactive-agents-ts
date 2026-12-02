/**
 * Using a saved prompt that carries a snapshot (`prompt-snapshot.ts`): restore its chat config to the
 * open session and start its `runAs` (a /loop or a goal) through the EXISTING paths (the config
 * replace route, the schedule and goal stores). Each step says what it did in a note with Undo.
 *
 * Safety: a bound chat (bound to a saved agent) never has its config replaced: its config is that
 * agent's, so the config part is refused with a message while the text and run-as still work. A
 * replace that removes or changes settings, or touches the model or tools, asks first. A loop or
 * goal always shows what will run and needs one click; declining it inserts the text as a message.
 */
import { get } from "svelte/store";
import { CORTEX_SERVER_URL } from "./constants.js";
import { chatGoalStore } from "./stores/chat-goal.js";
import { chatStore } from "./stores/chat-store.js";
import { confirmAction, type ConfirmRequest } from "./stores/confirm-store.js";
import { toast } from "./stores/toast-store.js";
import { boundAgentOf } from "./chat-agent-binding.js";
import { changeWords, planConfigApply, runAsStart, runAsSummary, type PromptSnapshot, type RunAsStart } from "./prompt-snapshot.js";

/** The open chat session: its id, stored config and (when bound) the saved agent's name. */
export interface SnapshotSession {
  readonly id: string;
  readonly cfg: Record<string, unknown>;
  readonly boundTo?: string;
}

/** Where each step writes; the real ones are the chat store and the goal store. */
export interface SnapshotDeps {
  session: () => SnapshotSession | null;
  /** Make the session's config exactly `config` (`PUT /api/chat/sessions/:id/config`). */
  replaceConfig: (sessionId: string, config: Record<string, unknown>) => Promise<void>;
  confirm: (request: ConfirmRequest) => Promise<boolean>;
  notify: {
    info: (title: string, message?: string) => void;
    error: (title: string, message?: string) => void;
    withUndo: (key: string, title: string, message: string | undefined, undoLabel: string, onUndo: () => void | Promise<void>) => void;
  };
  start: {
    loop: (sessionId: string, s: Extract<RunAsStart, { kind: "loop" }>) => Promise<{ id: string }>;
    goal: (sessionId: string, s: Extract<RunAsStart, { kind: "goal" }>) => Promise<void>;
    stopLoop: (sessionId: string, scheduleId: string) => Promise<void>;
    cancelGoal: (sessionId: string) => Promise<void>;
  };
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What using the prompt did, for the caller: whether to insert the prompt text into the composer. */
export interface SnapshotOutcome {
  readonly insertText: boolean;
}

async function applyConfig(prompt: { name: string }, snapshot: PromptSnapshot, s: SnapshotSession, deps: SnapshotDeps): Promise<void> {
  const plan = planConfigApply(snapshot, s.cfg, s.boundTo);
  if (plan.action === "refuse-bound") {
    deps.notify.info(
      `Configuration of "${prompt.name || "Untitled"}" not applied`,
      `This chat is bound to the agent "${plan.boundTo}", so its config is that agent's. Detach the agent to apply a prompt's configuration.`,
    );
    return;
  }
  if (plan.action === "none") return;
  const words = changeWords(plan.changes);
  if (plan.needsConfirm) {
    const ok = await deps.confirm({
      title: `Apply configuration from "${prompt.name || "Untitled"}"?`,
      message: `This replaces this chat's configuration: ${words}.`,
      confirmLabel: "Apply configuration",
      cancelLabel: "Keep current",
      variant: "primary",
    });
    if (!ok) return;
  }
  const before = s.cfg;
  try {
    await deps.replaceConfig(s.id, plan.target);
  } catch (e) {
    deps.notify.error("Could not apply the configuration", msg(e));
    return;
  }
  deps.notify.withUndo("prompt-snapshot-config", `Applied configuration from ${prompt.name || "Untitled"}`, words, "Undo", async () => {
    try {
      await deps.replaceConfig(s.id, before);
    } catch (e) {
      deps.notify.error("Could not undo", msg(e));
    }
  });
}

/** Ask, then start the loop or goal. False when the user declined or it failed (the text is then inserted as a message). */
async function startRunAs(prompt: { name: string }, start: RunAsStart, snapshot: PromptSnapshot, s: SnapshotSession, deps: SnapshotDeps): Promise<boolean> {
  const what = runAsSummary(snapshot.runAs, start.kind === "loop" ? start.prompt : start.objective);
  const ok = await deps.confirm({
    title: start.kind === "loop" ? `Start a loop from "${prompt.name || "Untitled"}"?` : `Start a goal from "${prompt.name || "Untitled"}"?`,
    message: `${what}. Existing limits apply${start.kind === "loop" ? " (3 schedules per chat, a lifetime and a cost cap per run)" : " (its budget stops it)"}.`,
    confirmLabel: start.kind === "loop" ? "Start loop" : "Start goal",
    cancelLabel: "Insert text only",
    variant: "primary",
  });
  if (!ok) return false;
  try {
    if (start.kind === "loop") {
      const { id } = await deps.start.loop(s.id, start);
      deps.notify.withUndo("prompt-snapshot-run", `Started a loop from ${prompt.name || "Untitled"}`, what, "Stop loop", () => deps.start.stopLoop(s.id, id));
    } else {
      await deps.start.goal(s.id, start);
      deps.notify.withUndo("prompt-snapshot-run", `Started a goal from ${prompt.name || "Untitled"}`, what, "Cancel goal", () => deps.start.cancelGoal(s.id));
    }
    return true;
  } catch (e) {
    deps.notify.error(start.kind === "loop" ? "Could not start the loop" : "Could not start the goal", msg(e));
    return false;
  }
}

/** Use `prompt`'s snapshot in the open chat. `text` is the prompt's final text (variables filled). */
export async function applyPromptSnapshot(prompt: { name: string; snapshot?: PromptSnapshot | null }, text: string, deps: SnapshotDeps): Promise<SnapshotOutcome> {
  const snapshot = prompt.snapshot;
  if (!snapshot) return { insertText: true };
  const s = deps.session();
  if (!s) {
    deps.notify.info("Open a chat to use this prompt's configuration");
    return { insertText: true };
  }
  await applyConfig(prompt, snapshot, s, deps);
  const start = runAsStart(snapshot.runAs, text);
  if (!start) return { insertText: true };
  const started = await startRunAs(prompt, start, snapshot, s, deps);
  return { insertText: !started };
}

const UNDO_MS = 10000;

/** The real seams: the chat store, the goal store, the confirm dialog and toasts. */
export const defaultSnapshotDeps: SnapshotDeps = {
  session: () => {
    const st = get(chatStore);
    const row = st.sessions.find((x) => x.sessionId === st.activeSessionId);
    if (!row) return null;
    const bound = boundAgentOf(row.agentConfig);
    return { id: row.sessionId, cfg: row.agentConfig, ...(bound ? { boundTo: bound.name } : {}) };
  },
  replaceConfig: async (id, config) => {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(id)}/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? "Failed to apply the configuration");
    }
    await chatStore.loadSessions();
  },
  confirm: confirmAction,
  notify: {
    info: (title, message) => void toast.info(title, message),
    error: (title, message) => void toast.error(title, message),
    withUndo: (key, title, message, undoLabel, onUndo) =>
      void toast.prompt({ kind: "info", title, ...(message ? { message } : {}), durationMs: UNDO_MS, key, buttons: [{ label: undoLabel, variant: "ghost", onClick: onUndo }] }),
  },
  start: {
    loop: async (id, s) => {
      const sched = await chatGoalStore.createSchedule(id, s.scheduleKind, s.spec, s.prompt, { ...(s.ttlMs ? { ttlMs: s.ttlMs } : {}), ...(s.maxCostUsd ? { maxCostUsd: s.maxCostUsd } : {}) });
      return { id: sched.id };
    },
    goal: async (id, s) => {
      await chatGoalStore.propose(id, s.objective, { ...(s.criteria ? { criteria: s.criteria } : {}), ...(s.budget ? { budget: s.budget } : {}) });
      await chatGoalStore.transition(id, "accept");
    },
    stopLoop: (id, schedId) => chatGoalStore.removeSchedule(id, schedId),
    cancelGoal: async (id) => void (await chatGoalStore.transition(id, "cancel")),
  },
};
