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
  JudgmentShadowOptions,
  McpOAuthOptions,
  OAuthTokenVerifier,
  PriceEntry,
  PricedUsage,
  PriceSource,
  ProviderName,
  RunSignalOption,
  ServeMcpRunOptions,
  WithProviderOptions,
} from "../../src/index.js";
import { addCost, EMPTY_COST_SUM, priceFor, priceUsage, sumCosts } from "../../src/index.js";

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
