/**
 * Pure rules behind the chat quick bar (strategy / terminal / workspace /
 * iterations / tools chips and their slash pickers). Every function takes the
 * session's stored agent config and returns a display value or a
 * `PATCH /api/chat/sessions/:id/config` body, so the panel and tests share them.
 */
import { toggleMcpServerAttached, toggleServerTools } from "./tool-selection.js";
import { DISCLOSURE_CHOICES, disclosureLabel, normalizeDisclosure, type DisclosureChoice } from "./tool-disclosure.js";

type Cfg = Record<string, unknown>;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * Unified default per-run iteration cap across Cortex (mirrors server `CORTEX_DEFAULT_MAX_ITERATIONS`
 * in `server/services/cortex-agent-config.ts`). Explicit user values always win.
 */
export const CORTEX_DEFAULT_MAX_ITERATIONS = 25;
/** Iteration cap a tool-using chat turn runs with when the session sets none. */
export const CHAT_DEFAULT_MAX_ITERATIONS = CORTEX_DEFAULT_MAX_ITERATIONS;
export const ITERATION_PRESETS = [4, 8, 16, 25, 32, 64] as const;

/** Same rule as the server's `resolveEnableTools`: an explicit choice wins, else tools are on when anything is selected. */
export function toolsOn(cfg: Cfg): boolean {
  if (cfg.agentControl === true) return true;
  if (typeof cfg.enableTools === "boolean") return cfg.enableTools;
  return (
    strings(cfg.tools).length > 0 ||
    strings(cfg.mcpServerIds).length > 0 ||
    (Array.isArray(cfg.agentTools) && cfg.agentTools.length > 0) ||
    obj(cfg.dynamicSubAgents).enabled === true ||
    cfg.terminalTools === true ||
    (typeof cfg.additionalToolNames === "string" && cfg.additionalToolNames.trim() !== "")
  );
}

/** Every tool name the agent is offered (selection + host shell), deduped. */
export function selectedTools(cfg: Cfg): string[] {
  const names = new Set(strings(cfg.tools));
  if (cfg.terminalTools === true) names.add("shell-execute");
  return [...names];
}

/** Chip text for the current toolset: always visible, never empty. */
export function toolsetSummary(cfg: Cfg): string {
  if (!toolsOn(cfg)) return "Tools off";
  const names = selectedTools(cfg);
  const mcp = strings(cfg.mcpServerIds).length;
  if (names.length === 0 && mcp === 0) return "No tools";
  const shown = names.slice(0, 2).join(", ");
  const rest = names.length - 2;
  return [shown, rest > 0 ? `+${rest}` : "", mcp > 0 && names.length === 0 ? `${mcp} MCP` : ""].filter(Boolean).join(" ");
}

/** Toggle a whole toolset (alias members or an MCP server's tools): add all, or remove all when already all selected. */
export function toggleToolsetPatch(cfg: Cfg, members: readonly string[]): { tools: string[]; enableTools: true } {
  return { tools: toggleServerTools(strings(cfg.tools), members), enableTools: true };
}

/** How the `/tools` picker offers one framework toolset: what toggling it selects, whether it is on, and its row detail. */
export interface ToolsetChoice {
  readonly tokens: readonly string[];
  readonly active: boolean;
  readonly detail: string;
}

/**
 * A shell toolset (`git`, `workspace`: `shell-execute` limited to the programs in
 * `shellPresets`, framework `BUILTIN_SHELL_PRESETS`) is selected by its own name,
 * which the framework resolves to the scoped shell. Selecting its member
 * `shell-execute` instead would grant the full host shell. Other toolsets
 * select their member tools. A custom toolset (`custom`, `lib/custom-toolsets.ts`) is selected by
 * its own name too: the server expands it at build time, so later edits to it apply.
 * `toolNames` is the current selection.
 */
export function toolsetChoice(
  alias: string,
  members: readonly string[],
  shellPresets: Readonly<Record<string, readonly string[]>>,
  toolNames: readonly string[],
  custom?: ReadonlySet<string>,
): ToolsetChoice {
  const programs = Object.hasOwn(shellPresets, alias) ? shellPresets[alias] : undefined;
  const tokens = programs || custom?.has(alias) ? [alias] : members;
  const programDetail = programs
    ? programs.length <= 4
      ? `${programs.join(" · ")} via shell`
      : `${programs.slice(0, 4).join(" · ")} +${programs.length - 4} more via shell`
    : undefined;
  return {
    tokens,
    active: tokens.length > 0 && tokens.every((m) => toolNames.includes(m)),
    detail: programDetail ?? members.join(", "),
  };
}

/** Toggle one tool. */
export function toggleToolPatch(cfg: Cfg, name: string): { tools: string[]; enableTools: true } {
  const tools = strings(cfg.tools);
  return { tools: tools.includes(name) ? tools.filter((t) => t !== name) : [...tools, name], enableTools: true };
}

/** What the `/tools` picker already lists a row for (built-in tools, toolsets, MCP servers' tools). */
export interface ListedTools {
  readonly builtinTools: readonly { readonly name: string }[];
  readonly toolsets: Readonly<Record<string, readonly string[]>>;
  readonly mcpServers: readonly { readonly tools: readonly string[] }[];
}

/**
 * Selected tool names the `/tools` picker has no row for: a name from an old or
 * imported config (`calculator`, which the framework does not ship), a custom
 * or meta tool, or one whose MCP server is gone. Without its own row such a
 * name showed in the chip but could not be unticked. `shell-execute` is the
 * terminal's, set through `/terminal`.
 */
export function unlistedTools(cfg: Cfg, listed: ListedTools): string[] {
  const known = new Set<string>(["shell-execute"]);
  for (const t of listed.builtinTools) known.add(t.name);
  for (const alias of Object.keys(listed.toolsets)) known.add(alias);
  for (const s of listed.mcpServers) for (const t of s.tools) known.add(t);
  return strings(cfg.tools).filter((t) => !known.has(t));
}

/**
 * Toggle an MCP server. On attaches it with none of its tools named: the framework then makes
 * every tool of an attached server visible, so no per-tool allowlisting. Off detaches it and
 * drops any of its tool names (an older explicit list).
 */
export function toggleMcpServerPatch(cfg: Cfg, serverId: string, serverTools: readonly string[]): { tools: string[]; mcpServerIds: string[]; enableTools: true } {
  return { ...toggleMcpServerAttached({ tools: strings(cfg.tools), mcpServerIds: strings(cfg.mcpServerIds) }, { serverId, tools: serverTools }), enableTools: true };
}

/** Copy a saved agent's toolset (tools, MCP servers, host shell) onto the chat. */
export function presetPatch(agentConfig: Cfg): { tools: string[]; mcpServerIds: string[]; terminalTools: boolean; enableTools: true } {
  return {
    tools: strings(agentConfig.tools),
    mcpServerIds: strings(agentConfig.mcpServerIds),
    terminalTools: agentConfig.terminalTools === true,
    enableTools: true,
  };
}

export type TerminalChoice = "off" | "host" | "docker";

export function terminalChoice(cfg: Cfg): TerminalChoice {
  if (cfg.terminalTools !== true) return "off";
  return obj(cfg.terminalShellOptions).sandbox === "docker" ? "docker" : "host";
}

/** Turning the shell on also turns tools on; the other shell options are kept. */
export function terminalPatch(cfg: Cfg, choice: TerminalChoice): Record<string, unknown> {
  const opts = { ...obj(cfg.terminalShellOptions) };
  if (choice === "off") return { terminalTools: false };
  if (choice === "docker") opts.sandbox = "docker";
  else delete opts.sandbox;
  return { terminalTools: true, enableTools: true, terminalShellOptions: opts };
}

export const terminalLabel: Readonly<Record<TerminalChoice, string>> = {
  off: "Shell off",
  host: "Shell on this machine",
  docker: "Shell in Docker sandbox",
};

// The choices, labels and budget rules live in tool-disclosure.ts (shared with the Builder field).
export { DISCLOSURE_CHOICES, disclosureLabel, type DisclosureChoice };

/**
 * The session's effective choice from `rawConfig.tools.disclosure`. Legacy `index` and unknown
 * values read as Auto. Unset reads as `defaultMode` (the selected model's tier default, from the
 * server); with no model chosen yet it reads as Auto, the default on local and mid models.
 */
export function disclosureChoice(cfg: Cfg, defaultMode?: DisclosureChoice): DisclosureChoice {
  const saved = obj(obj(cfg.rawConfig).tools).disclosure;
  return saved === undefined ? (defaultMode ?? "auto") : normalizeDisclosure(saved);
}

/**
 * Set `rawConfig.tools.disclosure`, keeping every other rawConfig key. `undefined`, or the
 * model's tier default (`defaultMode`), clears it so the framework default applies and follows
 * a model change; any other pick is stored, Auto included (on a large or frontier model Auto is
 * not the default). With no known default every pick is stored. `rawConfig` is replaced whole
 * by the PATCH, so the merge happens here.
 */
export function disclosurePatch(cfg: Cfg, choice: DisclosureChoice | undefined, defaultMode?: DisclosureChoice): { rawConfig: Record<string, unknown> } {
  const raw = { ...obj(cfg.rawConfig) };
  const tools = { ...obj(raw.tools) };
  if (choice === undefined || choice === defaultMode) delete tools.disclosure;
  else tools.disclosure = choice;
  if (Object.keys(tools).length > 0) raw.tools = tools;
  else delete raw.tools;
  return { rawConfig: raw };
}

/** `tools.builtins` suggestions: the server's toolset names (`GET /api/tools/toolsets`) plus `"all"`, never a hand-copied list. */
export function builtinsSuggestions(toolsets: Readonly<Record<string, readonly string[]>>): string[] {
  return [...Object.keys(toolsets), "all"];
}

/** `/iterations 12` → 12; anything but a whole number from 1 to 200 → undefined. */
export function parseIterations(arg: string): number | undefined {
  const n = Number(arg.trim());
  return Number.isInteger(n) && n >= 1 && n <= 200 ? n : undefined;
}

/** The cap the next tool-using turn runs with. */
export function effectiveIterations(cfg: Cfg): number {
  return typeof cfg.maxIterations === "number" && cfg.maxIterations > 0 ? cfg.maxIterations : CHAT_DEFAULT_MAX_ITERATIONS;
}
