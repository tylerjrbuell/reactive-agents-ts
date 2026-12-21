/**
 * Pure route-shell state machine for `WorkbenchShell.svelte`.
 *
 * Enforces two load-bearing invariants across every route transition:
 * 1. **Single Right-Pane Invariant**: at most ONE right-hand pane (`visibleCount <= 1`)
 *    can ever be rendered at the same time. Routes that host their own unified
 *    right-side `ChatTraceDrawerHost` (`/chat`, and `/autonomics?agentId=...`)
 *    always suppress the outer shell `ChatLedgerInspector` even while child
 *    panes are loading or transitioning.
 * 2. **Left-Sidebar Route Synchronization**: the left sidebar kind is derived
 *    purely from the active pathname (`/chat` -> `"chat"`, `/autonomics` ->
 *    `"autonomics"`, every other route -> `"none"`).
 */

/** Which route-scoped left sidebar `WorkbenchShell` renders. */
export type LeftSidebarKind = "chat" | "autonomics" | "none";

/** Inputs to the single right-pane visibility state machine. */
export interface RightPaneVisibilityInput {
  /** Active SvelteKit pathname (e.g. `"/chat"`, `"/autonomics"`, `"/runs"`). */
  readonly pathname: string;
  /** Active query string (e.g. `"?agentId=crypto-bot"` or `""`). */
  readonly search?: string;
  /** Global right-pane toggle (`$botInboxStore.inspectorOpen`). */
  readonly inspectorOpen: boolean;
  /** Number of mounted `ChatTraceDrawerHost` instances. */
  readonly unifiedHostCount: number;
}

/** Resolved right-pane visibility with a guaranteed `visibleCount <= 1`. */
export interface RightPaneVisibility {
  readonly showShellLedger: boolean;
  readonly showUnifiedChatInspector: boolean;
  readonly visibleCount: 0 | 1;
}

function readAgentIdParam(search: string | URLSearchParams | undefined): string | null {
  if (!search) return null;
  if (typeof search === "string") {
    const trimmed = search.startsWith("?") ? search.slice(1) : search;
    if (!trimmed) return null;
    const val = new URLSearchParams(trimmed).get("agentId")?.trim();
    return val ? val : null;
  }
  const val = search.get("agentId")?.trim();
  return val ? val : null;
}

/**
 * Determine which left sidebar belongs to `pathname`.
 * Pure: switching between `/autonomics`, `/chat`, `/runs`, `/evals`, `/lab`,
 * `/settings`, and `/` always yields the exact matching sidebar kind.
 */
export function resolveLeftSidebarKind(pathname: string): LeftSidebarKind {
  if (pathname.startsWith("/chat")) return "chat";
  if (pathname.startsWith("/autonomics")) return "autonomics";
  return "none";
}

/**
 * Whether the active route owns its own unified right-side Inspector/Bot pane
 * (`ChatTraceDrawerHost`), so the outer shell must never mount a competing
 * `ChatLedgerInspector`.
 */
export function routeHasUnifiedRightPane(
  pathname: string,
  search?: string | URLSearchParams,
): boolean {
  if (pathname.startsWith("/chat")) return true;
  if (pathname.startsWith("/autonomics") && readAgentIdParam(search) !== null) return true;
  return false;
}

/**
 * Resolve which right-hand pane (if any) may render. Mathematically guarantees
 * `visibleCount <= 1` for every possible combination of route, toggle, and
 * mount lifecycle timing.
 */
export function resolveRightPaneVisibility(
  input: RightPaneVisibilityInput,
): RightPaneVisibility {
  if (!input.inspectorOpen) {
    return {
      showShellLedger: false,
      showUnifiedChatInspector: false,
      visibleCount: 0,
    };
  }
  if (input.unifiedHostCount > 0) {
    return {
      showShellLedger: false,
      showUnifiedChatInspector: true,
      visibleCount: 1,
    };
  }
  if (routeHasUnifiedRightPane(input.pathname, input.search)) {
    return {
      showShellLedger: false,
      showUnifiedChatInspector: false,
      visibleCount: 0,
    };
  }
  return {
    showShellLedger: true,
    showUnifiedChatInspector: false,
    visibleCount: 1,
  };
}

/**
 * Whether stale Bot Workspace right-pane context (`botWorkspaceInspectorContext`)
 * must be cleared for the active route so `/chat` never renders Bot tabs.
 */
export function shouldClearBotInspectorContext(
  pathname: string,
  search?: string | URLSearchParams,
): boolean {
  if (!pathname.startsWith("/autonomics")) return true;
  return readAgentIdParam(search) === null;
}
