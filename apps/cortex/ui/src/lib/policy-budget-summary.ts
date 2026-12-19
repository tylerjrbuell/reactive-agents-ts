/**
 * Compact `Policy & Budget` summary for `ChatLedgerInspector`.
 *
 * Uses only client state already loaded in `chatStore` and `botInboxStore`:
 * session totals, live streaming counters, tool/LLM call counts, and
 * `approvalPolicy` / pending approval gates. Shows policy status only when an
 * explicit gate or pending approval exists (zero clutter when absent).
 */
import { formatTokens } from "@reactive-agents/ui-core";
import { approvalPolicyFrom, approvalSummary, hasApprovalGate } from "$lib/approval-policy.js";
import { isLocalProviderId } from "$lib/local-cost.js";
import { formatSessionCost, sessionCostSummary, type ChatTotals } from "$lib/stores/chat-cost.js";
import type { ChatSession, ChatTurn } from "$lib/stores/chat-store.js";

export interface PolicyStatusHint {
  readonly show: boolean;
  readonly tone: "warn" | "neutral";
  readonly label: string;
  readonly detail?: string;
}

export interface PolicyBudgetSummary {
  readonly show: boolean;
  readonly activeRun: boolean;
  readonly toolCalls: number;
  readonly llmCalls: number;
  readonly callsLabel: string;
  readonly tokens: number;
  readonly tokensLabel: string;
  readonly costLabel: string;
  readonly local: boolean;
  readonly policy: PolicyStatusHint;
}

export interface PolicyBudgetInput {
  readonly session?: ChatSession;
  readonly turns?: readonly ChatTurn[];
  readonly totals?: ChatTotals;
  /** Pending durable `DecisionGate` count from `botInboxStore`. */
  readonly pendingGatesCount?: number;
}

function providerOf(session: ChatSession | undefined, turns: readonly ChatTurn[]): string {
  const cfg = session?.agentConfig;
  if (cfg && typeof cfg.provider === "string" && cfg.provider.trim().length > 0) {
    return cfg.provider;
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    const p = turns[i]?.provider;
    if (typeof p === "string" && p.trim().length > 0) return p;
  }
  return "";
}

/**
 * Derive the compact `Policy & Budget` card view model from existing client state.
 */
export function buildPolicyBudgetSummary(input: PolicyBudgetInput): PolicyBudgetSummary {
  const session = input.session;
  const turns = input.turns ?? [];
  const totals = input.totals ?? session?.totals;
  const pendingGatesCount = Math.max(0, input.pendingGatesCount ?? 0);

  let toolCalls = 0;
  let llmCalls = 0;
  let activeRun = false;
  let liveApproval = false;

  for (const t of turns) {
    if (t.streaming) activeRun = true;
    if (t.liveApproval) liveApproval = true;
    toolCalls += t.toolCalls?.length ?? 0;
    llmCalls += t.usage?.calls?.length ?? 0;
  }

  const usage = sessionCostSummary(totals, turns);
  const local = isLocalProviderId(providerOf(session, turns));

  const callParts: string[] = [];
  if (llmCalls > 0) callParts.push(`${llmCalls} LLM`);
  if (toolCalls > 0) callParts.push(`${toolCalls} tool`);
  const callsLabel = callParts.length > 0 ? callParts.join(" · ") : "0 calls";

  const tokensLabel = usage.tokens > 0 ? `${formatTokens(usage.tokens)} tok` : "0 tok";
  const costLabel =
    usage.costUsd > 0 || !usage.costKnown || (local && usage.tokens > 0)
      ? formatSessionCost(usage.costUsd, usage.costKnown, local)
      : "—";

  const cfg = (session?.agentConfig ?? {}) as Readonly<Record<string, unknown>>;
  const policyCfg = approvalPolicyFrom(cfg);
  const explicitGate = hasApprovalGate(policyCfg);
  const sessionPending = session?.pendingApprovals?.length ?? 0;
  const totalPending = sessionPending + (liveApproval ? 1 : 0) + pendingGatesCount;

  let policy: PolicyStatusHint;
  if (totalPending > 0) {
    policy = {
      show: true,
      tone: "warn",
      label: `${totalPending} approval${totalPending === 1 ? "" : "s"} pending`,
      ...(explicitGate ? { detail: approvalSummary(policyCfg, false) } : {}),
    };
  } else if (explicitGate) {
    policy = {
      show: true,
      tone: "neutral",
      label: "ToolPolicyGate",
      detail: approvalSummary(policyCfg, false),
    };
  } else {
    policy = {
      show: false,
      tone: "neutral",
      label: "",
    };
  }

  const show = Boolean(session || usage.tokens > 0 || toolCalls > 0 || llmCalls > 0 || policy.show);

  return {
    show,
    activeRun,
    toolCalls,
    llmCalls,
    callsLabel,
    tokens: usage.tokens,
    tokensLabel,
    costLabel,
    local,
    policy,
  };
}
