/**
 * The tool surface a Cortex tool posture offers: one lean coding core for Auto and
 * Answer-for-me, and the read tools plus the read-only shell for Read-only.
 *
 * The core pinned on iteration 0 is the classified host shell (`shell-execute`, whose `effectOf`
 * classifies each command as read, write, destructive or unknown), the workspace file tools, web
 * search and the Cortex tool. Safe read-only optional built-ins (`crypto-price`, `http-get`) stay
 * out of `focusedTools` (zero iteration-0 wire schema cost) while remaining permitted in
 * `mergedTools` so `discover-tools` can load them on demand. `code-execute` stays excluded unless
 * explicitly enabled. Sub-agent tools (`spawn-agent`, `manage-agents`) join through the
 * `dynamicSubAgents` config and the Cortex tool through `extraTools`, so neither is listed here.
 */
import type { ModelTier } from "@reactive-agents/reasoning";
import type { ToolPosture } from "./tool-posture.js";

/** Name of the host shell tool. */
export const SHELL_TOOL_NAME = "shell-execute";

/** Built-in tools the lean core keeps visible on long-horizon runs (the shell is added by name, it is not a catalog entry). */
export const LEAN_CORE_BUILTINS: ReadonlySet<string> = new Set([
  "file-read",
  "file-edit",
  "file-write",
  "grep",
  "list-directory",
  "web-search",
]);

/**
 * Minimal Turn-0 upfront built-ins for short-horizon `auto` / `answer-for-me` posture.
 * Paired with `shell-execute` (4 upfront domain tools), this keeps Turn 0 strictly `<= 10`
 * tools on standard runs (even when `activate-skill` and `load_mcp_server` are present) and
 * `<= 11` tools when sub-agent delegation tools (`spawn-agent`/`spawn-agents`/`manage-agents`)
 * are enabled. Secondary built-ins (`file-edit`, `grep`, `web-search`) stay permitted in
 * `allowedTools` and discoverable via `discover-tools` (and listed in Pre-Act Orientation).
 */
export const SHORT_HORIZON_FOCUSED_BUILTINS: ReadonlySet<string> = new Set([
  "file-read",
  "file-write",
  "list-directory",
]);

/**
 * Minimal Turn-0 upfront built-ins for short-horizon `read-only` posture.
 * Paired with the read-only `shell-execute` (4 upfront domain tools), this keeps Turn 0
 * strictly `<= 10` tools while deferring secondary read-only built-ins (`crypto-price`,
 * `http-get`, `web-search`) behind `discover-tools` (still permitted in `mergedTools`).
 */
export const SHORT_HORIZON_READ_ONLY_FOCUSED_BUILTINS: ReadonlySet<string> = new Set([
  "file-read",
  "list-directory",
  "grep",
]);

/**
 * Safe read-only optional built-ins permitted in `mergedTools` under Auto and Answer-for-me so
 * `discover-tools` can load them on demand, without pinning them in `focusedTools` on iteration 0.
 */
export const LAZY_DISCOVERABLE_BUILTINS: ReadonlySet<string> = new Set([
  "crypto-price",
  "http-get",
]);

const URL_INTENT_RE = /https?:\/\/\S+/i;
const HTTP_FETCH_INTENT_RE =
  /\b(?:http-get|curl|fetch\s+(?:from\s+)?(?:the\s+)?(?:url|api|endpoint|webpage|web\s+page|json|http)|(?:call|query|hit|get)\s+(?:the\s+)?(?:api|endpoint|url|http\s+endpoint)|(?:rest|http)\s+(?:api|endpoint|request))\b/i;

/**
 * True when a user prompt contains an HTTP(S) URL or clear HTTP/API fetch intent,
 * promoting `http-get` onto the Turn-0 active tool surface while keeping Turn 0 lean.
 */
export function promptHasHttpFetchIntent(prompt: string | undefined): boolean {
  if (!prompt) return false;
  return URL_INTENT_RE.test(prompt) || HTTP_FETCH_INTENT_RE.test(prompt);
}

/**
 * Non-essential heavy/orchestration tools deferred off Turn 0 in default short-horizon
 * `auto` / `answer-for-me` posture so Turn 0 stays at <= 11 active tools. They remain
 * permitted in `allowedTools` and discoverable via `discover-tools`, and are included up
 * front when explicitly requested (`longHorizon`, explicit `withTools`/tool selection,
 * bot delegation config, or Plan mode).
 */
export const DEFERRED_AUTO_TURN0_TOOLS: ReadonlySet<string> = new Set([
  "todo",
  "manage-processes",
  "spawn-agent",
  "spawn-agents",
  "manage-agents",
  "request_user_input",
]);

/** True when an agent/session config explicitly requests long-horizon execution. */
export function isLongHorizonConfig(
  agentConfig: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!agentConfig) return false;
  if (agentConfig.horizonProfile === "long" || agentConfig.longHorizon === true) return true;
  const raw = agentConfig.rawConfig;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    if (r.horizonProfile === "long" || r.longHorizon === true) return true;
  }
  return false;
}

/**
 * True when an agent/session config explicitly requests sub-agent delegation
 * (orchestrator role, configured `agentTools`, explicit `dynamicSubAgents.enabled`,
 * or explicit delegation tool names in `tools`).
 */
export function hasExplicitDelegationConfig(
  agentConfig: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!agentConfig) return false;
  if (agentConfig.botRole === "orchestrator" || agentConfig.role === "orchestrator") return true;
  if (Array.isArray(agentConfig.agentTools) && agentConfig.agentTools.length > 0) return true;
  const dsa = agentConfig.dynamicSubAgents;
  if (
    dsa === true ||
    (dsa && typeof dsa === "object" && !Array.isArray(dsa) && (dsa as { enabled?: unknown }).enabled === true)
  ) {
    return true;
  }
  if (
    Array.isArray(agentConfig.tools) &&
    agentConfig.tools.some((t) => t === "spawn-agent" || t === "spawn-agents" || t === "manage-agents")
  ) {
    return true;
  }
  return false;
}

/** Whether the posture offers the lean coding core (Auto and Answer-for-me). */
export const usesLeanCore = (posture: ToolPosture): boolean => posture === "auto" || posture === "answer-for-me";

/**
 * Whether a posture surfaces its tools from iteration 0. The lean core and the Read-only set are
 * small, so all of them are shown instead of hiding the shell behind `discover-tools`.
 */
export const surfacesToolsUpFront = (posture: ToolPosture): boolean => usesLeanCore(posture) || posture === "read-only";

/**
 * Whether a built-in catalog entry is permitted on the posture's surface (`mergedTools`). The lean
 * core keeps its upfront built-ins plus safe read-only lazy-discoverable built-ins (dropping
 * `code-execute`); every other posture keeps the whole catalog (Read-only is then cut to read
 * effects).
 */
export const builtinOnSurface = (posture: ToolPosture, name: string): boolean =>
  !usesLeanCore(posture) || LEAN_CORE_BUILTINS.has(name) || LAZY_DISCOVERABLE_BUILTINS.has(name);

/**
 * Whether a built-in catalog entry is pinned in `focusedTools` from iteration 0. Under the lean
 * core, short-horizon runs pin `SHORT_HORIZON_FOCUSED_BUILTINS` (4 domain tools with the shell)
 * so Turn 0 stays `<= 10` (standard) and `<= 11` (with sub-agents); long-horizon runs pin
 * `LEAN_CORE_BUILTINS`. Under `read-only`, short-horizon runs pin
 * `SHORT_HORIZON_READ_ONLY_FOCUSED_BUILTINS` (`file-read`, `list-directory`, `grep` + read-only
 * `shell-execute`), deferring secondary read built-ins (`crypto-price`, `http-get`, `web-search`)
 * behind `discover-tools`; long-horizon `read-only` pins all read built-ins.
 */
export const builtinFocusedUpFront = (
  posture: ToolPosture,
  name: string,
  opts?: { readonly longHorizon?: boolean; readonly prompt?: string | undefined },
): boolean => {
  if (!surfacesToolsUpFront(posture)) return false;
  if (name === "http-get" && promptHasHttpFetchIntent(opts?.prompt)) {
    return true;
  }
  if (usesLeanCore(posture)) {
    return opts?.longHorizon === true
      ? LEAN_CORE_BUILTINS.has(name)
      : SHORT_HORIZON_FOCUSED_BUILTINS.has(name);
  }
  if (posture === "read-only") {
    return opts?.longHorizon === true || SHORT_HORIZON_READ_ONLY_FOCUSED_BUILTINS.has(name);
  }
  return true;
};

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

/** Default Turn-0 `tools.schemaBudget` (wire tokens) for `auto` / `answer-for-me` on local models. */
export const AUTO_POSTURE_SCHEMA_BUDGET_LOCAL = 5600;

/** Default Turn-0 `tools.schemaBudget` (wire tokens) for `auto` / `answer-for-me` on mid/large/frontier models. */
export const AUTO_POSTURE_SCHEMA_BUDGET_CLOUD = 6000;

/**
 * Tier-calibrated default `tools.schemaBudget` for `auto` and `answer-for-me` postures
 * when the user has not set an explicit `rawConfig.tools.schemaBudget`.
 *
 * Covers the 16-tool lean coding core + `cortex` + sub-agent delegation (~4,734 tokens)
 * with headroom for `manage-processes`, `load_mcp_server`, and `todo` so Turn 0 runs with
 * zero schema budget overrun while keeping local-tier models tighter than cloud tiers.
 */
export function defaultPostureSchemaBudget(
  posture: ToolPosture | undefined,
  tier: ModelTier,
): number | undefined {
  if (posture === undefined || !usesLeanCore(posture)) return undefined;
  return tier === "local" ? AUTO_POSTURE_SCHEMA_BUDGET_LOCAL : AUTO_POSTURE_SCHEMA_BUDGET_CLOUD;
}
