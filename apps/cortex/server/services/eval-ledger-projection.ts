/**
 * Pure projection of a Cortex run's recorded events onto `@reactive-agents/eval`'s
 * 4 deterministic zero-token `RunLedger` dimensions:
 * - `context-efficiency-ratio`
 * - `verification-cost-overhead`
 * - `trajectory-recovery-rate`
 * - `memory-hygiene-index`
 *
 * Also extracts billed/cache/raw token counts from recorded `LLMRequestCompleted`
 * events so the C4 regression gate computes accurate billed-token overhead and BTpS.
 */
import {
  projectLedgerDimensions,
  type DimensionScore,
  type EvalLedgerEntry,
  type EvalRunLedger,
  type LedgerDimensionName,
} from "@reactive-agents/eval";

/** Compact persisted representation of the 4 deterministic RunLedger dimensions. */
export interface EvalLedgerDimensionItem {
  readonly dimension: LedgerDimensionName;
  readonly score: number;
  readonly details?: string;
  readonly scoreState?: "measured" | "inconclusive";
  readonly inconclusiveReason?: string;
}

/** Token accounting extracted from a finished run's events and summary. */
export interface EvalRunTokenUsage {
  readonly tokensUsed: number;
  readonly billedTokens: number;
  readonly cacheReadTokens: number;
}

export interface RunEventLike {
  readonly type: string;
  readonly payload: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parsePayload = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

function extractEmbeddedLedger(events: readonly RunEventLike[]): EvalRunLedger | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || ev.type !== "AgentCompleted") continue;
    const p = parsePayload(ev.payload);
    const direct = p.runLedger;
    if (Array.isArray(direct) && direct.length > 0) {
      return direct as EvalRunLedger;
    }
    if (isRecord(p.metadata) && Array.isArray(p.metadata.runLedger) && p.metadata.runLedger.length > 0) {
      return p.metadata.runLedger as EvalRunLedger;
    }
  }
  return undefined;
}

/**
 * Reconstruct an `EvalRunLedger` from recorded Cortex run events when an
 * embedded `runLedger` snapshot is not attached to `AgentCompleted`. Pure.
 */
export function ledgerOfRunEvents(events: readonly RunEventLike[]): EvalRunLedger {
  const embedded = extractEmbeddedLedger(events);
  if (embedded) return embedded;

  const entries: EvalLedgerEntry[] = [];
  let seq = 0;
  let iteration = 0;

  for (const ev of events) {
    const p = parsePayload(ev.payload);
    if (typeof p.iteration === "number" && Number.isFinite(p.iteration)) {
      iteration = Math.max(iteration, Math.floor(p.iteration));
    }

    switch (ev.type) {
      case "ToolCallStarted": {
        const toolName = str(p.toolName);
        if (!toolName) break;
        entries.push({
          seq: seq++,
          iteration,
          kind: "tool-invocation",
          toolName,
          ...(isRecord(p.args) ? { args: p.args } : {}),
          ...(str(p.toolCallId) ? { toolCallId: str(p.toolCallId) } : {}),
        });
        break;
      }
      case "ToolCallCompleted": {
        const toolName = str(p.toolName);
        const success = p.success !== false && p.error === undefined;
        const previewRaw = p.preview ?? p.result ?? p.output ?? p.error ?? "";
        const preview = typeof previewRaw === "string" ? previewRaw.slice(0, 400) : JSON.stringify(previewRaw).slice(0, 400);
        entries.push({
          seq: seq++,
          iteration,
          kind: "tool-result",
          ...(toolName ? { toolName } : {}),
          ...(str(p.toolCallId) ? { toolCallId: str(p.toolCallId) } : {}),
          success,
          preview,
          ...(str(p.storedKey) ? { storedKey: str(p.storedKey) } : {}),
          ...(str(p.extractedFact) ? { extractedFact: str(p.extractedFact) } : {}),
          ...(p.harnessAuthored === true ? { harnessAuthored: true } : {}),
          ...(p.refused === true ? { refused: true } : {}),
        });
        break;
      }
      case "ContextCompacted": {
        const droppedRefs = Array.isArray(p.droppedRefs)
          ? p.droppedRefs.filter((x): x is string => typeof x === "string")
          : [];
        entries.push({
          seq: seq++,
          iteration,
          kind: "compaction-marker",
          droppedRefs,
          ...(str(p.reason) ? { reason: str(p.reason) } : {}),
        });
        break;
      }
      case "LoopDetected":
      case "HarnessSignal":
      case "HarnessIntervention": {
        entries.push({
          seq: seq++,
          iteration,
          kind: "harness-signal",
          signal: str(p.signal) ?? str(p.kind) ?? ev.type,
          ...(str(p.detail) ?? str(p.reason) ? { detail: str(p.detail) ?? str(p.reason) } : {}),
        });
        break;
      }
      case "VerificationCompleted":
      case "TerminalDecision": {
        const gate = p.gate === "per-step" || p.gate === "in-loop" || p.gate === "terminal"
          ? p.gate
          : "terminal";
        entries.push({
          seq: seq++,
          iteration,
          kind: "verdict",
          gate,
          verified: p.verified !== false && p.passed !== false,
          ...(str(p.reason) ? { reason: str(p.reason) } : {}),
          ...(str(p.terminatedBy) ? { terminatedBy: str(p.terminatedBy) } : {}),
        });
        break;
      }
      case "SkillActivated": {
        const name = str(p.name) ?? str(p.skillName);
        if (!name) break;
        const via = p.via === "agent" || p.via === "pin" || p.via === "user" || p.via === "relevance"
          ? p.via
          : "relevance";
        entries.push({
          seq: seq++,
          iteration,
          kind: "skill-activated",
          name,
          sha256: str(p.sha256) ?? "unknown",
          source: str(p.source) ?? "cortex",
          via,
          tokens: num(p.tokens, 0),
        });
        break;
      }
      default:
        break;
    }
  }

  return entries;
}

/**
 * Compute the 4 deterministic zero-token `RunLedger` dimensions via
 * `projectLedgerDimensions(ledger)` from `@reactive-agents/eval`. Pure.
 */
export function computeRunLedgerDimensions(
  events: readonly RunEventLike[],
): readonly EvalLedgerDimensionItem[] {
  const ledger = ledgerOfRunEvents(events);
  const projection = projectLedgerDimensions(ledger);
  return projection.scores.map((s: DimensionScore): EvalLedgerDimensionItem => ({
    dimension: s.dimension as LedgerDimensionName,
    score: s.score,
    ...(s.details ? { details: s.details } : {}),
  }));
}

/**
 * Extract total, billed (`(input - cacheRead) + output`), and cache-read tokens
 * from a finished run's `LLMRequestCompleted` events, falling back to the run
 * summary's `tokensUsed` when no LLM events carry per-leg breakdowns. Pure.
 */
export function tokenUsageOfRunEvents(
  events: readonly RunEventLike[],
  fallbackTokensUsed = 0,
): EvalRunTokenUsage {
  let rawTotal = 0;
  let billedTotal = 0;
  let cacheReadTotal = 0;
  let sawLlmEvent = false;

  for (const ev of events) {
    if (ev.type !== "LLMRequestCompleted") continue;
    const p = parsePayload(ev.payload);
    const usage = isRecord(p.usage) ? p.usage : p;
    const tokensIn = num(usage.inputTokens ?? usage.promptTokens ?? p.tokensIn ?? p.inputTokens, 0);
    const tokensOut = num(usage.outputTokens ?? usage.completionTokens ?? p.tokensOut ?? p.outputTokens, 0);
    const cacheRead = num(usage.cacheReadTokens ?? usage.cachedTokens ?? p.cacheReadTokens, 0);
    const total = num(usage.totalTokens ?? p.tokensUsed ?? p.totalTokens, tokensIn + tokensOut);
    if (total > 0 || tokensIn > 0 || tokensOut > 0) {
      sawLlmEvent = true;
      rawTotal += total > 0 ? total : tokensIn + tokensOut;
      const billedIn = Math.max(0, tokensIn - cacheRead);
      billedTotal += tokensIn > 0 || tokensOut > 0 ? billedIn + tokensOut : Math.max(0, total - cacheRead);
      cacheReadTotal += cacheRead;
    }
  }

  if (!sawLlmEvent) {
    const safe = Math.max(0, Math.floor(fallbackTokensUsed));
    return { tokensUsed: safe, billedTokens: safe, cacheReadTokens: 0 };
  }

  return {
    tokensUsed: Math.max(0, Math.floor(rawTotal)),
    billedTokens: Math.max(0, Math.floor(billedTotal)),
    cacheReadTokens: Math.max(0, Math.floor(cacheReadTotal)),
  };
}
