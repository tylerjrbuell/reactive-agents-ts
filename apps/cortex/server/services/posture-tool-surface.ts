/**
 * The tool surface a Cortex tool posture offers: one lean coding core for Auto and
 * Answer-for-me, and the read tools plus the read-only shell for Read-only.
 *
 * The core is the classified host shell (`shell-execute`, whose `effectOf` classifies each
 * command as read, write, destructive or unknown), the workspace file tools, web search and the
 * Cortex tool. `crypto-price` and `code-execute` are not in it: the shell and web search cover
 * them with fewer tool schemas on the wire. `http-get` is not always visible either; a desk user
 * opts in through `additionalToolNames` (the Tools picker). Sub-agent tools (`spawn-agent`,
 * `manage-agents`) join through the `dynamicSubAgents` config and the Cortex tool through
 * `extraTools`, so neither is listed here.
 */
import type { ToolPosture } from "./tool-posture.js";

/** Name of the host shell tool. */
export const SHELL_TOOL_NAME = "shell-execute";

/** Built-in tools the lean core keeps (the shell is added by name, it is not a catalog entry). */
export const LEAN_CORE_BUILTINS: ReadonlySet<string> = new Set([
  "file-read",
  "file-edit",
  "file-write",
  "grep",
  "list-directory",
  "web-search",
]);

/** Whether the posture offers the lean coding core (Auto and Answer-for-me). */
export const usesLeanCore = (posture: ToolPosture): boolean => posture === "auto" || posture === "answer-for-me";

/**
 * Whether a posture surfaces its tools from iteration 0. The lean core and the Read-only set are
 * small, so all of them are shown instead of hiding the shell behind `discover-tools`.
 */
export const surfacesToolsUpFront = (posture: ToolPosture): boolean => usesLeanCore(posture) || posture === "read-only";

/**
 * Whether a built-in catalog entry belongs on the posture's surface. Only the lean core drops
 * built-ins; every other posture keeps the whole catalog (Read-only is then cut to read effects).
 */
export const builtinOnSurface = (posture: ToolPosture, name: string): boolean =>
  !usesLeanCore(posture) || LEAN_CORE_BUILTINS.has(name);

/** Whether the posture registers the host shell on its surface. */
export const offersShell = (posture: ToolPosture): boolean => usesLeanCore(posture) || posture === "read-only";

/** Whether the shell the posture registers is the read-only preset (`readOnlyShellConfig`). */
export const shellIsReadOnly = (posture: ToolPosture): boolean => posture === "read-only";

/**
 * Whether the posture's shell skips the static program allow-list (`allowlistMode: "classifier"`):
 * the lean core's shell reaches `classifyShellCommand` and the `ToolPolicyGate` for any program
 * (`bun`, `python3`, `rax`), which allow, pause for approval or deny it. Every other posture keeps
 * the strict allow-list (Read-only also forces it).
 */
export const shellUsesClassifier = (posture: ToolPosture | undefined): boolean =>
  posture !== undefined && usesLeanCore(posture);
