/**
 * Pure navigation definitions and persistence helpers for the collapsible
 * far-left Activity Rail (`ActivityRail.svelte`).
 */
import type { IconName } from "./icons.js";

/** `localStorage` key storing whether the Activity Rail is expanded (`"1"`) or collapsed (`"0"`). */
export const ACTIVITY_RAIL_EXPANDED_KEY = "cortex.activity-rail.expanded";

/** Label for the persistent-bot tab (from the autonomic nervous system). */
export const AUTONOMICS_LABEL = "Autonomics";
export const AUTONOMIC_SINGULAR = "Autonomic";

export interface ActivityRailItem {
  readonly id: "chat" | "autonomics" | "runs" | "lab" | "evals" | "beacon" | "settings";
  readonly label: string;
  readonly href: string;
  readonly icon: IconName;
}

/** Primary workbench modes shown in the upper Activity Rail. */
export const ACTIVITY_RAIL_ITEMS: readonly ActivityRailItem[] = [
  { id: "chat", label: "Chat", href: "/chat", icon: "chat" },
  { id: "autonomics", label: AUTONOMICS_LABEL, href: "/autonomics", icon: "daemon" },
  { id: "runs", label: "Runs", href: "/runs", icon: "runs" },
  { id: "lab", label: "Lab", href: "/lab", icon: "lab" },
  { id: "evals", label: "Evals", href: "/evals", icon: "checklist" },
  { id: "beacon", label: "Beacon", href: "/", icon: "beacon" },
];

/** Settings link pinned to the bottom of the Activity Rail. */
export const ACTIVITY_RAIL_SETTINGS: ActivityRailItem = {
  id: "settings",
  label: "Settings",
  href: "/settings",
  icon: "settings",
};

/** Whether an Activity Rail destination matches the current pathname. */
export function isActivityItemActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  if (href === "/runs") return pathname.startsWith("/runs") || pathname.startsWith("/run/");
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Whether the route shows a dedicated left sidebar inside `WorkbenchShell`. */
export function hasLeftSidebar(pathname: string): boolean {
  return pathname.startsWith("/chat") || pathname.startsWith("/autonomics");
}

/** Human-readable section name for the TopBar breadcrumb. */
export function routeSectionLabel(pathname: string): string {
  if (pathname === "/") return "Beacon";
  if (pathname.startsWith("/chat")) return "Chat";
  if (pathname.startsWith("/autonomics")) return AUTONOMICS_LABEL;
  if (pathname.startsWith("/runs") || pathname.startsWith("/run/")) return "Runs";
  if (pathname.startsWith("/lab")) return "Lab";
  if (pathname.startsWith("/evals")) return "Evals";
  if (pathname.startsWith("/inbox")) return "Inbox";
  if (pathname.startsWith("/settings")) return "Settings";
  if (pathname.startsWith("/models")) return "Models";
  return "";
}

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;

function defaultStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Read the persisted Activity Rail expanded state (defaults to collapsed `false`). */
export function readActivityRailExpanded(storage: StorageReader | null = defaultStorage()): boolean {
  try {
    return storage?.getItem(ACTIVITY_RAIL_EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Persist the Activity Rail expanded state without throwing in restricted environments. */
export function writeActivityRailExpanded(
  expanded: boolean,
  storage: StorageWriter | null = defaultStorage(),
): void {
  try {
    storage?.setItem(ACTIVITY_RAIL_EXPANDED_KEY, expanded ? "1" : "0");
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

/** Flip the Activity Rail expanded state, persist it, and return the next value. */
export function toggleActivityRailExpanded(
  current: boolean,
  storage: StorageWriter | null = defaultStorage(),
): boolean {
  const next = !current;
  writeActivityRailExpanded(next, storage);
  return next;
}
