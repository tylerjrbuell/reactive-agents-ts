/**
 * The tool surface a Cortex tool posture permits: one lean coding core for Auto and
 * Answer-for-me, and the read tools plus the read-only shell for Read-only.
 *
 * The kernel shows every permitted non-MCP tool from iteration 0, so permitted means visible:
 * a tool belongs here only when it earns its schema on every call. The lean core is the classified
 * host shell (`shell-execute`, whose `effectOf` classifies each command as read, write, destructive
 * or unknown), the workspace file tools and web search. {@link OPT_IN_TOOLS} join when the session
 * or bot picks them. The Cortex tool joins through `extraTools`, so it is not listed here; whether a
 * chat gets it is {@link wantsCortexTool}.
 */
import type { ModelTier } from "@reactive-agents/reasoning";
import { CORTEX_TOOL_NAME } from "../ops/types.js";
import type { ToolPosture } from "./tool-posture.js";

/** Name of the host shell tool. */
export const SHELL_TOOL_NAME = "shell-execute";

/** Built-in tools of the lean core (the shell is added by name, it is not a catalog entry). */
export const LEAN_CORE_BUILTINS: ReadonlySet<string> = new Set([
  "file-read",
  "file-edit",
  "file-write",
  "grep",
  "list-directory",
  "web-search",
]);

/** Tools the lean core leaves out unless the config names them in `tools` or `focusedTools`. */
export const OPT_IN_TOOLS: ReadonlySet<string> = new Set([
  "http-get",
  "crypto-price",
  "spawn-agent",
  "request_user_input",
]);

/** A plain object's own fields, or `{}` for anything else (stored configs are untrusted JSON). */
const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The {@link OPT_IN_TOOLS} a config names in `tools` or in an explicit `rawConfig.tools.focusedTools`. */
export function pickedOptInTools(agentConfig: Readonly<Record<string, unknown>>): string[] {
  const focused = fieldsOf(fieldsOf(agentConfig.rawConfig).tools).focusedTools;
  const picked = [agentConfig.tools, focused].flatMap((list): unknown[] => (Array.isArray(list) ? list : []));
  return [...OPT_IN_TOOLS].filter((name) => picked.includes(name));
}

/** True when an agent/session config explicitly requests long-horizon execution. */
export function isLongHorizonConfig(
  agentConfig: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!agentConfig) return false;
  return [agentConfig, fieldsOf(agentConfig.rawConfig)].some(
    (c) => c.horizonProfile === "long" || c.longHorizon === true,
  );
}

/** Sub-agent delegation as the config states it: `undefined` when it leaves the choice to the posture. */
export function configuredDelegation(agentConfig: Readonly<Record<string, unknown>>): boolean | undefined {
  const dsa = agentConfig.dynamicSubAgents;
  const enabled = typeof dsa === "boolean" ? dsa : fieldsOf(dsa).enabled;
  if (typeof enabled === "boolean") return enabled;
  return agentConfig.botRole === "orchestrator" || agentConfig.role === "orchestrator" ? true : undefined;
}

/** Whether the posture offers the lean coding core (Auto and Answer-for-me). */
export const usesLeanCore = (posture: ToolPosture): boolean => posture === "auto" || posture === "answer-for-me";

/**
 * Whether a built-in catalog entry is permitted on the posture's surface. The lean core keeps
 * {@link LEAN_CORE_BUILTINS}; every other posture keeps the whole catalog (Read-only is then cut to
 * read effects).
 */
export const builtinOnSurface = (posture: ToolPosture, name: string): boolean =>
  !usesLeanCore(posture) || LEAN_CORE_BUILTINS.has(name);

/** Whether the posture registers the host shell on its surface. */
export const offersShell = (posture: ToolPosture): boolean => usesLeanCore(posture) || posture === "read-only";

/** Whether the shell the posture registers is the read-only preset (`readOnlyShellConfig`). */
export const shellIsReadOnly = (posture: ToolPosture): boolean => posture === "read-only";

/**
 * Whether a chat asks for the single `cortex` management tool (it joins through `extraTools` when
 * the host has `CortexOpDeps`, see `shouldAttachCortexTool`). Agent control (Forge), any Bot Home
 * Chat (its comms protocol names `cortex` ops), a `/skill cortex` pin and a `tools` entry naming
 * `cortex` always ask for it. A plain chat in Auto or Answer for me (the lean core) does not: the
 * ~60-op tool crowded its first model call and pulled models off `spawn-agents`, and a sub-agent
 * the chat spawns inherits the chat's tools, so the child goes without it too. Explicit asks only
 * through `tools`; every other posture keeps it (Read-only gets the read-only ops).
 */
export function wantsCortexTool(opts: {
  readonly posture: ToolPosture;
  readonly agentControl: boolean;
  readonly botHome: boolean;
  readonly hasCortexPin: boolean;
  readonly agentConfig?: Readonly<Record<string, unknown>> | undefined;
}): boolean {
  if (opts.agentControl || opts.botHome || opts.hasCortexPin) return true;
  if (opts.posture !== "explicit" && !usesLeanCore(opts.posture)) return true;
  const tools = opts.agentConfig?.tools;
  return Array.isArray(tools) && tools.includes(CORTEX_TOOL_NAME);
}

/**
 * Whether the posture's shell skips the static program allow-list (`allowlistMode: "classifier"`):
 * the lean core's shell reaches `classifyShellCommand` and the `ToolPolicyGate` for any program
 * (`bun`, `python3`, `rax`), which allow, pause for approval or deny it. Every other posture keeps
 * the strict allow-list (Read-only also forces it).
 */
export const shellUsesClassifier = (posture: ToolPosture | undefined): boolean =>
  posture !== undefined && usesLeanCore(posture);

/** Default Turn-0 `tools.schemaBudget` (wire tokens) for `auto` / `answer-for-me` on local models. */
export const AUTO_POSTURE_SCHEMA_BUDGET_LOCAL = 5600;

/** Default Turn-0 `tools.schemaBudget` (wire tokens) for `auto` / `answer-for-me` on mid/large/frontier models. */
export const AUTO_POSTURE_SCHEMA_BUDGET_CLOUD = 6000;

/**
 * Tier-calibrated default `tools.schemaBudget` for `auto` and `answer-for-me` postures
 * when the user has not set an explicit `rawConfig.tools.schemaBudget`. The lean core always fits;
 * the headroom is for the schemas of loaded MCP servers.
 */
export function defaultPostureSchemaBudget(
  posture: ToolPosture | undefined,
  tier: ModelTier,
): number | undefined {
  if (posture === undefined || !usesLeanCore(posture)) return undefined;
  return tier === "local" ? AUTO_POSTURE_SCHEMA_BUDGET_LOCAL : AUTO_POSTURE_SCHEMA_BUDGET_CLOUD;
}
