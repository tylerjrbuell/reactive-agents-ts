import type { AvailableLazyServer } from "@reactive-agents/tools";
import { META_TOOLS } from "../../state/kernel-constants.js";
import type { ToolSchema } from "./tool-formatting.js";

const GENERIC_FALLBACK_TOOLS = new Set(["web-search", "http-get"]);

export interface PreActOrientationInput {
  readonly schemas: readonly Pick<ToolSchema, "name">[];
  readonly lazyServers?: readonly AvailableLazyServer[];
  readonly tier?: "local" | "mid" | "large" | "frontier";
  /** True when additional tools exist beyond the visible surface (deferred / indexed). */
  readonly hasDeferredTools?: boolean;
  /** Deferred built-in tool names discoverable via `discover-tools` (rendered <=160 chars, names only). */
  readonly deferredBuiltins?: readonly string[];
  /** Compact skill names already available in the session (optional). */
  readonly availableSkills?: readonly string[];
}

const DEFERRED_BUILTINS_PREFIX = "Deferred built-in tools (call discover-tools): ";
const DEFERRED_BUILTINS_MAX_CHARS = 160;

/**
 * Format a compact single-line (<= 160 chars, names only) summary of deferred
 * built-in tools discoverable via `discover-tools`.
 */
export function formatDeferredBuiltinsLine(names: readonly string[]): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  if (unique.length === 0) return "";

  const shown: string[] = [];
  for (let i = 0; i < unique.length; i++) {
    const remaining = unique.length - (i + 1);
    const suffix = remaining > 0 ? `, +${remaining} more` : "";
    const candidate = `${DEFERRED_BUILTINS_PREFIX}${[...shown, unique[i]!].join(", ")}${suffix}`;
    if (candidate.length <= DEFERRED_BUILTINS_MAX_CHARS) {
      shown.push(unique[i]!);
    } else {
      break;
    }
  }
  if (shown.length === 0) {
    const fallback = `${DEFERRED_BUILTINS_PREFIX}+${unique.length} more`;
    return fallback.slice(0, DEFERRED_BUILTINS_MAX_CHARS);
  }
  const omitted = unique.length - shown.length;
  return omitted > 0
    ? `${DEFERRED_BUILTINS_PREFIX}${shown.join(", ")}, +${omitted} more`
    : `${DEFERRED_BUILTINS_PREFIX}${shown.join(", ")}`;
}

/**
 * Format one compact 1-line capability entry for an unloaded lazy MCP server,
 * e.g. `context7 (2 tools: resolve-library-id, query-docs)` (~12-18 tokens/server).
 */
export function formatLazyServerEntry(server: AvailableLazyServer): string {
  const sample = server.sampleTools && server.sampleTools.length > 0
    ? server.sampleTools.slice(0, 4).map((t) => (t.includes("/") ? t.slice(t.indexOf("/") + 1) : t)).join(", ")
    : "";
  const count = server.toolCount !== undefined
    ? `${server.toolCount} ${server.toolCount === 1 ? "tool" : "tools"}`
    : "";
  if (count && sample) return `${server.name} (${count}: ${sample})`;
  if (count) return `${server.name} (${count})`;
  if (sample) return `${server.name} (${sample})`;
  if (server.summary) return `${server.name} (${server.summary.slice(0, 48)})`;
  return server.name;
}

/**
 * Build a concise, zero-extra-turn Turn-0 Pre-Act Orientation block when open/auto
 * posture has specialized/workspace/CLI tools or unloaded lazy MCP servers.
 *
 * Returns `""` (0 extra tokens) when no specialized or lazy/discoverable tools exist.
 * Tier-gated: `local` tier never receives 2-hop `discover-tools` / ToolSearch
 * overflow instructions; `mid`/`large`/`frontier` do when deferred tools exist.
 */
export function buildPreActOrientation(input: PreActOrientationInput): string {
  const domainTools = input.schemas
    .map((s) => s.name)
    .filter((name) => !META_TOOLS.has(name) && name !== "load_mcp_server");
  const specialized = domainTools.filter((name) => !GENERIC_FALLBACK_TOOLS.has(name));
  const unloadedLazy = (input.lazyServers ?? []).filter((s) => (s.status ?? "unloaded") === "unloaded");
  const hasGenericWebSearch = domainTools.includes("web-search");
  const hasShellExecute = domainTools.includes("shell-execute");
  const deferredBuiltinsLine =
    input.deferredBuiltins && input.deferredBuiltins.length > 0
      ? formatDeferredBuiltinsLine(input.deferredBuiltins)
      : "";
  const needsOrientation =
    unloadedLazy.length > 0 ||
    deferredBuiltinsLine.length > 0 ||
    (hasGenericWebSearch && specialized.length > 0) ||
    hasShellExecute;
  const tier = input.tier ?? "mid";
  const allowDiscoverHint = tier !== "local" && (input.hasDeferredTools === true || unloadedLazy.length > 0);

  // Preserve 0 extra tokens when neither unloaded lazy MCP servers,
  // shell-execute, nor specialized-vs-web-search competition exists.
  if (!needsOrientation) return "";

  const lines: string[] = [
    "Pre-Act Orientation: before acting, choose the best toolset for the task — prefer workspace/CLI/specialized tools or listed MCP servers over generic web-search.",
  ];
  if (hasShellExecute) {
    lines.push(
      "Shell-first for batch/CLI work: use composed shell-execute commands (git, gh, rg, jq, curl, loops/pipes) for multi-file (>=3) or CLI/HTTP tasks; use file-read directly for 1-2 targeted files.",
    );
  }
  if (specialized.length > 0) {
    const shown = specialized.slice(0, 12).join(", ");
    const extra = specialized.length > 12 ? ` (+${specialized.length - 12} more)` : "";
    lines.push(`Specialized/CLI tools: ${shown}${extra}.`);
  }
  if (unloadedLazy.length > 0) {
    const entries = unloadedLazy.slice(0, 8).map(formatLazyServerEntry).join("; ");
    const loadTool = unloadedLazy[0]?.loadToolName ?? "load_mcp_server";
    lines.push(`MCP servers (call ${loadTool} to connect): ${entries}.`);
  }
  if (deferredBuiltinsLine.length > 0) {
    lines.push(deferredBuiltinsLine);
  }
  if (input.availableSkills && input.availableSkills.length > 0) {
    lines.push(`Skills: ${input.availableSkills.slice(0, 8).join(", ")}.`);
  }
  if (allowDiscoverHint) {
    lines.push("Use discover-tools when a listed capability or deferred tool fits better than generic web-search.");
  }
  return lines.join("\n");
}
