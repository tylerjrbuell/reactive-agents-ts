/**
 * Start check for a chat turn (`services/budget-gate.ts`): a used-up day or month budget refuses the
 * turn with HTTP 402, overridable once with the token the refusal carried. Kept out of `chat.ts` and
 * `chat-session-service.ts`, which only call it.
 */
import { BUDGET_OVERRIDE_HEADER, checkRunStart, type BudgetBlockedBody } from "../services/budget-gate.js";

/** The chat session's stored config, as far as budgets read it. */
type SessionConfigReader = { readonly sessionConfig: (sessionId: string) => Record<string, unknown> | null };

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/** The 402 body when this session's next turn is blocked by a budget, else undefined. */
export function chatTurnBudgetBlock(
  svc: SessionConfigReader,
  sessionId: string,
  headers: Record<string, string | undefined>,
): BudgetBlockedBody | undefined {
  const cfg = svc.sessionConfig(sessionId) ?? {};
  // A chat bound to a saved agent (`services/chat-agent-binding.ts`) counts toward that agent's budgets.
  const bound = cfg["boundAgent"];
  const agentId = bound !== null && typeof bound === "object" ? text((bound as { agentId?: unknown }).agentId) : undefined;
  const provider = text(cfg["provider"]);
  const model = text(cfg["model"]);
  const block = checkRunStart(
    { ...(agentId ? { agentId } : {}), ...(provider ? { provider } : {}), ...(model ? { model } : {}) },
    headers[BUDGET_OVERRIDE_HEADER],
  );
  return block ? { error: block.message, blocked: block } : undefined;
}
