/**
 * Typed, verifiable release highlights shown in the "What's New" modal.
 * Every item must reflect shipped, inspectable Cortex behavior (honest-claims law).
 */

export type WhatsNewKind = "new" | "improved" | "fixed";

export interface WhatsNewEntry {
  readonly kind: WhatsNewKind;
  readonly title: string;
  readonly detail: string;
}

export interface WhatsNewRelease {
  readonly version: string;
  readonly headline: string;
  readonly entries: readonly WhatsNewEntry[];
}

export const WHATS_NEW_RELEASES: readonly WhatsNewRelease[] = [
  {
    version: "0.22.0",
    headline: "Tighter tool posture, instant chat setup, full UI ↔ Chat parity, and unified inspection.",
    entries: [
      {
        kind: "new",
        title: "3-mode Tool Posture",
        detail: "Switch between auto, read-only, and explicit posture per chat or run with fail-closed policy and approval gates.",
      },
      {
        kind: "new",
        title: "Lazy MCP loading & progressive discovery",
        detail: "MCP tools load on demand via discover-tools instead of flooding every turn's context window.",
      },
      {
        kind: "new",
        title: "Instant New Chat + Configure modal",
        detail: "Start chatting immediately from one click, then open Configure whenever you want to tune model, strategy, workspace, or tools.",
      },
      {
        kind: "new",
        title: "4 Chat desk skill packs + cortex-lab & Settings parity",
        detail: "Manage Runs, Inbox, MCP, Lab, and non-secret Settings directly from Chat using the same shared backend services.",
      },
      {
        kind: "new",
        title: "Onboarding walkthrough & What's New modal",
        detail: "First-run guided tour and version-aware release notes backed by canonical preferences, re-openable from Settings → About or Ctrl+K.",
      },
      {
        kind: "improved",
        title: "Typed cortex.resource.changed live-sync",
        detail: "WebSocket resource change events keep Settings, Runs, Inbox, and Autonomics in sync across tabs without manual refreshes.",
      },
      {
        kind: "improved",
        title: "Default maxIterations = 25",
        detail: "Runs and Chat share a higher default iteration ceiling so multi-step investigations finish cleanly without premature cutoffs.",
      },
      {
        kind: "fixed",
        title: "Unified Inspector diagnose card",
        detail: "The Why it ended (rax diagnose) card now renders reliably inside the single right-side Inspector across run views.",
      },
    ],
  },
];

function stripV(version: string | null | undefined): string | null {
  if (typeof version !== "string") return null;
  const trimmed = version.trim().replace(/^v/i, "");
  return trimmed ? trimmed : null;
}

/** Return the newest curated release notes entry. */
export function latestWhatsNew(): WhatsNewRelease {
  return WHATS_NEW_RELEASES[0]!;
}

/** Look up release notes matching `version` (optional leading `v`), falling back to the latest release. */
export function releaseForVersion(version: string | null | undefined): WhatsNewRelease {
  const normalized = stripV(version);
  if (!normalized) return latestWhatsNew();
  return WHATS_NEW_RELEASES.find((r) => stripV(r.version) === normalized) ?? latestWhatsNew();
}
