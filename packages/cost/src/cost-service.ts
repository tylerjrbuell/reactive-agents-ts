import { Effect, Context, Layer } from "effect";
import type { ModelCostConfig, CostEntry, BudgetLimits, BudgetStatus, CostReport, CostLLM } from "./types.js";
import { DEFAULT_BUDGET_LIMITS } from "./types.js";
import type { BudgetExceededError, CostTrackingError, CacheError, RoutingError } from "./errors.js";
import { routeToModel } from "./routing/complexity-router.js";
import { estimateTokens } from "./routing/complexity-router.js";
import { makeSemanticCache, type EmbedFn } from "./caching/semantic-cache.js";
import { makePromptCompressor } from "./compression/prompt-compressor.js";
import { makeBudgetEnforcer } from "./budgets/budget-enforcer.js";
import { makeBudgetDb, type BudgetStore } from "./budgets/budget-db.js";
import { makeCostTracker } from "./analytics/cost-tracker.js";

// ─── Service Tag ───

export class CostService extends Context.Tag("CostService")<
  CostService,
  {
    readonly routeToModel: (
      task: string,
      context?: string,
    ) => Effect.Effect<ModelCostConfig, RoutingError>;

    readonly checkCache: (
      query: string,
    ) => Effect.Effect<string | null, CacheError>;

    readonly cacheResponse: (
      query: string,
      response: string,
      model: string,
      ttlMs?: number,
    ) => Effect.Effect<void, CacheError>;

    readonly compressPrompt: (
      prompt: string,
      maxTokens?: number,
    ) => Effect.Effect<{ compressed: string; savedTokens: number }, CostTrackingError>;

    readonly checkBudget: (
      estimatedCost: number,
      agentId: string,
      sessionId: string,
    ) => Effect.Effect<void, BudgetExceededError>;

    readonly recordCost: (
      entry: Omit<CostEntry, "id" | "timestamp">,
    ) => Effect.Effect<void, CostTrackingError>;

    readonly getBudgetStatus: (
      agentId: string,
    ) => Effect.Effect<BudgetStatus, CostTrackingError>;

    readonly getReport: (
      period: "session" | "daily" | "weekly" | "monthly",
      agentId?: string,
    ) => Effect.Effect<CostReport, CostTrackingError>;
  }
>() {}

// ─── Live Implementation ───

// ─── Optional dependency types ───
// HS-04 (GH #70): `CostLLM` lives in ./types.ts as the single centralized
// shape — keep both cost-service and prompt-compressor consuming it.

export type CostServiceOptions = {
  /** Optional embed function for semantic similarity cache (Tier 2). */
  readonly embedFn?: EmbedFn;
  /** Optional LLM for prompt compression second pass (Tier 2). */
  readonly llm?: CostLLM;
  /** SQLite path for persisting daily/monthly budget state across restarts. */
  readonly dbPath?: string;
  /**
   * Custom budget store (Postgres, Redis, in-memory...). Takes precedence over
   * `dbPath`; the caller owns its lifecycle.
   */
  readonly store?: BudgetStore;
};

export const CostServiceLive = (
  budgetLimits: BudgetLimits = DEFAULT_BUDGET_LIMITS,
  options?: CostServiceOptions,
) =>
  Layer.effect(
    CostService,
    Effect.gen(function* () {
      const cache = yield* makeSemanticCache(options?.embedFn);
      const compressor = yield* makePromptCompressor(options?.llm);
      const budgetDb: BudgetStore | undefined =
        options?.store ??
        (options?.dbPath ? yield* makeBudgetDb(options.dbPath) : undefined);
      const budget = yield* makeBudgetEnforcer(budgetLimits, budgetDb);
      const tracker = yield* makeCostTracker;

      return {
        routeToModel: (task, context) => routeToModel(task, context),

        checkCache: (query) => cache.check(query),

        cacheResponse: (query, response, model, ttlMs) =>
          cache.store(query, response, model, ttlMs),

        compressPrompt: (prompt, maxTokens) =>
          compressor.compress(prompt, maxTokens),

        checkBudget: (estimatedCost, agentId, sessionId) =>
          budget.check(estimatedCost, agentId, sessionId),

        recordCost: (entry) =>
          Effect.gen(function* () {
            yield* tracker.record(entry);
            yield* budget.record(entry.cost, entry.agentId, entry.sessionId);
          }),

        getBudgetStatus: (agentId) =>
          budget.getStatus(agentId) as Effect.Effect<BudgetStatus, CostTrackingError>,

        getReport: (period, agentId) => tracker.getReport(period, agentId),
      };
    }),
  );
