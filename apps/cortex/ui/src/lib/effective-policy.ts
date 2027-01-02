/**
 * Single pure UI truth resolver for Cortex effective tool policy across all 6 postures
 * (`read-only` | `require-approval` | `edits-only` | `auto` | `answer-for-me` | `explicit`)
 * and all 4 config surfaces (`chat` | `desk` | `bot` | `global`).
 *
 * Mirrors the server resolvers (`resolveToolPostureBundle`, `resolveEffectiveToolDisclosure`,
 * `effectiveApprovalPolicy`, `resolveEnableTools`, and `deskGateParams`) so every Cortex UI
 * surface (Chat Session Config modal, Lab Builder, Saved Agents, Beacon Prompt Bar,
 * Autonomics, Global Settings, and ChatQuickBar) displays identical, non-contradictory state.
 * Pinned by `apps/cortex/server/tests/effective-policy-parity.test.ts`.
 */
import {
  CANONICAL_APPROVAL_POSTURES,
  toolPostureMeta,
  type ToolCatalogSummary,
  type ToolPosture,
} from "./tool-posture.js";
import {
  FRAMEWORK_DEFAULT_SCHEMA_BUDGET,
  disclosureLabel,
  normalizeDisclosure,
  schemaBudgetOf,
  type DisclosureChoice,
} from "./tool-disclosure.js";

/** Ordered list of all 6 supported tool postures. */
export const ALL_POLICY_POSTURES: readonly ToolPosture[] = [
  ...CANONICAL_APPROVAL_POSTURES,
  "explicit",
] as const;

/** All 4 Cortex configuration surfaces. */
export type PolicySurface = "chat" | "desk" | "bot" | "global";

/** Ordered list of all 4 Cortex configuration surfaces. */
export const ALL_POLICY_SURFACES: readonly PolicySurface[] = [
  "chat",
  "desk",
  "bot",
  "global",
] as const;

/** Built-in tools of the lean coding core (`posture-tool-surface.ts`). */
export const LEAN_CORE_BUILTINS: readonly string[] = [
  "file-read",
  "file-edit",
  "file-write",
  "grep",
  "list-directory",
  "web-search",
] as const;

/** Tools the lean core adds only when the config names them in `tools` (`posture-tool-surface.ts`). */
export const OPT_IN_TOOLS: readonly string[] = [
  "http-get",
  "crypto-price",
  "spawn-agent",
  "request_user_input",
] as const;

/** Host shell tool name. */
export const SHELL_TOOL_NAME = "shell-execute";

/** Minimal MCP server row needed to compute eager vs lazy tool counts. */
export interface PolicyMcpServer {
  readonly serverId: string;
  readonly name: string;
  readonly enabled?: boolean | undefined;
  readonly toolCount: number;
}

/** Input to {@link resolveEffectivePolicyView}. */
export interface EffectivePolicyInput {
  readonly surface: PolicySurface;
  readonly config: object;
  readonly catalogSummary?: ToolCatalogSummary | null | undefined;
  readonly mcpServers?: readonly PolicyMcpServer[] | undefined;
  readonly modelDisclosureDefault?: DisclosureChoice | undefined;
  readonly activeGrantCount?: number | undefined;
}

/** Resolved approval policy shape matching server `CortexApprovalPolicy`. */
export interface EffectiveApprovalPolicyShape {
  readonly mode: "detach" | "block";
  readonly tools?: readonly string[];
  readonly commands?: readonly string[];
  readonly answerForMe?: {
    readonly enabled?: boolean;
    readonly model?: string;
    readonly minConfidence?: number;
    readonly timeoutMs?: number;
    readonly allowedEffects?: readonly ("read" | "write" | "destructive" | "unknown")[];
    readonly system1Only?: boolean;
  };
}

/** Resolved shell view for `WorkspaceShellCard` and `EffectivePolicyStrip`. */
export interface EffectiveShellView {
  readonly active: boolean;
  readonly mode: "classified" | "read-only" | "gated" | "explicit-full" | "docker" | "off";
  readonly label: string;
  readonly tone: "ok" | "io" | "warn" | "neutral";
  readonly allowlistMode: "classifier" | "strict" | "none";
  readonly readOnly: boolean;
  readonly runtimeOptionsAvailable: boolean;
  readonly summary: string;
}

/** Resolved tools view for `ToolsCatalogPanel` and `EffectivePolicyStrip`. */
export interface EffectiveToolsView {
  readonly enabled: boolean;
  readonly managedByPosture: boolean;
  readonly activeCount: number;
  readonly lazyCount: number;
  readonly eagerMcpServerCount: number;
  readonly lazyMcpServerCount: number;
  readonly countsLabel: string;
  readonly coreTools: readonly string[];
}

/** Resolved tool disclosure view matching `resolveEffectiveToolDisclosure`. */
export interface EffectiveDisclosureView {
  readonly effective: DisclosureChoice | undefined;
  readonly explicitOverride: DisclosureChoice | undefined;
  readonly postureDefault: DisclosureChoice | undefined;
  readonly displayMode: DisclosureChoice;
  readonly summaryLine: string;
  readonly schemaBudget: number | undefined;
}

/** Resolved approval and judge view matching `effectiveApprovalPolicy` + `resolveToolPostureBundle` / `deskGateParams`. */
export interface EffectiveApprovalView {
  readonly asksApproval: boolean;
  readonly mode: "detach" | "block" | "none";
  readonly policy: EffectiveApprovalPolicyShape | undefined;
  readonly label: string;
  readonly detail: string;
  readonly judgeEnabled: boolean;
  readonly judgeLabel: string;
  readonly activeGrantCount: number;
}

/** Complete resolved UI truth for one config on one surface. */
export interface EffectivePolicyView {
  readonly surface: PolicySurface;
  readonly posture: ToolPosture;
  readonly postureLabel: string;
  readonly postureShortLabel: string;
  readonly postureSummary: string;
  readonly enableTools: boolean;
  readonly hasToolPolicy: boolean;
  readonly shell: EffectiveShellView;
  readonly tools: EffectiveToolsView;
  readonly disclosure: EffectiveDisclosureView;
  readonly approval: EffectiveApprovalView;
}

const JUDGED_EFFECTS = ["read", "write", "destructive", "unknown"] as const;
type JudgedEffect = (typeof JUDGED_EFFECTS)[number];

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const cleanStringList = (v: unknown): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const s = x.trim().replace(/\s+/g, " ");
    if (s !== "" && !out.includes(s)) out.push(s);
  }
  return out;
};

const nonEmptyArray = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** Parse a raw value into a valid {@link ToolPosture}, or `undefined`. */
export function parsePolicyPosture(raw: unknown): ToolPosture | undefined {
  return raw === "read-only" ||
    raw === "require-approval" ||
    raw === "edits-only" ||
    raw === "auto" ||
    raw === "answer-for-me" ||
    raw === "explicit"
    ? raw
    : undefined;
}

/**
 * Resolve stored posture identically to server `resolveToolPosture`:
 * absent or invalid `toolPosture` resolves to `"explicit"` for backwards compatibility.
 */
export function resolveStoredPosture(cfg: Readonly<Record<string, unknown>>): ToolPosture {
  return parsePolicyPosture(cfg.toolPosture) ?? "explicit";
}

/**
 * Resolve display posture for chat surfaces (e.g. `ChatQuickBar`) without `"explicit"` default drift:
 * matches server `applyDefaultChatPosture` — falls back to `defaultPosture` (`"auto"`) unless an
 * explicit `toolPosture` or legacy explicit tool selection is present.
 */
export function resolveChatDisplayPosture(
  cfg: Readonly<Record<string, unknown>>,
  defaultPosture: ToolPosture = "auto",
): ToolPosture {
  const explicit = parsePolicyPosture(cfg.toolPosture);
  if (explicit !== undefined) return explicit;
  const hasLegacyExplicit =
    cfg.enableTools === false ||
    nonEmptyArray(cfg.tools) ||
    nonEmptyArray(cfg.mcpServerIds) ||
    nonEmptyArray(cfg.agentTools) ||
    cfg.terminalTools === true ||
    (typeof cfg.additionalToolNames === "string" && cfg.additionalToolNames.trim() !== "");
  return hasLegacyExplicit ? "explicit" : defaultPosture;
}

/** Patch that truthfully switches a session to chat-only (no tools) from ANY posture. */
export function noToolsChatOnlyPatch(): {
  readonly toolPosture: "explicit";
  readonly enableTools: false;
  readonly tools: string[];
  readonly mcpServerIds: string[];
  readonly terminalTools: false;
  readonly additionalToolNames: "";
} {
  return {
    toolPosture: "explicit",
    enableTools: false,
    tools: [],
    mcpServerIds: [],
    terminalTools: false,
    additionalToolNames: "",
  };
}

/** Patch that restores a posture (with tools re-enabled when leaving chat-only). */
export function selectPosturePatch(next: ToolPosture): Record<string, unknown> {
  return next === "explicit"
    ? { toolPosture: "explicit" }
    : { toolPosture: next, enableTools: true };
}

/** Mirror of server `resolveEnableTools` for chat, and surface-accurate enablement for desk/bot/global. */
export function resolveSurfaceEnableTools(
  surface: PolicySurface,
  cfg: Readonly<Record<string, unknown>>,
): boolean {
  const posture = resolveStoredPosture(cfg);
  if (surface === "chat") {
    if (cfg.agentControl === true) return true;
    if (posture !== "explicit") return true;
    if (typeof cfg.enableTools === "boolean") return cfg.enableTools;
    const dsa = asRecord(cfg.dynamicSubAgents);
    return (
      nonEmptyArray(cfg.tools) ||
      nonEmptyArray(cfg.mcpServerIds) ||
      nonEmptyArray(cfg.agentTools) ||
      dsa?.enabled === true ||
      cfg.terminalTools === true ||
      (typeof cfg.additionalToolNames === "string" && cfg.additionalToolNames.trim() !== "")
    );
  }
  if (posture !== "explicit") return true;
  return cfg.enableTools !== false;
}

function answerForMeFrom(
  raw: Readonly<Record<string, unknown>>,
): EffectiveApprovalPolicyShape["answerForMe"] | undefined {
  const afm = asRecord(asRecord(raw.approvalPolicy)?.answerForMe);
  if (!afm) return undefined;
  const effects = Array.isArray(afm.allowedEffects)
    ? afm.allowedEffects.filter((e): e is JudgedEffect => JUDGED_EFFECTS.some((k) => k === e))
    : [];
  const out = {
    ...(typeof afm.enabled === "boolean" ? { enabled: afm.enabled } : {}),
    ...(typeof afm.model === "string" && afm.model.trim() !== "" ? { model: afm.model.trim() } : {}),
    ...(typeof afm.minConfidence === "number" && afm.minConfidence >= 0 && afm.minConfidence <= 1
      ? { minConfidence: afm.minConfidence }
      : {}),
    ...(typeof afm.timeoutMs === "number" && Number.isFinite(afm.timeoutMs) && afm.timeoutMs > 0
      ? { timeoutMs: afm.timeoutMs }
      : {}),
    ...(effects.length > 0 ? { allowedEffects: [...new Set(effects)] } : {}),
    ...(typeof afm.system1Only === "boolean" ? { system1Only: afm.system1Only } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function explicitApprovalPolicyFrom(
  raw: Readonly<Record<string, unknown>>,
): EffectiveApprovalPolicyShape | undefined {
  const top = asRecord(raw.approvalPolicy);
  const dr = asRecord(raw.durableRuns);
  const legacy = dr && dr.enabled === true ? dr : undefined;
  const legacyPolicy = asRecord(legacy?.approvalPolicy);

  const tools = top
    ? cleanStringList(top.tools)
    : cleanStringList(legacyPolicy?.tools).length > 0
      ? cleanStringList(legacyPolicy?.tools)
      : cleanStringList(legacy?.approvalTools);
  const commands = cleanStringList(top?.commands);
  if (tools.length === 0 && commands.length === 0) return undefined;
  const modeVal = top
    ? top.mode === "detach" || top.mode === "block"
      ? top.mode
      : undefined
    : legacyPolicy?.mode === "block" || legacy?.approvalMode === "block"
      ? "block"
      : undefined;
  const answerForMe = answerForMeFrom(raw);
  return {
    mode: modeVal ?? "detach",
    ...(tools.length > 0 ? { tools } : {}),
    ...(commands.length > 0 ? { commands } : {}),
    ...(answerForMe ? { answerForMe } : {}),
  };
}

function mirrorEffectiveApprovalPolicy(
  raw: Readonly<Record<string, unknown>>,
  headless: boolean,
): EffectiveApprovalPolicyShape | undefined {
  const explicit = explicitApprovalPolicyFrom(raw);
  if (explicit) return explicit;
  if (raw.askBeforeRiskyTools === false) return undefined;
  const answerForMe = answerForMeFrom(raw);
  return {
    mode: headless ? "block" : "detach",
    ...(answerForMe ? { answerForMe } : {}),
  };
}

function parseAdditionalToolCount(raw: unknown): number {
  if (typeof raw !== "string" || raw.trim() === "") return 0;
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0).length;
}

function delegatesToSubAgents(config: Readonly<Record<string, unknown>>): boolean {
  const enabled = asRecord(config.dynamicSubAgents)?.enabled ?? config.dynamicSubAgents;
  return enabled === true || (enabled !== false && (config.botRole === "orchestrator" || config.role === "orchestrator"));
}

/** How many tools a config adds to the lean core: its {@link OPT_IN_TOOLS} and additional tool names. */
export function addedToolCount(config: Readonly<Record<string, unknown>>): number {
  const picked = new Set(cleanStringList(config.tools).filter((t) => OPT_IN_TOOLS.includes(t)));
  if (delegatesToSubAgents(config)) picked.add("spawn-agent");
  return picked.size + parseAdditionalToolCount(config.additionalToolNames);
}

/**
 * Whether a chat config asks for the Cortex tool even in Auto or Answer for me: agent control, a
 * Bot Home Chat, or `cortex` named in `tools` (server `wantsCortexTool`, posture-tool-surface.ts).
 * A plain lean-core chat goes without it; a per-turn `/skill cortex` pin is not in the config.
 */
export function chatAsksForCortexTool(config: Readonly<Record<string, unknown>>): boolean {
  return (
    config.agentControl === true ||
    config.isBotHomeChat === true ||
    config.isBotWorkerChat === true ||
    cleanStringList(config.tools).includes("cortex")
  );
}

/** What a chat adds to the lean core for the quick-bar badge: {@link addedToolCount} plus the Cortex tool when it asks for it. */
export function chatAddedToolCount(config: Readonly<Record<string, unknown>>): number {
  return addedToolCount(config) + (chatAsksForCortexTool(config) ? 1 : 0);
}

/** Format truthful `N active · M lazy` counts (never misleading `N reachable`). */
export function formatActiveLazyCounts(
  activeCount: number,
  lazyCount: number,
  enabled = true,
): string {
  if (!enabled) return "No tools (chat only)";
  if (lazyCount > 0) return `${activeCount} active · ${lazyCount} lazy`;
  if (activeCount === 0) return "0 active";
  return `${activeCount} active`;
}

/** Single concise, non-duplicated posture summary line per posture and surface. */
export function concisePostureSummary(posture: ToolPosture, surface: PolicySurface): string {
  if (surface === "desk") {
    switch (posture) {
      case "read-only":
        return "Read-only gate: mutations denied fail-closed and shell runs in read-only preset; tool list below controls what is registered.";
      case "require-approval":
        return "Require approval gate: reads run freely, every mutation or shell call pauses; tool list below controls what is registered.";
      case "edits-only":
        return "Edits-only gate: reads and workspace file edits run freely, shell and destructive calls pause; tool list below controls what is registered.";
      case "auto":
        return "Auto gate: reads and workspace writes run freely, destructive and unknown calls pause; tool list below controls what is registered.";
      case "answer-for-me":
        return "Answer-for-me gate: Auto policy plus System-1 judge for paused calls; tool list below controls what is registered.";
      case "explicit":
        return "Explicit allowlist: only the tools, MCP servers, and shell options selected below are registered.";
    }
  }
  switch (posture) {
    case "read-only":
      return "Read-only scoped shell + read tools; all mutations denied fail-closed.";
    case "require-approval":
      return "Read tools run freely; every write, shell call, or unannotated tool pauses for approval.";
    case "edits-only":
      return "Read tools and workspace file edits run freely; shell and destructive calls pause.";
    case "auto":
      return "Lean coding core (classified shell, workspace file tools, search); destructive and unknown calls pause.";
    case "answer-for-me":
      return "Auto lean coding core with System-1 judge approvals before escalating to you.";
    case "explicit":
      return "Strict allowlist: only the tools, MCP servers, and shell options selected below are active.";
  }
}

/**
 * Single pure UI truth resolver across all 6 postures and 4 surfaces.
 * Guaranteed in parity with server `resolveToolPostureBundle`,
 * `resolveEffectiveToolDisclosure`, `effectiveApprovalPolicy`, `resolveEnableTools`,
 * and `deskGateParams`.
 */
export function resolveEffectivePolicyView(input: EffectivePolicyInput): EffectivePolicyView {
  const { surface, catalogSummary, mcpServers, modelDisclosureDefault, activeGrantCount = 0 } = input;
  const config: Readonly<Record<string, unknown>> = asRecord(input.config) ?? {};
  const posture = resolveStoredPosture(config);
  const meta = toolPostureMeta(posture);
  const enableTools = resolveSurfaceEnableTools(surface, config);
  const headless = surface === "bot";
  const usesLeanCore = posture === "auto" || posture === "answer-for-me";
  const isOrchestrator = config.botRole === "orchestrator" || config.role === "orchestrator";
  const rawConfig = asRecord(config.rawConfig);
  const rawTools = asRecord(rawConfig?.tools);
  const explicitDisclosureRaw =
    typeof rawTools?.disclosure === "string" && rawTools.disclosure.trim().length > 0
      ? normalizeDisclosure(rawTools.disclosure)
      : undefined;

  // 1. Disclosure parity with `resolveEffectiveToolDisclosure` / `resolveToolPostureBundle`
  const postureDisclosure: DisclosureChoice | undefined =
    surface === "desk" || posture === "explicit" ? undefined : isOrchestrator ? "all" : "auto";
  const effectiveDisclosure: DisclosureChoice | undefined = explicitDisclosureRaw ?? postureDisclosure;
  const displayDisclosure: DisclosureChoice =
    effectiveDisclosure ?? modelDisclosureDefault ?? "auto";
  const schemaBudget = schemaBudgetOf(rawConfig);

  // 2. Approval policy parity with `resolveToolPostureBundle` / `deskGateParams` / `effectiveApprovalPolicy`
  let approvalPolicy: EffectiveApprovalPolicyShape | undefined;
  let hasToolPolicy = false;
  if (surface === "desk") {
    const serverApproval = mirrorEffectiveApprovalPolicy(config, false);
    if (posture === "explicit") {
      approvalPolicy = serverApproval;
      hasToolPolicy = false;
    } else if (posture === "read-only") {
      approvalPolicy = undefined;
      hasToolPolicy = true;
    } else {
      approvalPolicy = serverApproval;
      hasToolPolicy = true;
    }
  } else if (posture === "explicit") {
    hasToolPolicy = enableTools;
    approvalPolicy = enableTools ? mirrorEffectiveApprovalPolicy(config, headless) : undefined;
  } else {
    hasToolPolicy = true;
    if (posture !== "read-only") {
      const rawApproval = mirrorEffectiveApprovalPolicy(config, headless);
      if (rawApproval && usesLeanCore && rawApproval.tools?.includes(SHELL_TOOL_NAME)) {
        const filtered = rawApproval.tools.filter((t) => t !== SHELL_TOOL_NAME);
        const { tools: _dropped, ...rest } = rawApproval;
        approvalPolicy = filtered.length > 0 ? { ...rest, tools: filtered } : rest;
      } else {
        approvalPolicy = rawApproval;
      }
    }
  }

  // 3. Shell state parity (`shellUsesClassifier`, `shellIsReadOnly`, `deskGateParams`)
  const shellOpts = asRecord(config.terminalShellOptions);
  const sandbox = shellOpts?.sandbox === "docker" ? "docker" : "host";
  const explicitShellOn =
    config.terminalTools === true ||
    (Array.isArray(config.tools) && config.tools.includes(SHELL_TOOL_NAME));

  let shell: EffectiveShellView;
  if (!enableTools) {
    shell = {
      active: false,
      mode: "off",
      label: "Off",
      tone: "neutral",
      allowlistMode: "none",
      readOnly: false,
      runtimeOptionsAvailable: false,
      summary: "Tools are off for this chat-only session.",
    };
  } else if (posture === "read-only") {
    shell = {
      active: surface !== "desk" || explicitShellOn,
      mode: "read-only",
      label: "Read-only (Scoped)",
      tone: "io",
      allowlistMode: "strict",
      readOnly: true,
      runtimeOptionsAvailable: surface !== "desk" || explicitShellOn,
      summary: "Scoped read-only shell preset (ls, git log, rg, jq); mutations are denied fail-closed.",
    };
  } else if (usesLeanCore && surface !== "desk") {
    shell = {
      active: true,
      mode: "classified",
      label: "Active (Classified)",
      tone: "ok",
      allowlistMode: "classifier",
      readOnly: false,
      runtimeOptionsAvailable: true,
      summary:
        posture === "answer-for-me"
          ? "Classified shell active: safe reads and workspace writes run; destructive or unknown commands go through System-1 judge before escalating."
          : "Classified shell active: safe reads and workspace writes run; destructive, unknown, and untrusted runners pause for approval.",
    };
  } else if (usesLeanCore && surface === "desk") {
    shell = explicitShellOn
      ? {
          active: true,
          mode: sandbox === "docker" ? "docker" : "classified",
          label: sandbox === "docker" ? "Docker sandbox" : "Active (Classified)",
          tone: "ok",
          allowlistMode: "classifier",
          readOnly: false,
          runtimeOptionsAvailable: true,
          summary: "Desk shell enabled with Auto classification gate.",
        }
      : {
          active: false,
          mode: "off",
          label: "Off",
          tone: "neutral",
          allowlistMode: "none",
          readOnly: false,
          runtimeOptionsAvailable: false,
          summary: "Enable shell below to include shell-execute on this desk agent.",
        };
  } else if (posture === "edits-only" || posture === "require-approval") {
    shell = explicitShellOn
      ? {
          active: true,
          mode: "gated",
          label: "Approval required",
          tone: "warn",
          allowlistMode: "strict",
          readOnly: false,
          runtimeOptionsAvailable: true,
          summary: `Shell calls pause for approval under ${meta.label} posture.`,
        }
      : {
          active: false,
          mode: "gated",
          label: "Approval required",
          tone: "warn",
          allowlistMode: "none",
          readOnly: false,
          runtimeOptionsAvailable: false,
          summary: `Shell is gated under ${meta.label} posture; every shell call requires approval.`,
        };
  } else {
    // Explicit posture
    shell = explicitShellOn
      ? {
          active: true,
          mode: sandbox === "docker" ? "docker" : "explicit-full",
          label: sandbox === "docker" ? "Docker sandbox" : "Full host shell",
          tone: sandbox === "docker" ? "io" : "warn",
          allowlistMode: "strict",
          readOnly: false,
          runtimeOptionsAvailable: true,
          summary:
            sandbox === "docker"
              ? "Commands run in a throwaway Docker container with no host files."
              : "Host shell runs allowed commands on this machine.",
        }
      : {
          active: false,
          mode: "off",
          label: "Off",
          tone: "neutral",
          allowlistMode: "none",
          readOnly: false,
          runtimeOptionsAvailable: false,
          summary: "Shell execution is disabled.",
        };
  }

  // 4. Active vs Lazy tool counts (NO misleading "155 reachable")
  const selectedIds = new Set(cleanStringList(config.mcpServerIds));
  const enabledServers = (mcpServers ?? []).filter((s) => s.enabled !== false);
  const eagerMcpServers = enabledServers.filter((s) => selectedIds.has(s.serverId));
  const lazyMcpServers = enabledServers.filter((s) => !selectedIds.has(s.serverId));
  const eagerMcpTools = eagerMcpServers.reduce((acc, s) => acc + Math.max(0, s.toolCount), 0);
  const lazyMcpToolsFromList = lazyMcpServers.reduce((acc, s) => acc + Math.max(0, s.toolCount), 0);
  const totalMcpCachedTools =
    enabledServers.length > 0
      ? eagerMcpTools + lazyMcpToolsFromList
      : (catalogSummary?.mcpToolsCached ?? catalogSummary?.mcpTools ?? 0);
  const lazyMcpTools =
    enabledServers.length > 0
      ? lazyMcpToolsFromList
      : Math.max(0, totalMcpCachedTools - eagerMcpTools);

  const selectedToolList = cleanStringList(config.tools);
  const additionalCount = parseAdditionalToolCount(config.additionalToolNames);
  const managedByPosture = surface !== "desk" && posture !== "explicit";

  // Every permitted tool is shown from the first call; only the tools of an unloaded MCP server wait.
  // A chat also has the loader while a server is left to load, and the Cortex tool unless it is a
  // plain Auto / Answer-for-me chat that does not ask for it (`chatAsksForCortexTool`).
  const chatHasCortexTool = !usesLeanCore || chatAsksForCortexTool(config);
  const hostTools =
    surface === "bot"
      ? []
      : [...(chatHasCortexTool ? ["cortex"] : []), ...(lazyMcpTools + lazyMcpServers.length > 0 ? ["load_mcp_server"] : [])];
  const mcpToolsCached = catalogSummary?.mcpToolsCached ?? catalogSummary?.mcpTools ?? 0;

  let activeCount = 0;
  let lazyCount = 0;
  let coreTools: readonly string[] = [];

  if (enableTools && !managedByPosture) {
    const names = new Set(selectedToolList);
    if (explicitShellOn) names.add(SHELL_TOOL_NAME);
    activeCount = names.size + eagerMcpTools + additionalCount;
    coreTools = [...names];
  } else if (enableTools && usesLeanCore) {
    coreTools = [
      ...LEAN_CORE_BUILTINS,
      SHELL_TOOL_NAME,
      // A chat payload leaves a disabled `dynamicSubAgents` out, so only a bot can switch these off.
      ...(surface !== "bot" || delegatesToSubAgents(config) ? ["spawn-agents", "manage-agents"] : []),
      ...hostTools,
    ];
    activeCount = coreTools.length + addedToolCount(config) + eagerMcpTools;
    lazyCount = lazyMcpTools;
  } else if (enableTools && posture === "read-only") {
    const readBuiltins = catalogSummary ? Math.max(1, catalogSummary.readOnlyTools - mcpToolsCached) : 6;
    coreTools = ["file-read", "grep", "list-directory", "web-search", "http-get", "crypto-price", SHELL_TOOL_NAME, ...hostTools];
    activeCount = readBuiltins + 1 + hostTools.length + eagerMcpTools;
    lazyCount = lazyMcpTools;
  } else if (enableTools) {
    const builtins = catalogSummary ? Math.max(0, catalogSummary.reachableTools - mcpToolsCached) : 9;
    activeCount = builtins + hostTools.length + eagerMcpTools + additionalCount;
    lazyCount = lazyMcpTools;
  }

  const countsLabel = formatActiveLazyCounts(activeCount, lazyCount, enableTools);

  // 5. Truthful 1-line disclosure summary
  const budgetPart =
    displayDisclosure === "all"
      ? ""
      : schemaBudget !== undefined
        ? ` · ${schemaBudget} tok budget`
        : ` · ${FRAMEWORK_DEFAULT_SCHEMA_BUDGET} tok budget`;
  const scopePart = managedByPosture
    ? ` (${meta.label} posture)`
    : surface === "desk"
      ? " (desk tool selection)"
      : "";
  const disclosureSummaryLine = `Disclosure: ${displayDisclosure}${scopePart} — ${disclosureLabel[displayDisclosure]}${budgetPart}`;

  // 6. Approval & Judge summary
  const judgmentCfg = asRecord(config.judgment);
  const judgeEnabled =
    posture === "answer-for-me" ||
    judgmentCfg?.enabled === true ||
    approvalPolicy?.answerForMe?.enabled === true;

  let approvalLabel: string;
  let approvalDetail: string;
  if (!enableTools) {
    approvalLabel = "Off (no tools)";
    approvalDetail = "No tools are active in this chat-only session.";
  } else if (posture === "read-only") {
    approvalLabel = "Blocked (read-only)";
    approvalDetail = "Non-read tools are denied fail-closed and never pause.";
  } else if (approvalPolicy === undefined) {
    approvalLabel = hasToolPolicy ? "Posture gate only" : "Off";
    approvalDetail = hasToolPolicy
      ? `${meta.label} posture rules remain enforced; default risky-tool prompt is off.`
      : "Risky tools run without pausing unless explicit rules are added.";
  } else if (approvalPolicy.mode === "block") {
    approvalLabel = "Headless (block)";
    approvalDetail = "Gated calls are refused immediately with a clear reason (no human waiting).";
  } else if (posture === "answer-for-me") {
    approvalLabel = "System-1 Judge";
    approvalDetail = "Paused calls are evaluated by the judgment backend first, escalating to you on red lines or low confidence.";
  } else if (posture === "auto") {
    approvalLabel = "Ask on risky/unknown · MCP read-only hints auto-run";
    approvalDetail =
      "Reads, workspace writes, and user-installed MCP read-only hints run (auto default: trust read-only hints); destructive, unannotated, and explicit MCP writes pause for you.";
  } else if (posture === "edits-only") {
    approvalLabel = "Ask outside edits";
    approvalDetail = "Reads and workspace edits run; shell, external, and destructive calls pause.";
  } else if (posture === "require-approval") {
    approvalLabel = "Ask on all mutations";
    approvalDetail = "Reads run freely; every mutation, shell call, or unannotated tool pauses.";
  } else {
    const ruleCount = (approvalPolicy.tools?.length ?? 0) + (approvalPolicy.commands?.length ?? 0);
    approvalLabel = ruleCount > 0 ? `Pause (${ruleCount} rule${ruleCount === 1 ? "" : "s"})` : "Ask before risky tools";
    approvalDetail =
      ruleCount > 0
        ? "Matching tools, shell rules, and risky built-ins pause for your approval."
        : "Risky built-ins (file writes, shell, code execution) pause for your approval.";
  }

  const judgeLabel =
    posture === "answer-for-me"
      ? "Answer-for-me judge active"
      : judgmentCfg?.enabled === true
        ? `Judgment (${typeof judgmentCfg.backend === "string" && judgmentCfg.backend ? judgmentCfg.backend : "auto"})`
        : "Human approval";

  return {
    surface,
    posture,
    postureLabel: meta.label,
    postureShortLabel: meta.shortLabel,
    postureSummary: concisePostureSummary(posture, surface),
    enableTools,
    hasToolPolicy,
    shell,
    tools: {
      enabled: enableTools,
      managedByPosture,
      activeCount,
      lazyCount,
      eagerMcpServerCount: eagerMcpServers.length,
      lazyMcpServerCount: lazyMcpServers.length,
      countsLabel,
      coreTools,
    },
    disclosure: {
      effective: effectiveDisclosure,
      explicitOverride: explicitDisclosureRaw,
      postureDefault: postureDisclosure,
      displayMode: displayDisclosure,
      summaryLine: disclosureSummaryLine,
      schemaBudget,
    },
    approval: {
      asksApproval: approvalPolicy !== undefined,
      mode: approvalPolicy?.mode ?? "none",
      policy: approvalPolicy,
      label: approvalLabel,
      detail: approvalDetail,
      judgeEnabled,
      judgeLabel,
      activeGrantCount: Math.max(0, activeGrantCount),
    },
  };
}
