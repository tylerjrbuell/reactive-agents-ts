import type { TrustReceipt } from "./receipt.js";
import type { ContextWindowSize } from "./context-attribution.js";

export type DebriefPayload = {
  /** `"abstained"`: the agent declined honestly (not counted as a failure). */
  readonly outcome: "success" | "partial" | "failed" | "abstained";
  readonly summary: string;
  readonly keyFindings: ReadonlyArray<string>;
  readonly errorsEncountered: ReadonlyArray<string>;
  readonly lessonsLearned: ReadonlyArray<string>;
  readonly confidence: "high" | "medium" | "low";
  readonly caveats?: string;
  readonly toolsUsed: ReadonlyArray<{
    readonly name: string;
    readonly calls: number;
    readonly successRate: number;
  }>;
  readonly metrics: {
    readonly tokens: number;
    readonly duration: number;
    readonly iterations: number;
    readonly cost: number;
    /**
     * Spend of the background debrief synthesis call. It runs after the run's
     * result is built, so it is not in the result's `tokensUsed` / `llmCalls`.
     */
    readonly synthesisTokens?: {
      /** Prompt tokens; absent when the provider did not report a split. */
      readonly input?: number;
      /** Completion tokens; absent when the provider did not report a split. */
      readonly output?: number;
      /** Total tokens of the synthesis call(s). */
      readonly total: number;
      /**
       * Known USD spend of the synthesis call(s). A lower bound when
       * `costComplete` is `false` (0 when the debrief model has no price).
       */
      readonly cost: number;
      /**
       * `false` when the debrief model's price is unknown, so `cost` is not its
       * spend. Absent means priced. Same `{ usd, complete }` shape as
       * `CostSum` and `AgentCompleted.totalCostUsd` / `costComplete`.
       */
      readonly costComplete?: boolean;
      /** LLM calls the debrief made. */
      readonly calls: number;
    };
  };
  readonly markdown: string;
};

export type MemorySnapshot = {
  readonly _tag: "MemorySnapshot";
  readonly taskId: string;
  readonly iteration: number;
  readonly working: ReadonlyArray<{ readonly key: string; readonly preview: string }>;
  readonly episodicCount: number;
  readonly semanticCount: number;
  readonly skillsActive: ReadonlyArray<string>;
};

export type ContextPressure = {
  readonly _tag: "ContextPressure";
  readonly taskId: string;
  readonly utilizationPct: number;
  readonly tokensUsed: number;
  readonly tokensAvailable: number;
  readonly level: "low" | "medium" | "high" | "critical";
  /**
   * Where the window behind `tokensAvailable` and `utilizationPct` came from
   * (same members as `ContextWindowSize.source`). `estimated` means both rest
   * on a guessed window (the model has no known window), so render the reading
   * as unconfirmed. Absent on older producers that did not record it.
   */
  readonly windowSource?: ContextWindowSize["source"];
};

export type ChatTurnEvent = {
  readonly _tag: "ChatTurn";
  readonly taskId: string;
  readonly sessionId: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly routedVia: "direct-llm" | "react-loop";
  readonly tokensUsed?: number;
  /**
   * `true` on an assistant turn whose run failed: `content` is then a short
   * failure note (not an answer) and `error` holds the cause. Apps should
   * render it as a failed turn, not as a reply.
   */
  readonly failed?: boolean;
  /** Failure cause when `failed` is true. */
  readonly error?: string;
};

export type AgentHealthReport = {
  readonly _tag: "AgentHealthReport";
  readonly agentId: string;
  readonly status: "healthy" | "degraded" | "unhealthy";
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly message?: string;
  }>;
  readonly uptimeMs: number;
};

export type ProviderFallbackActivated = {
  readonly _tag: "ProviderFallbackActivated";
  readonly taskId: string;
  readonly fromProvider: string;
  readonly toProvider: string;
  readonly reason: string;
  readonly attemptNumber: number;
};

/**
 * The run's debrief is ready. Fires only on runs that produce a debrief (not
 * every run), so it is not the run's cost record: read the billed total,
 * debrief call included, from `RunCostFinalized`.
 */
export type DebriefCompleted = {
  readonly _tag: "DebriefCompleted";
  readonly taskId: string;
  readonly agentId: string;
  readonly debrief: DebriefPayload;
};

/**
 * A finished run's trust receipt, published on the bus so any observer (a Cortex
 * reporter, a telemetry exporter, user code) sees it without holding the run's
 * `AgentResult`. The tag and the `{ receipt, redacted? }` payload match the event
 * Cortex already stores and reads (`RunReceiptRecorded`), so a forwarded copy lands
 * in Cortex's existing receipt store.
 *
 * Fires once per run that produced a receipt, at the end of the run. Absent on a
 * run that paused for approval or interaction, and on a run without a receipt.
 * The receipt is JSON-safe: forward it as is.
 */
export type RunReceiptRecorded = {
  readonly _tag: "RunReceiptRecorded";
  /** The run's task id (Cortex's run id). */
  readonly taskId: string;
  /** The agent that ran. */
  readonly agentId: string;
  /** The run's trust receipt, unmodified. */
  readonly receipt: TrustReceipt;
  /**
   * `true` when a consumer replaced a secret value in this copy of the receipt, so
   * a signed receipt no longer matches its signature. Absent when the copy is as
   * the run produced it; the framework never sets it.
   */
  readonly redacted?: boolean;
  /** Epoch milliseconds when the event was published. */
  readonly timestamp: number;
};

export type AgentConnected = {
  readonly _tag: "AgentConnected";
  readonly agentId: string;
  readonly runId: string;
  readonly cortexUrl: string;
};

export type AgentDisconnected = {
  readonly _tag: "AgentDisconnected";
  readonly agentId: string;
  readonly runId: string;
  readonly reason: string;
};
