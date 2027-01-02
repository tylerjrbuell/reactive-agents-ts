import { describe, it, expect, beforeEach } from "bun:test";
import {
    _resetLocalProviderCachesForTesting,
    isUtilityPurpose,
    LOCAL_THINKING_FINAL_NUM_PREDICT,
    LOCAL_THINKING_INTERMEDIATE_NUM_PREDICT,
    resolveCompleteThinking,
    resolveOllamaNumPredict,
} from "../src/providers/ollama-thinking.js";
import {
    resolveThinking,
    widenNumPredictForThinking,
    THINKING_NUM_PREDICT_ALLOWANCE,
} from "../src/providers/local.js"; // @internal exports for test
import { resolveCapability } from "../src/capability-resolver.js";

const showCapable = { show: async (_opts: { model: string }) => ({ capabilities: ["thinking"] }) };
const showIncapable = { show: async (_opts: { model: string }) => ({ capabilities: ["tools"] }) };

// Process-global capability caches leak across files in one `bun test` run.
beforeEach(() => _resetLocalProviderCachesForTesting());

describe("local resolveThinking delegates tri-state, keeps async capability probe", () => {
    it("undefined → undefined (off)", async () => {
        expect(await resolveThinking(showCapable, "qwen3:14b-test-undef", undefined)).toBeUndefined();
    });
    it("true + capable → true", async () => {
        expect(await resolveThinking(showCapable, "qwen3:14b-test-capable", true)).toBe(true);
    });
    it("true + incapable → undefined (degrade, no throw)", async () => {
        const r = await resolveThinking(showIncapable, "granite3.3-test-incapable", true);
        expect(r).toBeUndefined();
    });
    // Off-switch fix (2026-10-23, introspective-harness probe): Ollama runs
    // thinking SERVER-SIDE when the `think` param is absent (bonsai-2:27b,
    // qwen3 family), so the old false→omit collapse silently ignored an
    // explicit thinking:false while widening +6000 tokens for it. Contract
    // now: false + capable → false (send think:false); false + non-capable →
    // undefined (omit — nothing to switch off; think:true errors there and a
    // false is pointless).
    it("false + capable → false (explicit think:false suppresses server-side thinking)", async () => {
        expect(await resolveThinking(showCapable, "qwen3:14b-test-offswitch", false)).toBe(false);
    });
    it("false + non-capable → undefined (param omitted, nothing to switch off)", async () => {
        expect(await resolveThinking(showIncapable, "granite3.3-test-offswitch", false)).toBeUndefined();
    });
    // Capability-record short-circuit: a resolved record answers the question
    // without the /api/show client probe — proven by pairing each record with
    // the CONTRADICTING show mock (record wins, probe never consulted).
    it("false + capable static-table record → false (probe not consulted)", async () => {
        const capable = resolveCapability("ollama", "qwen3:14b");
        expect(await resolveThinking(showIncapable, "record-capable-offswitch", false, capable)).toBe(false);
    });
    it("false + incapable static-table record → undefined (probe not consulted)", async () => {
        const incapable = resolveCapability("ollama", "cogito:14b");
        expect(await resolveThinking(showCapable, "record-incapable-offswitch", false, incapable)).toBeUndefined();
    });
    it("undefined + capable → undefined (server-side default preserved, no probe-driven opt-in)", async () => {
        expect(await resolveThinking(showCapable, "qwen3:14b-test-undef2", undefined)).toBeUndefined();
    });
});

// B2/P1 (2026-07-07): Ollama counts thinking tokens against num_predict and
// qwen3-family models think by default even with the `think` param omitted —
// flat caller budgets (2048/4096) starved the visible answer (empty-content
// done_reason=length turns; 113k wasted tokens across the qwen3:14b bench).
describe("widenNumPredictForThinking", () => {
    const thinking = { supportsThinkingMode: true };
    const plain = { supportsThinkingMode: false };

    it("undefined budget stays undefined (Ollama default cap)", () => {
        expect(widenNumPredictForThinking(undefined, true, thinking)).toBeUndefined();
    });
    it("explicit think:true widens", () => {
        expect(widenNumPredictForThinking(2048, true, plain)).toBe(2048 + THINKING_NUM_PREDICT_ALLOWANCE);
    });
    it("think omitted + thinking-capable model widens (default-on thinking)", () => {
        expect(widenNumPredictForThinking(4096, undefined, thinking)).toBe(4096 + THINKING_NUM_PREDICT_ALLOWANCE);
    });
    it("think omitted + non-thinking model stays flat", () => {
        expect(widenNumPredictForThinking(4096, undefined, plain)).toBe(4096);
    });
    it("capability without the flag stays flat", () => {
        expect(widenNumPredictForThinking(4096, undefined, {})).toBe(4096);
    });
    it("explicit think:false does NOT widen even on a capable model (off-switch pays nothing)", () => {
        expect(widenNumPredictForThinking(4096, false, thinking)).toBe(4096);
    });
});

describe("isUtilityPurpose & resolveCompleteThinking (Wave 7b)", () => {
    it("classifies extract, classify, verify as utility purposes and main turns as non-utility", () => {
        expect(isUtilityPurpose("extract")).toBe(true);
        expect(isUtilityPurpose("classify")).toBe(true);
        expect(isUtilityPurpose("verify")).toBe(true);
        expect(isUtilityPurpose("think")).toBe(false);
        expect(isUtilityPurpose("plan")).toBe(false);
        expect(isUtilityPurpose("synthesize")).toBe(false);
        expect(isUtilityPurpose(undefined)).toBe(false);
    });

    it("utility purposes default thinking off on capable models (even when configThinking is true)", async () => {
        for (const purpose of ["extract", "classify", "verify"] as const) {
            expect(await resolveCompleteThinking(showCapable, `qwen3:4b-util-${purpose}`, { purpose }, undefined)).toBe(false);
            expect(await resolveCompleteThinking(showCapable, `qwen3:4b-util-cfg-${purpose}`, { purpose }, true)).toBe(false);
        }
    });

    it("utility purposes omit think param on non-capable models", async () => {
        expect(await resolveCompleteThinking(showIncapable, "granite3.3-util-extract", { purpose: "extract" }, undefined)).toBeUndefined();
    });

    it("explicit request.thinking:true overrides utility default on capable models", async () => {
        expect(await resolveCompleteThinking(showCapable, "qwen3:4b-util-optin", { purpose: "extract", thinking: true }, undefined)).toBe(true);
    });

    it("explicit request.thinking:false suppresses thinking on main reasoning turns even when configThinking is true", async () => {
        expect(await resolveCompleteThinking(showCapable, "qwen3:4b-main-optout", { purpose: "think", thinking: false }, true)).toBe(false);
        expect(await resolveCompleteThinking(showCapable, "qwen3:4b-unset-optout", { thinking: false }, true)).toBe(false);
    });

    it("main reasoning turns preserve existing config/default behavior", async () => {
        for (const purpose of ["think", "plan", "synthesize", undefined] as const) {
            const tag = purpose ?? "unset";
            expect(await resolveCompleteThinking(showCapable, `qwen3:4b-main-undef-${tag}`, { purpose }, undefined)).toBeUndefined();
            expect(await resolveCompleteThinking(showCapable, `qwen3:4b-main-true-${tag}`, { purpose }, true)).toBe(true);
            expect(await resolveCompleteThinking(showCapable, `qwen3:4b-main-false-${tag}`, { purpose }, false)).toBe(false);
        }
    });

    it("forced tool call (toolChoice required + tools) preserves structured-default thinking policy", async () => {
        const forcedReq = {
            toolChoice: "required" as const,
            tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }],
        };
        expect(await resolveCompleteThinking(showCapable, "qwen3:4b-forced-undef", forcedReq, undefined)).toBe(false);
        expect(await resolveCompleteThinking(showCapable, "qwen3:4b-forced-cfg", forcedReq, true)).toBe(true);
    });
});

describe("resolveOllamaNumPredict — two-phase budget for local-tier thinking models", () => {
    const localThinking = { tier: "local", supportsThinkingMode: true };
    const localPlain = { tier: "local", supportsThinkingMode: false };
    const midThinking = { tier: "mid", supportsThinkingMode: true };
    const tools = [{ name: "web-search", description: "search", inputSchema: { type: "object", properties: {} } }];

    it("uses 1536 on intermediate tool-calling turns without explicit maxTokens (both complete and stream)", () => {
        expect(resolveOllamaNumPredict({ tools }, 4096, undefined, localThinking, true)).toBe(LOCAL_THINKING_INTERMEDIATE_NUM_PREDICT);
        expect(resolveOllamaNumPredict({ tools, purpose: "think" }, 4096, undefined, localThinking, false)).toBe(1536);
        expect(resolveOllamaNumPredict({ tools, purpose: "plan" }, 4096, true, localThinking, true)).toBe(1536);
    });

    it("uses 4096 on final synthesis or no-tool turns without explicit maxTokens", () => {
        expect(resolveOllamaNumPredict({ tools, purpose: "synthesize" }, 4096, undefined, localThinking, true)).toBe(LOCAL_THINKING_FINAL_NUM_PREDICT);
        expect(resolveOllamaNumPredict({}, 4096, undefined, localThinking, true)).toBe(4096);
        expect(resolveOllamaNumPredict({ tools: [] }, 4096, undefined, localThinking, false)).toBe(4096);
    });

    it("honors explicit request.maxTokens overrides (widened on complete, exact on stream)", () => {
        expect(resolveOllamaNumPredict({ tools, maxTokens: 2048 }, 4096, undefined, localThinking, true)).toBe(2048 + THINKING_NUM_PREDICT_ALLOWANCE);
        expect(resolveOllamaNumPredict({ tools, maxTokens: 2048 }, 4096, false, localThinking, true)).toBe(2048);
        expect(resolveOllamaNumPredict({ tools, maxTokens: 2048 }, 4096, undefined, localThinking, false)).toBe(2048);
    });

    it("leaves non-local, non-thinking, or think:false calls on the defaultMaxTokens path", () => {
        expect(resolveOllamaNumPredict({ tools }, 4096, undefined, localPlain, true)).toBe(4096);
        expect(resolveOllamaNumPredict({ tools }, 4096, undefined, midThinking, true)).toBe(4096 + THINKING_NUM_PREDICT_ALLOWANCE);
        expect(resolveOllamaNumPredict({ tools }, 4096, undefined, midThinking, false)).toBe(4096);
        expect(resolveOllamaNumPredict({}, 128, false, localThinking, true)).toBe(128);
        expect(resolveOllamaNumPredict({}, 128, false, localThinking, false)).toBe(128);
    });
});
