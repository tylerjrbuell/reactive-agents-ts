/**
 * allowed-tools-match.ts — dynamic `allowedTools` expansion for MCP servers
 * loaded mid-run via `load_mcp_server` (Item 289 / B6). The matching rule itself
 * is `matchesAllowedTool` in `@reactive-agents/tools`.
 *
 * Shared by `tool-observe.ts` (execution gate) and `resolve-think-surface.ts`
 * (the tools a turn shows) so `visible`/`callable` and the `allowedTools`
 * execution gate always agree.
 */
import { matchesAllowedTool } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../../types/step.js";

/** Tool name used to hydrate a lazy MCP server mid-run. */
const LOAD_MCP_SERVER_TOOL = "load_mcp_server";

function addServerPattern(target: Set<string>, server: unknown): void {
  if (typeof server !== "string") return;
  const trimmed = server.trim();
  if (trimmed.length > 0) target.add(`${trimmed}/*`);
}

function addToolOrPrefix(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    target.add(`${trimmed.slice(0, slash)}/*`);
  } else {
    target.add(trimmed);
  }
}

function extractLoadedPatternsFromObject(
  obj: Record<string, unknown>,
  out: Set<string>,
  depth: number,
): boolean {
  if (obj.loaded === true) {
    addServerPattern(out, obj.name);
    addServerPattern(out, obj.server);
    if (Array.isArray(obj.sampleTools)) {
      for (const t of obj.sampleTools) addToolOrPrefix(out, t);
    }
    if (Array.isArray(obj.tools)) {
      for (const item of obj.tools) {
        if (typeof item === "string") addToolOrPrefix(out, item);
        else if (typeof item === "object" && item !== null && "name" in item) {
          addToolOrPrefix(out, (item as { name?: unknown }).name);
        }
      }
    }
    return true;
  }
  if (obj.loaded === false) return true; // parsed explicitly as not loaded
  if ("result" in obj && obj.result !== undefined && depth < 2) {
    const inner = obj.result;
    if (typeof inner === "string") {
      return extractLoadedPatternsFromJson(inner, out, depth + 1);
    }
    if (typeof inner === "object" && inner !== null && !Array.isArray(inner)) {
      return extractLoadedPatternsFromObject(inner as Record<string, unknown>, out, depth + 1);
    }
  }
  return true;
}

function extractLoadedPatternsFromJson(content: string, out: Set<string>, depth = 0): boolean {
  const start = content.indexOf("{");
  if (start < 0) return false;
  try {
    const parsed: unknown = JSON.parse(content.slice(start));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    return extractLoadedPatternsFromObject(parsed as Record<string, unknown>, out, depth);
  } catch {
    return false;
  }
}

/**
 * Expand a non-empty `allowedTools` whitelist with `<server>/*` patterns for
 * MCP servers that `load_mcp_server` successfully loaded earlier in this run.
 *
 * Security invariants:
 *   - No-op when `allowedTools` is empty/undefined or does NOT permit `load_mcp_server`.
 *   - Only successful `load_mcp_server` observations with `loaded: true` (never
 *     `loaded: false` or failed tool calls) grant their server prefix.
 */
export function dynamicAllowedFromLoadedMcp(
  allowedTools: readonly string[] | undefined,
  steps: readonly ReasoningStep[],
): readonly string[] | undefined {
  if (allowedTools === undefined || allowedTools.length === 0) return allowedTools;
  if (!matchesAllowedTool(LOAD_MCP_SERVER_TOOL, allowedTools)) return allowedTools;

  const added = loadedMcpPatterns(steps);
  if (added.size === 0) return allowedTools;
  const merged = new Set<string>(allowedTools);
  for (const p of added) merged.add(p);
  return [...merged];
}

/**
 * `<server>/*` patterns (and bare tool names) of the MCP servers a successful
 * `load_mcp_server` observation loaded earlier in this run. Never a failed call
 * or `loaded: false`. The one reader of that observation: the allow-list
 * expansion above and the think surface's admission of hydrated tools.
 */
export function loadedMcpPatterns(steps: readonly ReasoningStep[]): ReadonlySet<string> {
  const added = new Set<string>();
  const actionServerByCallId = new Map<string, string>();
  for (const s of steps) {
    if (s.type === "action") {
      const tc = s.metadata?.toolCall;
      if (tc?.name === LOAD_MCP_SERVER_TOOL) {
        const args = tc.arguments as Record<string, unknown> | undefined;
        const srv = typeof args?.server === "string" ? args.server : typeof args?.name === "string" ? args.name : undefined;
        if (srv && tc.id) actionServerByCallId.set(tc.id, srv);
      }
      continue;
    }
    if (s.type !== "observation") continue;
    const obs = s.metadata?.observationResult;
    if (obs?.toolName !== LOAD_MCP_SERVER_TOOL || obs.success !== true) continue;
    const content = typeof s.content === "string" ? s.content : "";
    const parsedJson = extractLoadedPatternsFromJson(content, added);
    if (!parsedJson && !/"loaded"\s*:\s*false/i.test(content)) {
      const callId = s.metadata?.toolCallId;
      if (callId && actionServerByCallId.has(callId)) {
        addServerPattern(added, actionServerByCallId.get(callId));
      }
    }
  }
  return added;
}
