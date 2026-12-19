/**
 * Honest per-slice context breakdown for `ChatContextMeter`.
 *
 * `ContextPressure` events carry only the aggregate prompt size (`tokensUsed`,
 * `tokensAvailable`, `utilizationPct`, `level`, `windowSource`). When exact
 * per-slice measurements are not provided, this helper estimates only the
 * slices whose text exists on the client (`systemPrompt`, tool `result` text,
 * message `content`) using ui-core's `estimateTokens`, and marks slices whose
 * exact byte size is absent (e.g. serialized tool schemas) as `unavailable`
 * rather than inventing numbers.
 */
import { estimateTokens } from "@reactive-agents/ui-core";
import type { ChatContext, ChatTurn } from "$lib/stores/chat-store.js";

export type BreakdownSliceId = "system" | "tools" | "toolResults" | "conversation";
export type BreakdownSource = "measured" | "estimated" | "unavailable";

export interface ContextBreakdownSlice {
  readonly id: BreakdownSliceId;
  readonly label: string;
  /** Token count, or `null` when the client cannot measure or estimate this slice. */
  readonly tokens: number | null;
  readonly source: BreakdownSource;
  /** Share of `basisTokens` (0..100), or `null` when `tokens` is null or basis is 0. */
  readonly pct: number | null;
  /** Short honest qualifier shown beside or beneath the row. */
  readonly detail?: string;
}

export interface MeasuredContextBreakdown {
  readonly system?: number;
  readonly tools?: number;
  readonly toolResults?: number;
  readonly conversation?: number;
}

export interface ContextBreakdownInput {
  readonly context?: ChatContext;
  readonly turns?: readonly ChatTurn[];
  readonly agentConfig?: Readonly<Record<string, unknown>>;
  /** Optional provider/server-measured per-slice counts. */
  readonly measured?: MeasuredContextBreakdown;
}

export interface ContextBreakdown {
  readonly slices: readonly ContextBreakdownSlice[];
  readonly source: BreakdownSource;
  readonly basisTokens: number;
  readonly hasEstimate: boolean;
  readonly hasData: boolean;
  readonly footnote?: string;
}

function asNonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

function extractSystemText(cfg: Readonly<Record<string, unknown>> | undefined): string {
  if (!cfg) return "";
  const parts: string[] = [];
  const sys = asNonEmptyString(cfg.systemPrompt);
  if (sys) parts.push(sys);
  const persona = cfg.persona;
  if (persona && typeof persona === "object" && !Array.isArray(persona)) {
    const p = persona as Record<string, unknown>;
    if (p.enabled !== false) {
      for (const k of ["role", "background", "instructions"] as const) {
        const val = asNonEmptyString(p[k]);
        if (val) parts.push(val);
      }
    }
  }
  return parts.join("\n");
}

function activeToolCount(
  cfg: Readonly<Record<string, unknown>> | undefined,
  turns: readonly ChatTurn[],
): number {
  const names = new Set<string>();
  if (cfg && cfg.enableTools !== false && Array.isArray(cfg.tools)) {
    for (const item of cfg.tools) {
      if (typeof item === "string" && item.trim().length > 0) names.add(item.trim());
    }
  }
  for (const t of turns) {
    for (const tc of t.toolCalls ?? []) {
      if (tc.name.trim().length > 0) names.add(tc.name.trim());
    }
  }
  return names.size;
}

function pctOf(tokens: number | null, basis: number): number | null {
  if (tokens === null || basis <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((tokens / basis) * 100)));
}

/**
 * Compute the 4-slice breakdown (*System prompt*, *Tool schemas*, *Tool results*,
 * *Conversation*) for the `ChatContextMeter` popover.
 */
export function buildContextBreakdown(input: ContextBreakdownInput): ContextBreakdown {
  const turns = input.turns ?? [];
  const cfg = input.agentConfig;
  const measured = input.measured;

  const sysText = extractSystemText(cfg);
  const sysTokens =
    measured?.system !== undefined
      ? Math.max(0, Math.round(measured.system))
      : sysText.length > 0
        ? estimateTokens(sysText)
        : null;
  const sysSource: BreakdownSource =
    measured?.system !== undefined ? "measured" : sysTokens !== null ? "estimated" : "unavailable";

  const toolCount = activeToolCount(cfg, turns);
  const toolsTokens =
    measured?.tools !== undefined ? Math.max(0, Math.round(measured.tools)) : null;
  const toolsSource: BreakdownSource = measured?.tools !== undefined ? "measured" : "unavailable";
  const toolsDetail =
    measured?.tools !== undefined
      ? undefined
      : toolCount > 0
        ? `${toolCount} active · size not reported`
        : "none active";

  let toolResultChars = 0;
  let toolResultCount = 0;
  for (const t of turns) {
    for (const tc of t.toolCalls ?? []) {
      if (typeof tc.result === "string" && tc.result.length > 0) {
        toolResultChars += tc.result.length;
        toolResultCount += 1;
      }
    }
  }
  const toolResultsTokens =
    measured?.toolResults !== undefined
      ? Math.max(0, Math.round(measured.toolResults))
      : toolResultCount > 0
        ? estimateTokens("x".repeat(toolResultChars))
        : 0;
  const toolResultsSource: BreakdownSource =
    measured?.toolResults !== undefined
      ? "measured"
      : toolResultCount > 0
        ? "estimated"
        : turns.length > 0
          ? "estimated"
          : "unavailable";
  const toolResultsDetail =
    measured?.toolResults === undefined && toolResultCount > 0
      ? `${toolResultCount} result${toolResultCount === 1 ? "" : "s"}`
      : undefined;

  let conversationText = "";
  let messageCount = 0;
  for (const t of turns) {
    if (typeof t.content === "string" && t.content.length > 0) {
      conversationText += t.content;
      messageCount += 1;
    }
  }
  const conversationTokens =
    measured?.conversation !== undefined
      ? Math.max(0, Math.round(measured.conversation))
      : messageCount > 0
        ? estimateTokens(conversationText)
        : 0;
  const conversationSource: BreakdownSource =
    measured?.conversation !== undefined
      ? "measured"
      : messageCount > 0
        ? "estimated"
        : "unavailable";
  const conversationDetail =
    measured?.conversation === undefined && messageCount > 0
      ? `${messageCount} msg${messageCount === 1 ? "" : "s"}`
      : undefined;

  const knownSum =
    (sysTokens ?? 0) +
    (toolsTokens ?? 0) +
    (toolResultsTokens ?? 0) +
    (conversationTokens ?? 0);

  const contextUsed = input.context?.tokensUsed ?? 0;
  const basisTokens = contextUsed > 0 ? contextUsed : knownSum;

  const raw: readonly ContextBreakdownSlice[] = [
    {
      id: "system",
      label: "System prompt",
      tokens: sysTokens,
      source: sysSource,
      pct: pctOf(sysTokens, basisTokens),
      ...(sysTokens === null ? { detail: "not reported" } : {}),
    },
    {
      id: "tools",
      label: "Tool schemas",
      tokens: toolsTokens,
      source: toolsSource,
      pct: pctOf(toolsTokens, basisTokens),
      ...(toolsDetail ? { detail: toolsDetail } : {}),
    },
    {
      id: "toolResults",
      label: "Tool results",
      tokens: toolResultsSource === "unavailable" ? null : toolResultsTokens,
      source: toolResultsSource,
      pct: toolResultsSource === "unavailable" ? null : pctOf(toolResultsTokens, basisTokens),
      ...(toolResultsDetail ? { detail: toolResultsDetail } : {}),
    },
    {
      id: "conversation",
      label: "Conversation",
      tokens: conversationSource === "unavailable" ? null : conversationTokens,
      source: conversationSource,
      pct: conversationSource === "unavailable" ? null : pctOf(conversationTokens, basisTokens),
      ...(conversationDetail ? { detail: conversationDetail } : {}),
    },
  ];

  const activeSources = raw
    .filter((s) => s.source !== "unavailable" && (s.tokens ?? 0) > 0)
    .map((s) => s.source);
  const anyMeasured = activeSources.includes("measured");
  const anyEstimated = activeSources.includes("estimated");
  const anyUnavailable = raw.some((s) => s.source === "unavailable");

  const source: BreakdownSource =
    anyEstimated ? "estimated" : anyMeasured ? "measured" : "unavailable";

  const hasEstimate = anyEstimated || (anyMeasured && anyUnavailable);
  const hasData = contextUsed > 0 || knownSum > 0 || toolCount > 0;

  let footnote: string | undefined;
  if (hasData && anyEstimated) {
    footnote = anyUnavailable
      ? "Slices marked ~ are estimated from client text; unmeasured slices are omitted."
      : "Slices marked ~ are estimated from client text; ContextPressure reports aggregate tokens only.";
  } else if (hasData && anyMeasured && anyUnavailable) {
    footnote = "Measured where reported; unavailable slices are not emitted on this event.";
  }

  return {
    slices: raw,
    source,
    basisTokens,
    hasEstimate,
    hasData,
    ...(footnote ? { footnote } : {}),
  };
}
