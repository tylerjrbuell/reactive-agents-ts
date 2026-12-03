/**
 * Type-only fixture for facade-types.test.ts, which compiles this file with
 * the TypeScript compiler and expects zero diagnostics. Never imported at
 * runtime. Pins type names the facade must re-export, so users do not
 * redeclare them (the examples redeclared `ProviderName` before 2026-11-17).
 */
import type {
  AuthInfo,
  BillableUsage,
  CodeActionApprovalConflict,
  CodeActionApprovalConflictInput,
  CostSum,
  EvaluateGoalOptions,
  GoalBudget,
  GoalCheckOutcome,
  GoalCriterion,
  GoalCriterionCheck,
  GoalEvaluation,
  GoalRunEventSlice,
  GoalRunOutcome,
  GoalRunResultSlice,
  GoalSegmentResult,
  GoalSpent,
  GoalState,
  GoalStatus,
  GoalVerdict,
  JudgmentShadowOptions,
  McpOAuthOptions,
  OAuthTokenVerifier,
  PriceEntry,
  PricedUsage,
  PriceSource,
  ProviderName,
  PursueGoalOptions,
  PursueGoalResult,
  RunSignalOption,
  ServeMcpRunOptions,
  WithProviderOptions,
} from "../../src/index.js";
import type {
  AgentPersona,
  AgentSession,
  ChatOptions,
  ChatReply,
  GatewayHandle,
  GuardrailsOptions,
  MCPServerConfig,
  MemoryOptions,
  ReasoningOptions,
  ReceiptSigningOptions,
  RunHandle,
  SessionOptions,
  TaskContract,
  ToolsOptions,
  TrustReceipt,
} from "../../src/index.js";
import {
  addCost,
  AgentStreamCollectError,
  BuildValidationError,
  EMPTY_COST_SUM,
  evaluateGoal,
  generateReceiptKeyPair,
  goalRunOf,
  priceFor,
  priceUsage,
  pursueGoal,
  signReceipt,
  sumCosts,
  verifyReceipt,
} from "../../src/index.js";

// v0.20 facade names: receipt signing, two error classes, and the option and
// handle types a caller writes in their own signatures. A name the facade
// stops exporting is a diagnostic on the import above.
export type V020NamedTypes = [
  ChatReply, ChatOptions, SessionOptions, AgentSession, RunHandle, ReasoningOptions, ToolsOptions,
  MemoryOptions, GuardrailsOptions, AgentPersona, MCPServerConfig, GatewayHandle, TaskContract,
  TrustReceipt, ReceiptSigningOptions,
];
export const signingOptions = async (): Promise<ReceiptSigningOptions> => {
  const { privateKeyJwk } = await generateReceiptKeyPair();
  return { privateKeyJwk };
};
export const signed = async (receipt: TrustReceipt, options: ReceiptSigningOptions): Promise<boolean> =>
  verifyReceipt(await signReceipt(receipt, options.privateKeyJwk));
export const buildFailures: readonly string[] = new BuildValidationError(["Missing ANTHROPIC_API_KEY"]).failures;
export const collectCause: string | undefined = new AgentStreamCollectError("stream failed", "boom").streamCause;
export const memoryOptions: MemoryOptions = { tier: "enhanced", capacity: 12 };
export const guardrailsOptions: GuardrailsOptions = { injection: true, pii: false };
export const persona: AgentPersona = { role: "Data Analyst" };
export const stopRun = (handle: RunHandle): void => handle.stop({ reason: "user asked" });
export const stopGateway = (handle: GatewayHandle): Promise<unknown> => handle.stop();

// 0.19 cost migration works from the facade alone (no core / llm-provider import).
export const total: CostSum = addCost(sumCosts([0.01, undefined]), 0.02);
export const start: CostSum = EMPTY_COST_SUM;
export const source: PriceSource = "price-book";
const found = priceFor("anthropic", "claude-sonnet-4-5");
export const entry: PriceEntry | undefined = found._tag === "Some" ? found.value : undefined;
export const price = (usage: BillableUsage): PricedUsage => priceUsage(usage, entry);

// @ts-expect-error `PriceSource` is the closed union, not string
export const notASource: PriceSource = "guess";

// Code-action approval rule (audit G6): apps check it without importing reasoning.
export const conflictInput: CodeActionApprovalConflictInput = {
  callableTools: ["file-write"],
  policy: { tools: new Set(["file-write"]) },
};
export const conflict: CodeActionApprovalConflict = { refuse: true, gatedCallable: ["file-write"], requireFor: false };

export const provider: ProviderName = "anthropic";

// @ts-expect-error not a provider name: the type is the real union, not string
export const notAProvider: ProviderName = "not-a-provider";

export const shadow: JudgmentShadowOptions = { shadow: true, model: "nimble", baseUrl: "http://localhost:11434" };

// @ts-expect-error `shadow` is the literal `true`: auto-shadow is opt-in, never `false`
export const shadowOff: JudgmentShadowOptions = { shadow: false };

// `serveMCP({ oauth })` with a custom verifier needs only the facade import.
const resource = "https://agents.example.com/mcp";
export const verifier: OAuthTokenVerifier = {
  verifyAccessToken: async (token: string): Promise<AuthInfo> => ({
    token,
    clientId: "client",
    scopes: ["agent:run"],
    resource: new URL(resource),
  }),
};
export const oauth: McpOAuthOptions = { resource, authorizationServers: ["https://idp.example.com"], verifier };

// v0.20 option types are nameable from the facade alone.
export const storedKey: WithProviderOptions = { useStoredKey: true };
export const mcpRun: ServeMcpRunOptions = { maxConcurrentRuns: 2, onError: () => undefined };
export const runSignal: RunSignalOption = { signal: new AbortController().signal };

// Goal API: every type a caller names to call `pursueGoal` / `evaluateGoal` /
// `goalRunOf` comes from the facade alone (no runtime or core import).
const goalCheck: GoalCriterionCheck = { kind: "must-include", value: "STATUS: COMPLETE" };
const goalCriterion: GoalCriterion = { id: "c1", text: "The report is marked complete", check: goalCheck };
const goalBudget: GoalBudget = { maxSegments: 4, maxTokens: 50_000 };
const goalSpent: GoalSpent = { costUsd: 0, tokens: 0, wallClockMs: 0 };
const goalStatus: GoalStatus = "active";
const goalVerdicts: readonly (GoalVerdict | null)[] = [];
export const goal: GoalState = {
  id: "goal-1",
  objective: "Write the report",
  criteria: [goalCriterion],
  budget: goalBudget,
  status: goalStatus,
  segments: 0,
  spent: goalSpent,
  verdictHistory: goalVerdicts,
  noDeltaStreak: 0,
};

const goalRunResult: GoalRunResultSlice = { goalAchieved: true, metadata: { outstandingCriteria: [] } };
const goalRunEvents: readonly GoalRunEventSlice[] = [{ _tag: "AssessmentEmitted", evidenceDelta: 1 }];
export const goalRun: GoalRunOutcome = goalRunOf(goalRunResult, goalRunEvents);
export const goalSegment: GoalSegmentResult = { output: "Final report. STATUS: COMPLETE", run: goalRun };

const goalEvaluateOptions: EvaluateGoalOptions = { stallAfter: 3, rubricVerdict: "achieved" };
export const goalEvaluation: GoalEvaluation = evaluateGoal(goal, goalSegment, goalEvaluateOptions);

const goalCheckOutcome: GoalCheckOutcome = { verdict: "progressing", tokens: 12 };
export const goalOptions: PursueGoalOptions = {
  state: goal,
  runSegment: async (): Promise<GoalSegmentResult> => goalSegment,
  check: async () => goalCheckOutcome,
  onUpdate: (evaluation: GoalEvaluation) => void evaluation.reason,
  isCancelled: () => false,
  stallAfter: 2,
};
export const goalOutcome: Promise<PursueGoalResult> = pursueGoal(goalOptions);

// @ts-expect-error `GoalStatus` is the closed union, not string
export const notAGoalStatus: GoalStatus = "done";

// @ts-expect-error a criterion check is one of regex / must-include / rubric
export const notAGoalCheck: GoalCriterionCheck = { kind: "llm" };
