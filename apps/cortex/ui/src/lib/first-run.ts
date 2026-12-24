/**
 * Pure gating and step definitions for Cortex's first-run Onboarding walkthrough
 * and version-bumped "What's New" modal.
 *
 * Invariant: never stack both modals. Brand-new users (`!seenOnboarding`) see
 * onboarding only; returning users on a newer version see What's New only.
 */
import type { IconName } from "./icons.js";
import type { TourSide } from "./tour-position.js";

export type FirstRunModalKind = "onboarding" | "whats-new" | null;

export interface OnboardingStep {
  readonly id: string;
  readonly selector?: string;
  readonly placement?: TourSide;
  readonly icon: IconName;
  readonly eyebrow: string;
  readonly title: string;
  readonly body: string;
  readonly highlights: readonly string[];
}

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  {
    id: "activity-rail",
    selector: '[data-tour="activity-rail"]',
    placement: "right",
    icon: "beacon",
    eyebrow: "Step 1 of 6",
    title: "Welcome to Cortex",
    body: "Build on a transparent harness you control — one that adapts to every task.",
    highlights: [
      "Explicit configuration over hidden magic",
      "Real-time events, traces, and receipts on local SQLite",
      "Switch modes anytime from the Activity Rail",
    ],
  },
  {
    id: "search-bar",
    selector: '[data-tour="search-bar"]',
    placement: "bottom",
    icon: "search",
    eyebrow: "Step 2 of 6",
    title: "Quick Jump (Ctrl+K)",
    body: "Search sessions, runs, autonomics, or replay this tour anytime.",
    highlights: [
      "Jump directly to any route, Lab tab, or recent run",
      "Copy .withCortex() snippets or toggle theme",
      "Run Replay onboarding or What's new whenever you need it",
    ],
  },
  {
    id: "nav-chat",
    selector: '[data-tour="nav-chat"]',
    placement: "right",
    icon: "chat",
    eyebrow: "Step 3 of 6",
    title: "Chat & Tool Posture",
    body: "Instant New Chat with auto / read-only / explicit posture, lazy MCP loading, and fail-closed gates.",
    highlights: [
      "Compact progressive disclosure with discover-tools",
      "Policy and approval gates before sensitive actions",
      "Adjust model, strategy, workspace, or tools anytime",
    ],
  },
  {
    id: "nav-autonomics",
    selector: '[data-tour="nav-autonomics"]',
    placement: "right",
    icon: "daemon",
    eyebrow: "Step 4 of 6",
    title: "Autonomics & BotHome",
    body: "Persistent triggered agents, schedules, and DecisionGate approvals.",
    highlights: [
      "Durable work items and stimuli tracked in Inbox",
      "DecisionGates route choices back with full context",
      "Inline Approve / Deny prompts without losing run state",
    ],
  },
  {
    id: "inspector-toggle",
    selector: '[data-tour="inspector-toggle"]',
    placement: "bottom",
    icon: "trace",
    eyebrow: "Step 5 of 6",
    title: "Unified Inspector",
    body: "Inspect Context, Steps, Trace, Receipt, Ledger, and Why it ended (rax diagnose).",
    highlights: [
      "Single right-side panel across runs and chat turns",
      "Exact token, cost, and iteration units",
      "Replayable records for every decision",
    ],
  },
  {
    id: "nav-settings",
    selector: '[data-tour="nav-settings"]',
    placement: "right",
    icon: "settings",
    eyebrow: "Step 6 of 6",
    title: "Settings & Full Parity",
    body: "Ask Chat to manage Runs, Inbox, MCP, Lab, or Settings directly on the same shared backend.",
    highlights: [
      "Live updates stream back via cortex.resource.changed",
      "Secrets stay isolated and never leak to preferences",
      "Re-open this tour anytime from Settings → About or Ctrl+K",
    ],
  },
];

/** Trim a version string and strip an optional leading `v`. Returns null when empty. */
export function normalizeVersion(version: string | null | undefined): string | null {
  if (typeof version !== "string") return null;
  const trimmed = version.trim().replace(/^v/i, "");
  return trimmed ? trimmed : null;
}

/** The preference state the first-run decision reads. */
export interface FirstRunInput {
  readonly seenOnboarding: boolean;
  readonly lastSeenVersion: string | null;
  readonly currentVersion: string | null;
  readonly hydrated: boolean;
}

/**
 * Decide which modal (if any) should open automatically on entry. Never stacks both.
 *
 * What's new opens only for a desk that has a recorded version older than the running one. A desk
 * that finished onboarding but never recorded a version (onboarding completed while the version
 * was unknown, or preferences seeded without it) has no "since" to report, so it opens nothing and
 * {@link firstRunBaselinePatch} records the running version instead; otherwise the modal would
 * reopen on every load until someone dismissed it.
 */
export function resolveFirstRunModal(input: FirstRunInput): FirstRunModalKind {
  if (!input.hydrated) return null;
  if (!input.seenOnboarding) return "onboarding";
  const current = normalizeVersion(input.currentVersion);
  if (!current) return null;
  const last = normalizeVersion(input.lastSeenVersion);
  if (last === null) return null;
  if (last !== current) return "whats-new";
  return null;
}

/**
 * Preference patch that records the running version for a desk that finished onboarding without one,
 * or null when nothing needs recording. Pairs with {@link resolveFirstRunModal}.
 */
export function firstRunBaselinePatch(input: FirstRunInput): { readonly lastSeenVersion: string } | null {
  if (!input.hydrated || !input.seenOnboarding) return null;
  const current = normalizeVersion(input.currentVersion);
  if (!current || normalizeVersion(input.lastSeenVersion) !== null) return null;
  return { lastSeenVersion: current };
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
