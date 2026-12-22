/**
 * Pure composer mode & routing helper for Item 221 Slice B:
 * - Live user steering while background agents or background processes run
 *   (consistent across regular Cortex Chat and Autonomic Home Chat).
 * - Worker drill-in chat routing: steer running subagents live, or continue
 *   finished subagents with preserved conversation/tool context.
 */
import type { BotWorkerStatus } from "./bot-workers.js";

/** Active worker context passed into `ChatPanel` when drilling into a subagent worker. */
export interface ChatWorkerContext {
  readonly botId: string;
  readonly workerId: string;
  readonly slug: string;
  readonly name: string;
  readonly status: BotWorkerStatus;
}

/** Calm inline composer banner describing active steering or continuation context. */
export interface ComposerContextBadge {
  readonly kind: "worker-running" | "worker-continue" | "background-active";
  readonly label: string;
  readonly detail: string;
}

/** Derived composer steering & submit routing state. */
export interface ComposerSteerMode {
  readonly showSteerButton: boolean;
  readonly steerButtonLabel: string;
  readonly placeholder: string | undefined;
  readonly placeholderRunning: string | undefined;
  readonly contextBadge: ComposerContextBadge | null;
  readonly submitAction: "steer-worker" | "continue-worker" | "queue" | "send";
}

/** Whether a worker status represents a finished/resumable subagent context. */
export function isFinishedWorkerStatus(status: BotWorkerStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

/** Count active background work (processes + running subagents/workers) for live-steer awareness. */
export function countActiveBackgroundWork(input: {
  readonly processes: readonly { readonly status: string }[];
  readonly turns: readonly { readonly subAgents?: readonly { readonly status: string }[] }[];
  readonly workers?: readonly { readonly status: string }[];
}): number {
  const procs = input.processes.filter((p) => p.status === "running").length;
  const subAgents = input.turns.flatMap((t) => t.subAgents ?? []).filter((s) => s.status === "running").length;
  const workers = (input.workers ?? []).filter((w) => w.status === "running" || w.status === "waiting").length;
  return procs + Math.max(subAgents, workers);
}

/**
 * Derive the composer's live-steer affordance, subtle context banner, placeholder,
 * and submit routing from the current turn state, active background work count,
 * and optional worker drill-in context.
 */
export function deriveComposerSteerMode(input: {
  readonly sending: boolean;
  readonly backgroundActiveCount: number;
  readonly workerContext?: ChatWorkerContext | null;
  readonly hasText: boolean;
  readonly isSlash: boolean;
}): ComposerSteerMode {
  const { sending, backgroundActiveCount, workerContext, hasText, isSlash } = input;
  const plainText = hasText && !isSlash;

  if (workerContext) {
    if (workerContext.status === "running") {
      return {
        showSteerButton: plainText,
        steerButtonLabel: "Steer subagent",
        placeholder: `Steer ${workerContext.slug}…`,
        placeholderRunning: `Steer ${workerContext.slug}…`,
        contextBadge: {
          kind: "worker-running",
          label: "Live subagent",
          detail: `Messages steer ${workerContext.slug} at its next step`,
        },
        submitAction: isSlash ? (sending ? "queue" : "send") : "steer-worker",
      };
    }

    if (isFinishedWorkerStatus(workerContext.status)) {
      return {
        showSteerButton: plainText && sending,
        steerButtonLabel: "Steer",
        placeholder: `Continue ${workerContext.slug}…`,
        placeholderRunning: "Queue a follow-up, or click Steer…",
        contextBadge: {
          kind: "worker-continue",
          label: "Continuing subagent context",
          detail: `Preserves ${workerContext.slug} history and tool results`,
        },
        submitAction: sending ? "queue" : isSlash ? "send" : "continue-worker",
      };
    }
  }

  const hasBackground = backgroundActiveCount > 0;
  return {
    showSteerButton: plainText && (sending || hasBackground),
    steerButtonLabel: "Steer",
    placeholder: hasBackground ? "Steer running work or ask a follow-up…" : undefined,
    placeholderRunning: hasBackground
      ? "Queue for next turn, or click Steer…"
      : "Queue a follow-up, or click Steer…",
    contextBadge:
      !sending && hasBackground
        ? {
            kind: "background-active",
            label:
              backgroundActiveCount === 1
                ? "1 background task running"
                : `${backgroundActiveCount} background tasks running`,
            detail: "Click Steer to redirect or Enter to send",
          }
        : null,
    submitAction: sending ? "queue" : "send",
  };
}
