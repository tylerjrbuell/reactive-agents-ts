/**
 * Pure gating and step definitions for Cortex's first-run Onboarding walkthrough
 * and version-bumped "What's New" modal.
 *
 * Invariant: never stack both modals. Brand-new users (`!seenOnboarding`) see
 * onboarding only; returning users on a newer version see What's New only.
 */
import type { IconName } from "./icons.js";

export type FirstRunModalKind = "onboarding" | "whats-new" | null;

export interface OnboardingStep {
  readonly id: string;
  readonly icon: IconName;
  readonly eyebrow: string;
  readonly title: string;
  readonly body: string;
  readonly highlights: readonly string[];
}

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: "welcome",
    icon: "beacon",
    eyebrow: "Step 1 of 5",
    title: "Welcome to Cortex",
    body: "Build on a transparent harness you control — one that adapts to every task. Cortex is your local desk for launching, inspecting, and steering Reactive Agents.",
    highlights: [
      "Explicit configuration over hidden magic",
      "Real-time events, traces, and receipts on local SQLite",
      "Works with local (Ollama) and cloud providers",
    ],
  },
  {
    id: "posture",
    icon: "lock",
    eyebrow: "Step 2 of 5",
    title: "Chat & Tool Posture",
    body: "Jump straight into an instant New Chat and dial in the right posture for the task: auto, read-only, or explicit.",
    highlights: [
      "Compact progressive disclosure with discover-tools + lazy MCP loading",
      "Fail-closed policy and approval gates before sensitive actions",
      "Open Configure anytime to adjust model, strategy, workspace, or tools",
    ],
  },
  {
    id: "autonomics",
    icon: "daemon",
    eyebrow: "Step 3 of 5",
    title: "Autonomics & BotHome",
    body: "Run persistent scheduled and triggered agents that work in the background and pause cleanly whenever human judgment is required.",
    highlights: [
      "Durable work items and stimuli tracked in Inbox",
      "DecisionGates route choices back to you with full context",
      "Inline Approve / Deny prompts without losing run state",
    ],
  },
  {
    id: "inspector",
    icon: "trace",
    eyebrow: "Step 4 of 5",
    title: "Unified Inspector & Receipts",
    body: "Every run and chat turn opens inside a single right-side Inspector so you can verify what actually happened — not just the final answer.",
    highlights: [
      "Context, Steps, Trace, Receipt, and Ledger in one place",
      "Why it ended diagnostic summary powered by rax diagnose",
      "Replayable records with exact token, cost, and iteration units",
    ],
  },
  {
    id: "parity",
    icon: "agents",
    eyebrow: "Step 5 of 5",
    title: "Full UI ↔ Chat Parity",
    body: "Ask Chat to manage Runs, Inbox, MCP, Lab, or Settings directly. Chat and the UI call the exact same shared backend services.",
    highlights: [
      "Live updates stream back to every view via cortex.resource.changed",
      "Non-secret preferences sync cleanly; secrets stay isolated and never leak",
      "Re-open this tour or What's New anytime from Settings → About or Ctrl+K",
    ],
  },
];

/** Trim a version string and strip an optional leading `v`. Returns null when empty. */
export function normalizeVersion(version: string | null | undefined): string | null {
  if (typeof version !== "string") return null;
  const trimmed = version.trim().replace(/^v/i, "");
  return trimmed ? trimmed : null;
}

/** Decide which modal (if any) should open automatically on entry. Never stacks both. */
export function resolveFirstRunModal(input: {
  readonly seenOnboarding: boolean;
  readonly lastSeenVersion: string | null;
  readonly currentVersion: string | null;
  readonly hydrated: boolean;
}): FirstRunModalKind {
  if (!input.hydrated) return null;
  if (!input.seenOnboarding) return "onboarding";
  const current = normalizeVersion(input.currentVersion);
  if (!current) return null;
  if (normalizeVersion(input.lastSeenVersion) !== current) return "whats-new";
  return null;
}

/** Preference patch persisted when completing or skipping onboarding. */
export function onboardingCompletePatch(currentVersion: string | null): {
  readonly seenOnboarding: true;
  readonly lastSeenVersion: string | null;
} {
  return {
    seenOnboarding: true,
    lastSeenVersion: normalizeVersion(currentVersion),
  };
}

/** Preference patch persisted when dismissing the What's New modal. */
export function whatsNewDismissPatch(currentVersion: string | null): {
  readonly lastSeenVersion: string | null;
} {
  return {
    lastSeenVersion: normalizeVersion(currentVersion),
  };
}

/** Clamp an onboarding step index within `[0, total - 1]`. */
export function clampOnboardingStep(step: number, total: number = ONBOARDING_STEPS.length): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(total - 1, Math.trunc(step)));
}
