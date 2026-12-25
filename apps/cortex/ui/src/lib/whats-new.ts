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
    version: "0.24.0",
    headline: "Reflex Studio, bot-to-bot teamwork, offer cards, and per-chat scratch workspaces.",
    entries: [
      {
        kind: "new",
        title: "Reflex Studio",
        detail: "Build reflexes (triggers) from composable stimulus primitives and recipes, test-fire them, and see per-reflex token and spend rollups.",
      },
      {
        kind: "new",
        title: "Orchestrator bots and teamwork patterns",
        detail: "Promote a bot to an orchestrator, choose a teamwork pattern and concurrency, and delegate to peer bots under delegation postures that can only narrow.",
      },
      {
        kind: "new",
        title: "Offer cards in chat",
        detail: "When chat proposes creating or configuring something, it shows a card you can accept or dismiss; the proposal is validated first and nothing changes until you accept.",
      },
      {
        kind: "improved",
        title: "Webhook Reflexes are signed by default",
        detail: "A webhook Reflex you create in the UI gets a signing secret, shown once, unless you name your own secret or allow unsigned requests. An unsigned or badly signed request cannot fire a Reflex that has not opted in. Existing webhooks with no secret keep accepting unsigned requests and show an Unsigned chip.",
      },
      {
        kind: "new",
        title: "Tool surface tab",
        detail: "The run Inspector shows, for the latest iteration, which tools the model could call, which it saw but could not call, and which were hidden, with the reasons. You can search by tool name or reason.",
      },
      {
        kind: "new",
        title: "Weak evidence is flagged on the answer",
        detail: "A chat answer or a desk run's Answer panel shows a flag when the run made no tool call, its evidence trail has a hole, or the verifier did not pass. It grades the whole run, not single statements, and Open receipt shows the details.",
      },
      {
        kind: "new",
        title: "Scratch workspace per unattached chat",
        detail: "Chats and desk runs that use tools with no workspace attached work in their own scratch directory instead of the working tree.",
      },
      {
        kind: "improved",
        title: "Five approval postures",
        detail: "The posture selector in Settings and across the UI offers the framework's five approval postures plus Explicit, forwarded to chats, runs and gateway agents alike.",
      },
      {
        kind: "new",
        title: "Background commands",
        detail: "Ask an agent to run a shell command in the background. It returns at once, shows in the Background processes popover, and stops when the server stops.",
      },
      {
        kind: "improved",
        title: "Clearer shell results",
        detail: "Error output has its own collapsible section, a failed command shows its exit code, and long results keep both after a reload.",
      },
      {
        kind: "improved",
        title: "Approval judge trail",
        detail: "When the judge hands a tool call to you, the run view lists its decision and reason.",
      },
      {
        kind: "fixed",
        title: "Approving a freshly loaded MCP tool",
        detail: "Approving a tool of a server loaded in the same chat turn now resumes the run instead of failing.",
      },
      {
        kind: "fixed",
        title: "Sub-agent approvals can be answered",
        detail: "Approve and Deny now reach a sub-agent that waits for you in chats, desk runs and bots, instead of answering \"not found\", and an approved shell, MCP or custom tool call runs. Stopping the run or deleting the chat also ends the wait. A sub-agent's calls also meet the same approval judge as its parent's, with the same model and timeout.",
      },
      {
        kind: "fixed",
        title: "Approval judge gets time to answer",
        detail: "The approval judge now waits up to 10 s with Ollama (3 s with other backends) before it asks you. Timeout (ms) in the Lab's Judgment section now sets this wait too.",
      },
      {
        kind: "fixed",
        title: "Saved defaults apply to new runs and chats",
        detail: "Lab, the first chat and new-chat forms open on your saved provider and model. Beacon runs, Lab runs, new chats and new Autonomics that do not choose their own use your saved provider, model and tool posture. The Settings model picker no longer picks the first listed model for you.",
      },
      {
        kind: "fixed",
        title: "Paused continued and forked runs can be answered",
        detail: "A continued or forked desk run that pauses for an approval or a question can now be answered, even when it came from a run that was still waiting.",
      },
      {
        kind: "fixed",
        title: "Flooding background commands",
        detail: "A background command that floods output no longer starves the server, and Stop still answers promptly. The kept output stays capped and marked truncated.",
      },
      {
        kind: "fixed",
        title: "Destructive actions ask first",
        detail: "Deleting a chat, eval case or saved prompt, removing a saved voice key or goal schedule, and resetting Settings now ask first.",
      },
      {
        kind: "fixed",
        title: "Edit and rerun restores run settings",
        detail: "Lab and the desk can pick a tool posture, and Edit and rerun now restores the run's recorded agent settings, including posture, workspace and MCP servers.",
      },
      {
        kind: "fixed",
        title: "Long names no longer hide actions",
        detail: "A very long agent or reflex name now wraps inside its row, so Run, Pause, Edit and Export in Lab → Agents stay reachable. The New chat dialog keeps Cancel and Create pinned.",
      },
      {
        kind: "fixed",
        title: "Isolated desks stay isolated",
        detail: "With REACTIVE_AGENTS_CORTEX_DIR set, the Autonomics and Inbox ledger reads only that desk's own runs, not other instances' agents.",
      },
    ],
  },
  {
    version: "0.23.0",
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

/**
 * True when the notes shown for `version` are that version's own. False when
 * `releaseForVersion` fell back to the latest entry (unknown, older or blank
 * version), so the modal labels the notes with their own version, never the
 * running one.
 */
export function releaseMatchesVersion(version: string | null | undefined): boolean {
  const normalized = stripV(version);
  return normalized !== null && WHATS_NEW_RELEASES.some((r) => stripV(r.version) === normalized);
}
