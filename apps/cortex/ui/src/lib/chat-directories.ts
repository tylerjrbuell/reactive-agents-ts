/**
 * "Extra directories" for a chat: folders the session's agent may use besides its workspace
 * (`.withTools({ additionalRoots })`), the same list and the same validation as the Lab's
 * Extra directories field (`additional-roots.ts`, `AdditionalRootsField.svelte`). The list is the
 * session config's `additionalRoots`; the server builds the agent from it each turn. A chat bound
 * to a saved agent carries that agent's roots and shows them read only (detach to change them).
 * Pure: the quick bar chip, the `/directories` picker and the dialog read it.
 */
import { boundAgentOf } from "./chat-agent-binding.js";
import { rootIssues, rootsBody, rootsFrom, rootsSummary, type ExtraRoot } from "./additional-roots.js";
import type { QuickBarChip } from "./chat-quickbar-chips.js";

/** What the dialog and picker show for a session. */
export interface ChatDirectories {
  readonly roots: readonly ExtraRoot[];
  /** Name of the saved agent that owns the list; set means the list is read only here. */
  readonly boundTo?: string;
  /** `No extra directories`, `2 extra directories (1 writable)`. */
  readonly summary: string;
}

/** The directories a session config holds. */
export function chatDirectories(cfg: Readonly<Record<string, unknown>>): ChatDirectories {
  const roots = rootsFrom(cfg.additionalRoots);
  const bound = boundAgentOf(cfg);
  return { roots, ...(bound ? { boundTo: bound.name } : {}), summary: rootsSummary(roots) };
}

/**
 * The config patch that sets the list. An empty list is sent as `[]`, which the server reads as
 * "clear" (an omitted key would leave the old list in place).
 */
export const directoriesPatch = (roots: readonly ExtraRoot[]): Record<string, unknown> => ({ additionalRoots: rootsBody(roots) ?? [] });

/** True when the list can be saved: every entry passes the Lab's checks (absolute or `~/`, no repeats, none empty). */
export const directoriesSaveable = (roots: readonly ExtraRoot[]): boolean => rootIssues(roots).length === 0;

/** The quick bar chip, shown only once a directory is granted (the `/directories` command opens the list either way). */
export function directoriesChip(cfg: Readonly<Record<string, unknown>>): QuickBarChip | undefined {
  const { roots, summary, boundTo } = chatDirectories(cfg);
  if (roots.length === 0) return undefined;
  return {
    text: summary.replace(" extra", ""),
    icon: "folder",
    cmd: "/directories ",
    title: boundTo ? `${summary}, set by ${boundTo}` : `${summary}. Click to change`,
    on: true,
  };
}
