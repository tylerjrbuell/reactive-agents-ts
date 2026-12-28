/**
 * shared/tool-execution.ts — Shared tool execution primitive.
 *
 * Extracted from reactive.ts (runToolObservation) and react-kernel.ts
 * (runKernelToolObservation). Both implementations were functionally identical
 * (~130 lines each). This module provides a single canonical implementation.
 *
 * Exports:
 *   - truncateForDisplay(result, maxChars) → string
 *   - executeToolCall(toolServiceOpt, toolRequest, config) → Effect<ToolExecutionResult>
 *
 * Note: `makeObservationResult` was moved to `kernel/utils/observation-helpers.ts`
 * in WS-3 Phase 3 (cycle 2 closure). Pure helpers don't belong to a capability.
 *
 * Internal helpers (not exported):
 *   - normalizeTripleQuotes(input) — Python-style """...""" → JSON string
 *   - normalizeObservation(toolName, result) — tool-specific output normalization
 *   - resolveToolArgs(toolService, toolRequest) — resolve raw ACTION args
 */
import { Effect, Option } from "effect";
import { ObservableLogger } from "@reactive-agents/observability";
import type { LogEvent } from "@reactive-agents/observability";
import { LLMService } from "@reactive-agents/llm-provider";
import type { ObservationResult } from "../../../types/observation.js";
import { makeObservationResult } from "../../utils/observation-helpers.js";
import { resolveEffectiveNumCtx, type ContextProfile } from "../../../context/context-profile.js";
import { shapeRecallRead } from "../attend/recall-read.js";
import {
  ToolNotFoundError,
  subAgentResultForDisplay,
  subAgentChildLedgerEntries,
  subAgentChildEnvelopes,
  setScratchpadBounded,
} from "@reactive-agents/tools";
import type { ResultCompressionConfig, SubAgentChildEnvelope } from "@reactive-agents/tools";
import { evaluateTransform } from "../../utils/tool-parsing.js";
import type { RunLedger } from "../../ledger/run-ledger.js";
import { nextToolResultKey, toolResultBudget, truncateForDisplay, type ToolSchema } from "../attend/tool-formatting.js";
import type { ObservationFidelitySignal } from "../attend/structured-envelope.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { gatewayComplete } from "../../llm-gateway.js";
import { extractDeliverableContent } from "../../utils/stream-parser.js";
import type { ToolServiceInstance } from "../../../kernel/state/kernel-state.js";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { EXTRACTION_SKIP_META_TOOLS, emitErrorSwallowed, emitLoadBearingFailure, errorTag, type ContentPart, type ToolCallFailureKind } from "@reactive-agents/core";
import { toolContentView } from "./tool-result-content.js";
import { getRecoveryHint } from "./recovery-hint.js";
import { compressOrDelegation, delegationChildFailed, renderChildResult } from "./delegation-result.js";
import { shellObservationText } from "./shell-observation.js";

// ── Result type ──────────────────────────────────────────────────────────────

/** Scratchpad entries a write moved to disk (`setScratchpadBounded`); rides the observation step as a `spilled` context change. */
export type ScratchpadSpills = ReturnType<typeof setScratchpadBounded>["spilled"];

/** The result of executing a single tool call. */
export interface ToolExecutionResult {
  readonly content: string;
  readonly observationResult: ObservationResult;
  readonly delegatedToolsUsed?: readonly string[];
  /**
   * When the tool result was compressed and auto-stored in the scratchpad,
   * this is the key under which the full result was saved (e.g. "_tool_result_1").
   * The kernel uses this to auto-forward the full content to the next iteration
   * so the model doesn't need to call recall to access the data.
   */
  readonly storedKey?: string;
}

// ── Configuration for executeToolCall ────────────────────────────────────────

export interface ToolExecutionConfig {
  readonly profile?: ContextProfile;
  readonly compression?: ResultCompressionConfig;
  readonly scratchpad?: Map<string, string>;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly iteration?: number;
  /**
   * The tool names EXPOSED to the model this turn (the LLM schema), not the
   * registry. A recovery hint may name a tool only if it appears here.
   */
  readonly exposedToolNames?: ReadonlySet<string>;
}

const emitObservationFidelity = (
  fidelity: ObservationFidelitySignal | undefined,
  toolName: string,
  taskId: string,
  iteration: number,
): Effect.Effect<void, never> =>
  fidelity
    ? emitGuardFired({
        taskId,
        iteration,
        guard: "observation_fidelity",
        outcome: "pass",
        reason: fidelity.reason,
        metadata: { cause: fidelity.cause, tool: toolName },
      })
    : Effect.void;

// ── Semantic memory persistence — REMOVED (Move 4, 2026-08) ───────────────────
// The kernel used to fork a daemon that embedded + SQLite-wrote every successful
// tool result into semantic memory. Retrieval was never wired: `MemorySearch
// service` (searchSemantic/searchVector/searchEpisodic) had ZERO callers in the
// loop, so the store was write-only — pure cost (embedding + SQLite, 8-12s on
// local models per the old comment) with no reader. Removed until a recall phase
// exists. The 4-layer memory infrastructure (packages/memory) is untouched; only
// this dead tool-observation write path is gone.

// ── Exported utilities ───────────────────────────────────────────────────────
//
// `makeObservationResult` lives in kernel/utils/observation-helpers.ts as of
// WS-3 Phase 3 (cycle 2 closure). It is re-imported above for the internal
// call sites in `executeToolCall` / `executeNativeToolCall` below.

function extractDelegatedToolsUsed(result: unknown): readonly string[] | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  const delegated = (result as { delegatedToolsUsed?: unknown }).delegatedToolsUsed;
  if (!Array.isArray(delegated)) return undefined;
  const toolNames = delegated.filter((toolName): toolName is string =>
    typeof toolName === "string" && toolName.length > 0,
  );
  return toolNames.length > 0 ? [...new Set(toolNames)] : undefined;
}

/**
 * The child ledger(s) off a sub-agent tool result (Wave C.2), narrowed back to a
 * RunLedger for the parent's ledger merge. The entries are already
 * provenance-stamped `sub-agent:<name>` by the executor. `subAgentChildLedgerEntries`
 * (from the tools boundary, where the shape lives) handles BOTH the single
 * `spawn-agent` result and the batch `spawn-agents` wrapper, so a parallel
 * dispatch's children all cross. Empty ⇒ undefined, so nothing enters
 * `stepToEntries` for an ordinary tool.
 */
function extractSubAgentLedger(result: unknown): RunLedger | undefined {
  const entries = subAgentChildLedgerEntries(result);
  return entries.length > 0 ? (entries as RunLedger) : undefined;
}

// Lives in attend/tool-formatting.ts; re-exported for the package index and tests.
export { truncateForDisplay };

/**
 * Single-line truncation for the status renderer's `→ tool ✗ ... — <error>`
 * line. A bare `.slice(0, n)` cut error text mid-word with no indication it
 * was cut (e.g. "Unable to connect. Is the computer ab"), reading as garbled
 * rather than truncated. Marks the cut with an ellipsis instead.
 */
export function truncateForStatusLine(text: string, maxChars = 120): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

// ── Private helpers ──────────────────────────────────────────────────────────

// The recovery hint lives in `recovery-hint.ts`; re-exported here because the
// package index and the existing tests import it from this module.
export { getRecoveryHint };


/**
 * Normalize Python-style triple-quoted strings ("""...""") to valid JSON strings.
 * Some models (e.g., cogito, smaller Ollama models) produce these in ACTION outputs.
 */
function normalizeTripleQuotes(input: string): string {
  return input.replace(/"""([\s\S]*?)"""/g, (_, content: string) => {
    const escaped = content
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
    return `"${escaped}"`;
  });
}

/**
 * Escape literal control characters (newlines, tabs, CRs) that appear inside
 * JSON string values. LLMs frequently produce JSON with unescaped newlines in
 * multi-line message content, which causes JSON.parse() to fail.
 *
 * Walks the string character-by-character, tracking whether we're inside a
 * JSON string (between unescaped double-quotes). Inside strings, replaces
 * literal \n → \\n, \r → \\r, \t → \\t.
 */
function repairJsonControlChars(json: string): string {
  let inString = false;
  let escaped = false;
  let result = "";
  for (let i = 0; i < json.length; i++) {
    const ch = json[i]!;
    if (escaped) {
      result += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      result += ch;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      result += ch;
      continue;
    }
    if (inString) {
      if (ch === "\n") { result += "\\n"; continue; }
      if (ch === "\r") { result += "\\r"; continue; }
      if (ch === "\t") { result += "\\t"; continue; }
    }
    result += ch;
  }
  return result;
}

/**
 * Strip markdown/HTML noise from web page content so the model's snippet
 * budget is spent on actual data (prices, names, dates) instead of image
 * tags and navigation chrome.  Zero LLM calls — pure regex.
 */
function cleanWebSnippet(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/!\[[^\]]*\]/g, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<img[^>]*>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Serialize a custom tool's raw return value for the model, failing loudly
 * and at the point of cause instead of downstream.
 *
 * `JSON.stringify` has two silent failure modes on a plain custom-tool
 * return: `undefined` stringifies to the JS value `undefined` (not the
 * string `"undefined"`), quietly turning `content` into a non-string that
 * breaks later string operations far from the actual cause; a circular
 * reference throws an uncaught generic `TypeError` with no tool-name context.
 * Both are caught here and turned into a named, typed observation failure
 * (`ok: false`) instead — visible to the model as a failed tool call, and
 * to a developer as a clear message naming the tool and the actual problem.
 *
 * `alreadyFailed` (the tool call's own `success` field is already `false`)
 * skips the `undefined`-specific message: an explicit failure with no
 * `result` payload is a normal, valid failure shape (e.g.
 * `{ success: false, error: "..." }`), not #58's bug (a nominally-successful
 * call whose return value silently can't be shown). Reproduces the exact
 * legacy value instead — `JSON.stringify(undefined)` evaluates to the JS
 * value `undefined`, not a string, despite the `string` return type; plan-
 * execute's grounded-terminal gate (and possibly other `??`-based fallbacks)
 * distinguish that from an empty string, so this preserves it precisely
 * rather than fixing an accidental typing gap this bundle isn't scoped to.
 */
function stringifyToolResultSafe(
  toolName: string,
  value: unknown,
  alreadyFailed: boolean,
): { readonly content: string; readonly ok: boolean; readonly parts?: readonly ContentPart[] } {
  // Typed tool content (Plan 9 Phase 4 stage E): the text view is the content; parts ride along.
  const view = toolContentView(value);
  if (view) return { content: view.text, ok: true, ...(view.parts ? { parts: view.parts } : {}) };
  if (value === undefined) {
    return alreadyFailed
      ? { content: undefined as unknown as string, ok: true }
      : {
          content: `[Tool result error: "${toolName}" returned undefined — tools must return a JSON-serializable value]`,
          ok: false,
        };
  }
  try {
    return { content: JSON.stringify(subAgentResultForDisplay(value)), ok: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      content: `[Tool result error: "${toolName}" returned a non-JSON-serializable value (${detail}) — tools must return a JSON-serializable value]`,
      ok: false,
    };
  }
}

/**
 * True when a code-execute payload says the code did not run
 * (`{ executed: false, error }`). The handler resolves normally on that
 * branch, so the tool service reports success; without this check the call
 * reached the trace as tool-call-end ok:true and failure counting saw a win.
 * Accepts the raw object or its JSON string.
 */
function codeDidNotExecute(toolName: string, value: unknown): boolean {
  if (toolName !== "code-execute") return false;
  let payload: unknown = value;
  if (typeof value === "string") {
    try {
      payload = JSON.parse(value);
    } catch {
      return false;
    }
  }
  return typeof payload === "object" && payload !== null && (payload as { executed?: unknown }).executed === false;
}

/**
 * True when a tool's own payload says nothing ran: `{ executed: false }` with
 * no `exitCode` (no process ran, so there is no exit status). code-execute
 * returns this for input refused before execution (shell input, an
 * unsupported language, no python3). Code that ran and failed carries an
 * exit code and is not matched. Accepts the raw object or its JSON string.
 */
function payloadSaysNothingRan(value: unknown): boolean {
  let payload: unknown = value;
  if (typeof value === "string") {
    try {
      payload = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (typeof payload !== "object" || payload === null) return false;
  return Reflect.get(payload, "executed") === false && !("exitCode" in payload);
}

/** True for the tool service's typed "no such tool" failure: the call never reached a handler. */
const isToolNotFound = (e: unknown): boolean =>
  typeof e === "object" && e !== null && Reflect.get(e, "_tag") === "ToolNotFoundError";

/**
 * Normalize tool-specific raw output to compact semantic representations.
 */
function normalizeObservation(toolName: string, result: string, exposedTools?: ReadonlySet<string>): string {
  try {
    const parsed = JSON.parse(result) as Record<string, unknown>;

    if (toolName === "file-write" && parsed.written === true) {
      // I8 (2026-10-24): surface the RESOLVED absolute path the tool actually
      // wrote to. Pre-fix truncated to `./basename`, hiding intermediate dirs
      // and making a file landed in the wrong directory look like a success
      // ("dishonest success" vector). The tools payload (file-operations.ts)
      // now returns the resolved path; keep it verbatim here.
      const rawPath = String(parsed.path ?? "file");
      return `✓ Written to ${rawPath}`;
    }

    if (toolName === "file-edit" && parsed.edited === true) {
      const rawPath = String(parsed.path ?? "file");
      const replacements = typeof parsed.replacements === "number" ? parsed.replacements : 1;
      return `✓ Edited ${rawPath} (${replacements} replacement${replacements === 1 ? "" : "s"})`;
    }

    if (toolName === "code-execute" && parsed.executed === false) {
      // Was a generic "unavailable — compute from first principles" regardless
      // of cause, discarding `parsed.error` (always populated by
      // code-execution.ts on this branch) — masking a real syntax/runtime
      // error from the model that generated the code and denying it any
      // chance to see what actually broke and fix it (2026-07-30: the
      // masked message read as a permanent capability gap, not the transient,
      // self-correctable code bug it actually was).
      const detail = String(parsed.error ?? "unknown error");
      // Shell input (2026-11-06): not a code bug; name shell-execute only if exposed.
      if (parsed.shellCommand === true) {
        const next = exposedTools?.has("shell-execute") ? "Run shell commands with shell-execute." : "No shell tool is available in this run.";
        return `[code-execute did not run: ${detail}] ${next}`;
      }
      // Truth item 3 (2026-11-06): the old tail told the model to fall back on
      // recall with manual extraction. No stored key exists for a failed
      // execution, so a keyless recall call is the blind-recall lure the
      // overflow gate removes recall to prevent.
      return `[Code execution failed: ${detail}] Fix the code and retry.`;
    }

    if (toolName === "web-search" && Array.isArray(parsed.results)) {
      const lines = (parsed.results as Array<{ title?: string; url?: string; content?: string }>)
        .slice(0, 5)
        .map((r, i) => {
          const header = `${i + 1}. ${r.title ?? "result"}: ${r.url ?? ""}`;
          const snippet = cleanWebSnippet(r.content?.trim() ?? "");
          return snippet ? `${header}\n   ${snippet.slice(0, 300)}` : header;
        })
        .join("\n");
      return lines || result;
    }

    if (toolName === "http-get" && typeof parsed.body === "string") {
      return cleanWebSnippet(parsed.body);
    }

    if (toolName === "shell-execute" && typeof parsed === "object" && parsed !== null) {
      // Stderr is part of a command's outcome on success too: `bun test`
      // prints its banner on stdout and its results on stderr, so dropping
      // stderr on exit 0 left the model unable to confirm a pass. The text is
      // the shared shell result contract (core `renderShellResult`); the
      // compression step after this one bounds it per stream.
      return shellObservationText(parsed) ?? result;
    }

    if (typeof parsed.subAgentName === "string" && typeof parsed.summary === "string") {
      // The child's whole answer: this is the primary handoff the parent
      // reasons over (the display path bounds it by the context window).
      return renderChildResult(parsed, String(parsed.summary));
    }
  } catch {
    // Not JSON — return as-is
  }
  return result;
}

/**
 * Resolve tool arguments from the raw ACTION string.
 * Handles JSON objects, malformed JSON, and plain string → first-param mapping.
 */
function resolveToolArgs(
  toolService: ToolServiceInstance,
  toolRequest: { tool: string; input: string },
): Effect.Effect<Record<string, unknown>, never> {
  const trimmed = normalizeTripleQuotes(toolRequest.input.trim());

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    // Escape literal newlines/tabs/CRs inside JSON string values —
    // LLMs often produce unescaped control characters that break JSON.parse.
    const repaired = repairJsonControlChars(trimmed);
    try {
      const parsed = JSON.parse(repaired);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return Effect.succeed(parsed as Record<string, unknown>);
      }
    } catch {
      return toolService
        .getTool(toolRequest.tool)
        .pipe(
          Effect.flatMap((toolDef) => {
            const requiredParams = toolDef.parameters.filter(
              (p: { required?: boolean }) => p.required,
            );
            if (requiredParams.length > 1) {
              const paramNames = requiredParams.map((p: { name: string }) => p.name).join(", ");
              return Effect.succeed({
                _parseError: true,
                error: `Malformed JSON for tool "${toolRequest.tool}". Expected JSON with keys: ${paramNames}. Got: ${trimmed.slice(0, 100)}...`,
              } as Record<string, unknown>);
            }
            const firstParam = requiredParams[0] ?? toolDef.parameters[0];
            return Effect.succeed(
              firstParam
                ? ({ [firstParam.name]: trimmed } as Record<string, unknown>)
                : ({ input: trimmed } as Record<string, unknown>),
            );
          }),
          Effect.catchAll(() =>
            Effect.succeed({ input: trimmed } as Record<string, unknown>),
          ),
        );
    }
  }

  return toolService
    .getTool(toolRequest.tool)
    .pipe(
      Effect.map((toolDef) => {
        const firstParam =
          toolDef.parameters.find((p: { required?: boolean }) => p.required) ??
          toolDef.parameters[0];
        if (firstParam) {
          return { [firstParam.name]: trimmed } as Record<string, unknown>;
        }
        return { input: trimmed } as Record<string, unknown>;
      }),
      Effect.catchAll(() =>
        Effect.succeed({ input: trimmed } as Record<string, unknown>),
      ),
    );
}

// ── Main exported function ───────────────────────────────────────────────────

/**
 * Execute a single tool call and produce a structured observation.
 *
 * Replaces both `runToolObservation` (reactive.ts) and
 * `runKernelToolObservation` (react-kernel.ts) with a single implementation.
 *
 * Handles:
 * - Scratchpad-read short-circuit for auto-stored tool results
 * - ToolService unavailable graceful fallback
 * - Argument resolution (JSON, malformed JSON, plain string)
 * - Tool-specific output normalization
 * - Pipe transforms (| transform: <expr>)
 * - Structured compression / auto-preview
 * - Error enrichment with expected parameter schema
 */
export function executeToolCall(
  toolServiceOpt: Option.Option<ToolServiceInstance>,
  toolRequest: { tool: string; input: string; transform?: string },
  config: ToolExecutionConfig,
): Effect.Effect<ToolExecutionResult, never> {
  const {
    profile,
    compression: compressionConfig,
    scratchpad: scratchpadStore,
    agentId,
    sessionId,
  } = config;

  if (Option.isNone(toolServiceOpt)) {
    const content = `[Tool "${toolRequest.tool}" requested but ToolService is not available — add .withTools() to agent builder]`;
    return Effect.succeed({
      content,
      observationResult: makeObservationResult(toolRequest.tool, false, content),
    });
  }

  const toolService = toolServiceOpt.value;

  const emitLog = (event: LogEvent): Effect.Effect<void, never> =>
    Effect.serviceOption(ObservableLogger).pipe(
      Effect.flatMap((opt) =>
        opt._tag === "Some"
          ? opt.value.emit(event).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/act/tool-execution.ts:427", tag: errorTag(err) })))
          : Effect.void
      )
    );

  return Effect.gen(function* () {
    const args = yield* resolveToolArgs(toolService, toolRequest);

    const toolStart = Date.now();
    yield* emitLog({ _tag: "tool_call", tool: toolRequest.tool, iteration: 0, timestamp: new Date() });

    const result: ToolExecutionResult = yield* toolService
      .execute({
        toolName: toolRequest.tool,
        arguments: args,
        agentId: agentId ?? "reasoning-agent",
        sessionId: sessionId ?? "reasoning-session",
      })
      .pipe(
        Effect.flatMap((r) => Effect.gen(function* () {
          const delegatedToolsUsed = extractDelegatedToolsUsed(r.result);
          // Wave C.2 — same display-trimming as executeNativeToolCall below: a
          // sub-agent tool result carries the child's stamped `childRunLedger`,
          // which must never reach the model (large, noise, and — since the
          // ledger's tool-invocation entries echo original task args verbatim —
          // capable of spuriously re-matching an unrelated later scenario/guard
          // on whatever consumes this text, e.g. a deterministic test provider's
          // own pending pattern cursor). `executeNativeToolCall` was fixed for
          // this; this sibling function serializes the same `SubAgentResult`
          // shape and was missed.
          const stringified =
            typeof r.result === "string"
              ? { content: r.result, ok: true }
              : stringifyToolResultSafe(toolRequest.tool, r.result, r.success === false);
          const resultOk =
            r.success !== false && stringified.ok && !codeDidNotExecute(toolRequest.tool, r.result) && !delegationChildFailed(r.result);
          const normalized = normalizeObservation(toolRequest.tool, stringified.content, config?.exposedToolNames);
          // Wave 5.3: child completion envelopes ride the observation (NOT the
          // display text) so the parent terminal can join them worst-of. Empty
          // for non-delegation results — no special-casing by callers.
          const childEnvelopes = subAgentChildEnvelopes(r.result);

          // Pipe transform — evaluate in-process, inject only transformed result
          if (toolRequest.transform && (compressionConfig?.codeTransform ?? true)) {
            let parsed: unknown = normalized;
            try {
              parsed = JSON.parse(normalized);
            } catch {
              /* use string */
            }
            const transformed = evaluateTransform(toolRequest.transform, parsed);
            if ((compressionConfig?.autoStore ?? true) && scratchpadStore) {
              const key = nextToolResultKey(scratchpadStore);
              setScratchpadBounded(scratchpadStore, key, normalized, sessionId ?? "reasoning-session");
            }
            const isSuccess = resultOk && !transformed.startsWith("[Transform error:");
            return {
              content: transformed,
              observationResult: makeObservationResult(toolRequest.tool, isSuccess, transformed, {
                delegatedToolsUsed,
                ...(childEnvelopes.length > 0 ? { childEnvelopes } : {}),
              }),
              delegatedToolsUsed,
            } satisfies ToolExecutionResult;
          }

          // Structured compression / auto-preview (tier-adaptive)
          const budget = toolResultBudget(toolRequest.tool, compressionConfig?.budget ?? profile?.toolResultMaxChars ?? 800, profile?.maxTokens);
          const previewItems = compressionConfig?.previewItems ?? profile?.toolResultPreviewItems ?? 3;
          const autoStore = compressionConfig?.autoStore ?? true;
          const compressed = compressOrDelegation(r.result, normalized, toolRequest.tool, budget, previewItems, scratchpadStore, profile?.maxTokens);
          if (autoStore && compressed.stored && scratchpadStore) {
            setScratchpadBounded(
              scratchpadStore,
              compressed.stored.key,
              compressed.stored.value,
              sessionId ?? "reasoning-session",
            );
          }
          const content = compressed.finish?.(compressed.content) ?? compressed.content;
          yield* emitObservationFidelity(
            compressed.fidelity,
            toolRequest.tool,
            config.taskId ?? sessionId ?? "reasoning-session",
            config.iteration ?? 0,
          );
          return {
            content,
            observationResult: makeObservationResult(toolRequest.tool, resultOk, content, {
              delegatedToolsUsed,
              ...(childEnvelopes.length > 0 ? { childEnvelopes } : {}),
            }),
            delegatedToolsUsed,
            storedKey: compressed.stored?.key,
          } satisfies ToolExecutionResult;
        })),
        Effect.catchAll((e) => {
          const msg =
            e instanceof Error
              ? e.message
              : typeof e === "object" && e !== null && "message" in e
                ? String((e as { message: unknown }).message)
                : String(e);
          const hint = getRecoveryHint(toolRequest.tool, msg, config?.exposedToolNames);
          return toolService.getTool(toolRequest.tool).pipe(
            Effect.map((toolDef) => {
              // With the tool's own schema, an argument rejection gets the
              // path-addressed shape (recovery-schema.ts), as the native path does.
              const schemaHint = getRecoveryHint(toolRequest.tool, msg, config?.exposedToolNames, {
                name: toolRequest.tool,
                description: "",
                parameters: toolDef.parameters,
              });
              const paramHints = toolDef.parameters
                .map((p) => `"${p.name}": "${p.type}${p.required ? ", required" : ", optional"}"`)
                .join(", ");
              const content = `[Tool error: ${msg}${schemaHint}] Expected: ${toolRequest.tool}({${paramHints}})`;
              return {
                content,
                observationResult: makeObservationResult(toolRequest.tool, false, content),
              } satisfies ToolExecutionResult;
            }),
            Effect.catchAll(() => {
              const content = `[Tool error: ${msg}${hint}]`;
              return Effect.succeed({
                content,
                observationResult: makeObservationResult(toolRequest.tool, false, content),
              } satisfies ToolExecutionResult);
            }),
          );
        }),
      );

    yield* emitLog({
      _tag: "tool_result",
      tool: toolRequest.tool,
      duration: Date.now() - toolStart,
      status: result.observationResult.success ? "success" : "error",
      error: result.observationResult.success ? undefined : truncateForStatusLine(result.observationResult.displayText),
      timestamp: new Date(),
    });

    return result;
  }).pipe(
    Effect.catchAll((e) => {
      const content = `[Unexpected error executing tool: ${String(e)}]`;
      return Effect.succeed({
        content,
        observationResult: makeObservationResult(toolRequest.tool, false, content),
      } satisfies ToolExecutionResult);
    }),
  );
}

// ── Native function calling execution ─────────────────────────────────────────

/**
 * Execute a single native function call (structured tool_use from the LLM).
 *
 * Unlike `executeToolCall` which handles text-based ACTION parsing, argument
 * repair, and malformed JSON recovery, this function receives pre-parsed
 * arguments directly from the provider's tool_use response. It runs the tool
 * through ToolService and normalizes the result.
 *
 * Returns `{ content, success }` — never fails (errors are caught and surfaced
 * as content strings so the LLM can reason about them).
 */
export function executeNativeToolCall(
  toolService: ToolServiceInstance,
  toolCall: ToolCallSpec,
  agentId: string,
  sessionId: string,
  config?: {
    compression?: ResultCompressionConfig;
    scratchpad?: Map<string, string>;
    /** Tier profile — supplies default budget when compression.budget unset. */
    profile?: ContextProfile;
    /**
     * The tool names EXPOSED to the model this turn (the LLM schema), not the
     * registry. A recovery hint may name a tool only if it appears here.
     */
    exposedToolNames?: ReadonlySet<string>;
    /**
     * The called tool's schema as exposed to the model this turn. A failure
     * that rejected the call's arguments shows this parameter shape in its hint.
     */
    toolSchema?: ToolSchema;
    /**
     * Optional caller-supplied transform applied to the raw stringified tool
     * result BEFORE normalizeObservation/compression. plan-execute binds its
     * `sanitizeToolOutput` here so action-tool args/recipients are stripped
     * from the compressed preview that feeds its tool-less downstream prompts.
     * Kernel callers omit it (normalizeObservation already covers their needs).
     */
    preprocess?: (raw: string) => string;
    /** Characters the conversation already holds; bounds a full recall read (attend/recall-read.ts). */
    contextUsedChars?: number;
    taskId?: string;
    iteration?: number;
  },
): Effect.Effect<{ content: string; parts?: readonly ContentPart[]; success: boolean; storedKey?: string; delegatedToolsUsed?: readonly string[]; subAgentLedger?: RunLedger; childEnvelopes?: readonly SubAgentChildEnvelope[]; extractedFact?: string; fullContent?: string; spilled?: ScratchpadSpills; notExecuted?: boolean; failureKind?: ToolCallFailureKind }, never> {
  return toolService
    .execute({
      toolName: toolCall.name,
      arguments: toolCall.arguments,
      agentId,
      sessionId,
    })
    .pipe(
      Effect.map((r) => {
        const delegatedToolsUsed = extractDelegatedToolsUsed(r.result);
        // Wave C.2 — a sub-agent tool result carries the child's stamped ledger;
        // pull it before the result is stringified so the parent's kernel can
        // merge it into its own ledger under `sub-agent:<name>`.
        const subAgentLedger = extractSubAgentLedger(r.result);
        // Wave 5.3 — same pull for the child's completion envelope(s): single
        // or batch, flattened by subAgentChildEnvelopes. Empty for
        // non-delegation results.
        const childEnvelopes = subAgentChildEnvelopes(r.result);
        // The child ledger crossed on `r.result`, but the MODEL must not see it
        // (large, noise); serialize the display-trimmed result instead.
        const rawError = "error" in r && typeof r.error === "string" && r.error.length > 0 ? r.error : undefined;
        const stringified: ReturnType<typeof stringifyToolResultSafe> =
          r.success === false && rawError !== undefined && (r.result === null || r.result === undefined)
            ? { content: rawError, ok: false }
            : typeof r.result === "string"
              ? { content: r.result, ok: true }
              : stringifyToolResultSafe(toolCall.name, r.result, r.success === false);
        let content = stringified.content;
        if (config?.preprocess) content = config.preprocess(content);
        const success =
          r.success !== false && stringified.ok && !codeDidNotExecute(toolCall.name, r.result) && !delegationChildFailed(r.result);

        // Apply tool-specific normalization (HTML stripping for http-get, etc.)
        content = normalizeObservation(toolCall.name, content, config?.exposedToolNames);

        // Deterministic fact extraction on RAW (normalized) content — before compression.
        // Captures dollar amounts, percentages, and source URLs that would otherwise be
        // lost when the compressor truncates to ~800 chars.
        const extractedFact = success
          ? extractFactDeterministic(
              toolCall.name,
              (toolCall.arguments as Record<string, unknown>) ?? {},
              content,
            )
          : undefined;

        // Full normalized (post-preprocess, pre-compress) content. plan-execute's
        // synthesis step needs the complete data, not the compressed preview.
        const fullContent = content;

        // A full recall read returns the stored content up to the remaining
        // context, or names the size and the next section: never a compressed,
        // re-stored preview (trace 01M7TERZAVP2RS489WEBJ3HY7H).
        const recallRead = toolCall.name === "recall" && success
          ? shapeRecallRead({
              toolArgs: toolCall.arguments, toolResult: content, scratchpad: config?.scratchpad,
              windowTokens: config?.profile ? resolveEffectiveNumCtx(config.profile) : undefined,
              usedChars: config?.contextUsedChars,
            })
          : undefined;
        if (recallRead !== undefined) content = recallRead;

        // Apply result compression for large outputs
        let storedKey: string | undefined;
        let spilled: ScratchpadSpills = [];
        let fidelity: ObservationFidelitySignal | undefined;
        if (config?.compression && recallRead === undefined) {
          // A recall read gets a window-bounded budget, not the per-result one (R1).
          const budget = toolResultBudget(toolCall.name, config.compression.budget ?? config.profile?.toolResultMaxChars ?? 800, config.profile?.maxTokens);
          const previewItems = config.compression.previewItems ?? config.profile?.toolResultPreviewItems ?? 5;
          const compressed = compressOrDelegation(r.result, content, toolCall.name, budget, previewItems, config.scratchpad, config.profile?.maxTokens);
          fidelity = compressed.fidelity;
          content = compressed.content;
          if (compressed.stored) {
            storedKey = compressed.stored.key;
            if (config.scratchpad) {
              spilled = setScratchpadBounded(config.scratchpad, compressed.stored.key, compressed.stored.value, sessionId).spilled;
            }
          }

          // In FC mode, clean up the compressed content for native message format:
          // replace the verbose [STORED: ...] header with a clean preview header
          // and strip every recall/storage hint variant. 2026-08-16: this used to
          // strip the hint then unconditionally re-add the exact same text two
          // lines later — dead code, the strip never survived. Removed the re-add
          // rather than the strip: grounding is no longer advisory-text-dependent
          // now that the exit gate's unconsumed-evidence redirect
          // (decide/termination-signals.ts) deterministically shows the full
          // stored content before an answer is accepted, so
          // this hint was never load-bearing for correctness — only for the
          // model's (measured-unreliable) choice to call recall() proactively.
          const previewLabel = compressed.continuation === undefined ? "complete preview" : "compressed preview";
          content = content
            .replace(/^\[STORED: [^\]]+\]\n?/m, `[${toolCall.name} result — ${previewLabel}]\n`)
            .replace(/— use recall\((?:\{"key"\s*:\s*)?"[^"]+"[^\n]*/g, "")
            .replace(/— call recall[^\n]*/g, "")
            .replace(/— full text is stored[^\n]*/g, "")
            .replace(/— full data is stored[^\n]*/g, "")
            .replace(/— full object is stored[^\n]*/g, "")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
          if (compressed.continuation !== undefined) {
            content = content.replace(/✓ Preview (?:covers|includes|is complete)[^\n]*/g, "").trim();
          }
          // A cut preview keeps ONE way to the rest (`CompressResult.continuation`;
          // trace 01M94N20KBZXPEPF9SWPAXRF0A: with no key the model re-read files
          // through code-execute). `recall` is named only when it is in the toolbox.
          if (compressed.continuation !== undefined && storedKey !== undefined) {
            content +=
              config.exposedToolNames?.has("recall") === true
                ? `\n[preview only; full result stored as "${storedKey}". Read the rest with ${compressed.continuation}]`
                : `\n[preview only; full result stored as "${storedKey}"]`;
          }
          // Last, so a shell result still ends with its stderr section and exit code.
          if (compressed.finish !== undefined) content = compressed.finish(content);
        }

        // The tool's own report that nothing ran (open-work.ts owes no work for it).
        const notExecuted = !success && payloadSaysNothingRan(r.result);
        // The tool's typed failure kind (ToolOutput.failureKind), kept only on a failed call.
        const failureKind = success ? undefined : r.failureKind;
        return { content, ...(stringified.parts ? { parts: stringified.parts } : {}), success, ...(notExecuted ? { notExecuted: true } : {}), ...(failureKind !== undefined ? { failureKind } : {}), storedKey, delegatedToolsUsed,...(subAgentLedger ? { subAgentLedger } : {}), ...(childEnvelopes.length > 0 ? { childEnvelopes } : {}), extractedFact, fullContent, ...(spilled.length > 0 ? { spilled } : {}), _fidelity: fidelity };
      }),
      Effect.tap((out) =>
        emitObservationFidelity(out._fidelity, toolCall.name, config?.taskId ?? sessionId, config?.iteration ?? 0),
      ),
      Effect.map(({ _fidelity: _drop, ...out }) => out),
      Effect.catchAll((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        // ToolNotFoundError carries availableTools — surface them so the model can self-correct.
        const available = e instanceof ToolNotFoundError ? e.availableTools : undefined;
        if (available && available.length > 0 && msg.includes("not found")) {
          // Always name the ACTUAL available tools — the previous heuristic
          // narrowed the suggestion to search/fetch-named tools whenever any
          // existed, regardless of what the model was trying to do. A model
          // hallucinating `typescript-checker`/`code-fixes` got steered
          // toward `web-search`/`http-get` (irrelevant) instead of being told
          // about the `code-execute`/`file-write` it actually had, and burned
          // its whole retry budget re-hallucinating tool names with no way to
          // recover. Live-model QA, 2026-08-16 (rw-8, cogito:8b): 5 failed
          // tool calls across 3 plan-refinement cycles, task shipped a false
          // "completed" claim at 0% accuracy.
          const suggestion = `Available tools include: ${available.slice(0, 5).join(", ")}.`;
          return Effect.succeed({
            content: `[Tool error: ${msg}. ${suggestion} Use EXACT tool names from the system prompt.]`,
            success: false,
            notExecuted: true,
          });
        }
        // The recovery hint used to fire only on the legacy text-parse path,
        // so every capable model (native FC is the default) got a bare errno
        // and no next step. This is the one channel that reaches the model's
        // context — steps and control flow cannot make it smarter, a better
        // tool_result can.
        return Effect.succeed({
          content: `[Tool error: ${msg}${getRecoveryHint(toolCall.name, msg, config?.exposedToolNames, config?.toolSchema)}]`,
          success: false,
          // A tool not on the surface never reached a handler: nothing ran.
          ...(isToolNotFound(e) ? { notExecuted: true } : {}),
        });
      }),
    );
}

// ── Deterministic observation fact extraction (zero LLM calls) ───────────────

/**
 * Deterministic fact extraction from raw tool output.
 * Runs BEFORE compression. Zero LLM calls.
 * Extracts: dollar amounts, percentages, URLs (for source attribution).
 * Returns a one-liner or undefined if no structured data found.
 */
export function extractFactDeterministic(
  toolName: string,
  args: Record<string, unknown>,
  rawResult: string,
): string | undefined {
  if (!rawResult || !rawResult.trim()) return undefined;

  // Tool context from args
  const query = String(
    args.query ?? args.url ?? args.input ?? args.q ?? args.search ?? "",
  )
    .slice(0, 60)
    .trim();

  // Extract dollar amounts (prices, values) — pick first occurrences
  const dollarMatches = rawResult.match(/\$[\d,]+\.?\d*/g) ?? [];

  // Extract percentages
  const pctMatches = rawResult.match(/[+-]?\d+\.?\d*%/g) ?? [];

  // Extract first URL for source attribution
  const urlMatch = rawResult.match(/https?:\/\/([^/\s)\]]+)/);
  const source = urlMatch ? urlMatch[1] : undefined;

  if (dollarMatches.length === 0 && pctMatches.length === 0) return undefined;

  // Build the fact string
  const parts: string[] = [];
  if (dollarMatches.length > 0) {
    // Include up to 2 dollar amounts to capture things like "price $X, market cap $Y"
    parts.push(dollarMatches.slice(0, 2).join(", "));
  }
  if (pctMatches.length > 0) {
    parts.push(pctMatches[0]!);
  }

  const queryPart = query ? `('${query}')` : "";
  const sourceSuffix = source ? ` (source: ${source})` : "";
  return `${toolName}${queryPart}: ${parts.join(", ")}${sourceSuffix}`;
}

// ── LLM-based observation fact extraction ─────────────────────────────────────

const EXTRACTION_INPUT_LIMIT = 2000;

/** Reasoning-preamble phrases that indicate leaked monologue rather than extracted facts (Item 289 / B5). */
const EXTRACTION_PREAMBLE_RE =
  /^(?:(?:okay|alright|sure|well)[,.\s]+)?(?:the user wants me to|let me (?:look at|check|examine|extract|read|analyze|review|see)|i need to extract|i'll extract|here(?:'s| is) my (?:thought|reasoning|analysis))\b/i;

/**
 * Run a lightweight LLM pass to extract key facts from a raw tool result.
 * Returns the extracted bullet-list string, or undefined if extraction fails
 * or is skipped. Skips meta-tools whose output is already compact.
 */
export function extractObservationFacts(
  toolName: string,
  rawResult: string,
  args: Record<string, unknown>,
  compressionBudget: number,
  traceContext?: { taskId?: string; iteration?: number },
): Effect.Effect<string | undefined, never, LLMService> {
  if (EXTRACTION_SKIP_META_TOOLS.has(toolName)) return Effect.succeed(undefined);
  if (rawResult.length <= compressionBudget) return Effect.succeed(undefined);

  const truncatedInput = rawResult.length > EXTRACTION_INPUT_LIMIT
    ? rawResult.slice(0, EXTRACTION_INPUT_LIMIT) + `\n[...${rawResult.length - EXTRACTION_INPUT_LIMIT} chars truncated]`
    : rawResult;

  const argsStr = Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");

  return Effect.gen(function* () {
    const llm = yield* LLMService;
    const response = yield* gatewayComplete(llm, { purpose: "extract", budgetClass: "terse" }, {
      messages: [{
        role: "user",
        content: [
          `Extract the key data points from this tool result. Return ONLY a concise bullet list of facts (numbers, names, prices, dates, URLs). No commentary or explanation.`,
          ``,
          `Tool: ${toolName}(${argsStr})`,
          `Result:`,
          truncatedInput,
        ].join("\n"),
      }],
      temperature: 0,
      ...(traceContext ? { traceContext } : {}),
    });

    // Never rescue <think> monologue into observations (Item 289 / B5): if
    // visible content is empty or starts with reasoning preamble, return
    // undefined so the caller falls back to the deterministic compressed preview.
    const extracted = extractDeliverableContent(response);
    if (extracted.length === 0 || EXTRACTION_PREAMBLE_RE.test(extracted)) return undefined;

    return extracted;
  }).pipe(
    Effect.catchAll(() => Effect.succeed(undefined)),
  );
}
