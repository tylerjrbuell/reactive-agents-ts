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
  /** Compact skill names already available in the session (optional). */
  readonly availableSkills?: readonly string[];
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
  const needsOrientation =
    unloadedLazy.length > 0 || (hasGenericWebSearch && specialized.length > 0) || hasShellExecute;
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
      "Shell-first: prefer 1-2 composed shell-execute commands (git, gh, rg, jq, curl GET, for/while loops, pipes) over repetitive file-read fan-outs (>=3 files) or multi-turn web-search loops whenever local inspection or a direct CLI/HTTP query answers the task.",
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
  if (input.availableSkills && input.availableSkills.length > 0) {
    lines.push(`Skills: ${input.availableSkills.slice(0, 8).join(", ")}.`);
  }
  if (allowDiscoverHint) {
    lines.push("Use discover-tools when a listed capability or deferred tool fits better than generic web-search.");
  }
  return lines.join("\n");
}
