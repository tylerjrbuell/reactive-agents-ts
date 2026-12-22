/**
 * governance/post-tool-verify.ts — opt-in, zero-token deterministic post-tool
 * verification hook at the `ToolService` boundary (verify-then-commit).
 *
 * Consulted inside `ToolService.execute` via `Effect.serviceOption(PostToolVerifyGate)`
 * ONLY when:
 *   1. A `PostToolVerifyGate` layer is provided (default off — zero overhead when absent);
 *   2. The underlying tool handler succeeded (`success === true`).
 *
 * Strictly deterministic and zero-token: never invoke LLM calls from a verifier.
 * A `"fail"` outcome (default) converts the `ToolOutput` into a structured failure
 * (`success: false`, `failureKind: "failed"`, `error`, `reason`, `suggestion`) so the
 * model sees the concrete mutation error immediately on the same iteration.
 * A `"warn"` outcome keeps `success: true` and attaches a crisp `[postToolVerify warning]`
 * note to the output. Verifier crashes, defects, timeouts, or malformed outcomes are
 * caught fail-safe so verification never crashes `ToolService` (fiber interruption is
 * always preserved).
 */
import { readFileSync } from "node:fs";
import { Cause, Context, Effect, Layer } from "effect";
import { matchToolPolicyPattern } from "./tool-policy-gate.js";
import type { ToolOutput } from "../types.js";

/** Severity of a failed post-tool verification check. Defaults to `"fail"`. */
export type PostToolVerifySeverity = "warn" | "fail";

/** Result returned by a deterministic {@link PostToolVerifyHook}. */
export type PostToolVerifyOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** Concrete deterministic explanation of what failed verification. */
      readonly reason: string;
      /** Optional actionable fix guidance surfaced directly to the model. */
      readonly suggestion?: string;
      /** `"fail"` (default) marks the tool call failed; `"warn"` appends a warning note. */
      readonly severity?: PostToolVerifySeverity;
    };

/** Context handed to a {@link PostToolVerifyHook} after a tool succeeds. */
export interface PostToolVerifyContext {
  /** Canonical name of the tool that executed. */
  readonly toolName: string;
  /** Validated arguments passed to the tool handler. */
  readonly args: Record<string, unknown>;
  /** Successful `ToolOutput` produced by the tool prior to verification. */
  readonly result: ToolOutput;
  /** Agent ID from `ToolInput`, when available. */
  readonly agentId?: string;
  /** Session ID from `ToolInput`, when available. */
  readonly sessionId?: string;
}

/**
 * Deterministic, zero-token post-tool verification callback.
 *
 * May return either a synchronous {@link PostToolVerifyOutcome} or an
 * `Effect.Effect<PostToolVerifyOutcome, never>`.
 */
export type PostToolVerifyHook = (
  ctx: PostToolVerifyContext,
) => Effect.Effect<PostToolVerifyOutcome, never> | PostToolVerifyOutcome;

/** Scoped post-tool verification rule with optional tool glob or predicate filter. */
export interface PostToolVerifyRule {
  /** Optional diagnostic name for this rule. */
  readonly name?: string;
  /**
   * Exact tool name or `*` wildcard glob pattern (e.g. `"file-write"`, `"mcp/*"`).
   * Omit to match all tools.
   */
  readonly toolPattern?: string;
  /** Optional deterministic predicate; when provided, `verify` runs only if this returns `true`. */
  readonly match?: (ctx: PostToolVerifyContext) => boolean;
  /** Deterministic zero-token verifier hook. */
  readonly verify: PostToolVerifyHook;
}

/** Configuration accepted by {@link createPostToolVerifier} and {@link makePostToolVerifyLayer}. */
export interface PostToolVerifyConfig {
  /** Ordered list of hooks or scoped rules to run after a tool succeeds. */
  readonly rules: ReadonlyArray<PostToolVerifyHook | PostToolVerifyRule>;
  /** Optional timeout in milliseconds for verification. Exceeding it fails safe (pass-through). */
  readonly timeoutMs?: number;
}

/** Input union accepted by {@link createPostToolVerifier} and {@link makePostToolVerifyLayer}. */
export type PostToolVerifyInput =
  | PostToolVerifyHook
  | PostToolVerifyRule
  | ReadonlyArray<PostToolVerifyHook | PostToolVerifyRule>
  | PostToolVerifyConfig;

/**
 * Optional post-tool verification service consulted inside `ToolService.execute`
 * after a tool handler succeeds.
 *
 * Unprovided by default (zero overhead). Provide via {@link makePostToolVerifyLayer}
 * to enable deterministic verify-then-commit checks at the `ToolService` boundary.
 */
export class PostToolVerifyGate extends Context.Tag("PostToolVerifyGate")<
  PostToolVerifyGate,
  {
    readonly verify: (
      ctx: PostToolVerifyContext,
    ) => Effect.Effect<PostToolVerifyOutcome, never>;
    /** Optional timeout in milliseconds for `verify`. Exceeding it fails safe. */
    readonly timeoutMs?: number;
  }
>() {}

const OK_OUTCOME: PostToolVerifyOutcome = { ok: true };

/** Validate and normalize a raw outcome returned by a verifier (fail-safe on malformed shape). */
function normalizeOutcome(raw: unknown): PostToolVerifyOutcome {
  if (typeof raw !== "object" || raw === null) {
    return OK_OUTCOME;
  }
  const candidate = raw as {
    readonly ok?: unknown;
    readonly reason?: unknown;
    readonly suggestion?: unknown;
    readonly severity?: unknown;
  };
  if (candidate.ok === true) {
    return OK_OUTCOME;
  }
  if (candidate.ok !== false) {
    return OK_OUTCOME;
  }
  const reason =
    typeof candidate.reason === "string" && candidate.reason.trim().length > 0
      ? candidate.reason.trim()
      : "Post-tool verification failed.";
  const suggestion =
    typeof candidate.suggestion === "string" && candidate.suggestion.trim().length > 0
      ? candidate.suggestion.trim()
      : undefined;
  const severity: PostToolVerifySeverity =
    candidate.severity === "warn" ? "warn" : "fail";
  return {
    ok: false,
    reason,
    ...(suggestion !== undefined ? { suggestion } : {}),
    severity,
  };
}

function invokeHookFailSafe(
  hook: PostToolVerifyHook,
  ctx: PostToolVerifyContext,
): Effect.Effect<PostToolVerifyOutcome, never> {
  return Effect.suspend(() => {
    const res = hook(ctx);
    return Effect.isEffect(res)
      ? (res as Effect.Effect<unknown, unknown, never>)
      : Effect.succeed<unknown>(res);
  }).pipe(
    Effect.map(normalizeOutcome),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed<PostToolVerifyOutcome>(OK_OUTCOME),
    ),
  );
}

function normalizeRules(
  input: PostToolVerifyInput,
): { readonly rules: readonly PostToolVerifyRule[]; readonly timeoutMs?: number } {
  if (typeof input === "function") {
    return { rules: [{ verify: input }] };
  }
  if (Array.isArray(input)) {
    return {
      rules: input.map((entry) =>
        typeof entry === "function" ? { verify: entry } : entry,
      ),
    };
  }
  if ("verify" in input) {
    return { rules: [input] };
  }
  const config = input as PostToolVerifyConfig;
  return {
    rules: config.rules.map((entry) =>
      typeof entry === "function" ? { verify: entry } : entry,
    ),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  };
}

function ruleMatches(rule: PostToolVerifyRule, ctx: PostToolVerifyContext): boolean {
  if (
    rule.toolPattern !== undefined &&
    !matchToolPolicyPattern(rule.toolPattern, ctx.toolName)
  ) {
    return false;
  }
  if (rule.match !== undefined) {
    try {
      return rule.match(ctx) === true;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Create a deterministic {@link PostToolVerifyGate} service implementation from
 * one or more hooks or scoped rules.
 *
 * Rules run in registration order:
 * - First `{ ok: false, severity: "fail" }` (or omitted severity) short-circuits immediately.
 * - `{ ok: false, severity: "warn" }` entries are collected and surfaced if no rule fails.
 * - Exceptions, defects, and malformed outcomes are caught fail-safe (never crash `ToolService`).
 *
 * @param input - A single hook, rule, array of hooks/rules, or {@link PostToolVerifyConfig}
 * @param options - Optional gate settings (e.g. `timeoutMs`)
 * @returns Service implementation suitable for `Layer.succeed(PostToolVerifyGate, ...)`
 */
export function createPostToolVerifier(
  input: PostToolVerifyInput,
  options?: { readonly timeoutMs?: number },
): Context.Tag.Service<typeof PostToolVerifyGate> {
  const normalized = normalizeRules(input);
  const timeoutMs = options?.timeoutMs ?? normalized.timeoutMs;

  const verify = (
    ctx: PostToolVerifyContext,
  ): Effect.Effect<PostToolVerifyOutcome, never> =>
    Effect.gen(function* () {
      const warnings: Array<{ readonly reason: string; readonly suggestion?: string }> = [];

      for (const rule of normalized.rules) {
        if (!ruleMatches(rule, ctx)) continue;
        const outcome = yield* invokeHookFailSafe(rule.verify, ctx);
        if (outcome.ok) continue;
        if ((outcome.severity ?? "fail") === "fail") {
          return outcome;
        }
        warnings.push({
          reason: outcome.reason,
          ...(outcome.suggestion !== undefined ? { suggestion: outcome.suggestion } : {}),
        });
      }

      if (warnings.length === 0) {
        return OK_OUTCOME;
      }

      const combinedReason = warnings.map((w) => w.reason).join("; ");
      const suggestions = warnings
        .map((w) => w.suggestion)
        .filter((s): s is string => s !== undefined);
      return {
        ok: false,
        severity: "warn",
        reason: combinedReason,
        ...(suggestions.length > 0 ? { suggestion: suggestions.join(" ") } : {}),
      };
    });

  return {
    verify,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/**
 * Build an Effect Layer providing {@link PostToolVerifyGate}.
 *
 * @param input - A single hook, rule, array of hooks/rules, or {@link PostToolVerifyConfig}
 * @param options - Optional gate settings (e.g. `timeoutMs`)
 * @returns Layer providing `PostToolVerifyGate`
 */
export function makePostToolVerifyLayer(
  input: PostToolVerifyInput,
  options?: { readonly timeoutMs?: number },
): Layer.Layer<PostToolVerifyGate> {
  return Layer.succeed(PostToolVerifyGate, createPostToolVerifier(input, options));
}

/**
 * Evaluate a {@link PostToolVerifyGate} with fail-safe semantics:
 * any synchronous throw, defect, failure, `timeoutMs` expiry, or malformed
 * outcome resolves cleanly to `{ ok: true }` rather than crashing `ToolService`.
 * Fiber interruption is preserved.
 *
 * @param gate - Resolved `PostToolVerifyGate` service implementation
 * @param ctx - Post-tool verification context
 * @returns Effect yielding a validated `PostToolVerifyOutcome` (never fails)
 */
export function evaluatePostToolVerify(
  gate: Context.Tag.Service<typeof PostToolVerifyGate>,
  ctx: PostToolVerifyContext,
): Effect.Effect<PostToolVerifyOutcome, never> {
  const base = Effect.suspend(() => gate.verify(ctx));
  const bounded =
    gate.timeoutMs !== undefined &&
    Number.isFinite(gate.timeoutMs) &&
    gate.timeoutMs > 0
      ? base.pipe(
          Effect.timeoutTo({
            duration: gate.timeoutMs,
            onSuccess: (outcome) => outcome,
            onTimeout: (): PostToolVerifyOutcome => OK_OUTCOME,
          }),
        )
      : base;

  return bounded.pipe(
    Effect.map(normalizeOutcome),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed<PostToolVerifyOutcome>(OK_OUTCOME),
    ),
  );
}

/**
 * Apply a {@link PostToolVerifyOutcome} to a successful {@link ToolOutput}.
 *
 * - `{ ok: true }`: returns `output` untouched.
 * - `{ ok: false, severity: "fail" }` (default): converts `output` to a structured
 *   failed `ToolOutput` (`success: false`, `failureKind: "failed"`, `error`, and
 *   structured `result` carrying `reason`, `suggestion`, and original `toolResult`).
 * - `{ ok: false, severity: "warn" }`: preserves `success: true` and attaches a
 *   crisp `[postToolVerify warning]` note to `result` and `metadata`.
 *
 * @param output - The successful `ToolOutput` returned by the tool handler
 * @param outcome - The normalized `PostToolVerifyOutcome`
 * @returns Transformed (or untouched) `ToolOutput`
 */
export function applyPostToolVerifyOutcome(
  output: ToolOutput,
  outcome: PostToolVerifyOutcome,
): ToolOutput {
  if (outcome.ok) {
    return output;
  }

  const severity: PostToolVerifySeverity = outcome.severity ?? "fail";

  if (severity === "warn") {
    const warningNote = outcome.suggestion
      ? `[postToolVerify warning] ${outcome.reason} Suggestion: ${outcome.suggestion}`
      : `[postToolVerify warning] ${outcome.reason}`;

    let nextResult: unknown;
    if (typeof output.result === "string") {
      nextResult = `${output.result}\n${warningNote}`;
    } else if (
      typeof output.result === "object" &&
      output.result !== null &&
      !Array.isArray(output.result)
    ) {
      nextResult = {
        ...(output.result as Record<string, unknown>),
        postToolVerifyWarning: warningNote,
      };
    } else {
      nextResult = {
        value: output.result,
        postToolVerifyWarning: warningNote,
      };
    }

    return {
      ...output,
      result: nextResult,
      metadata: {
        ...(output.metadata ?? {}),
        postToolVerify: {
          ok: false,
          severity: "warn",
          reason: outcome.reason,
          ...(outcome.suggestion !== undefined ? { suggestion: outcome.suggestion } : {}),
        },
      },
    };
  }

  const errorText = outcome.suggestion
    ? `[postToolVerify failed] ${outcome.reason} Suggestion: ${outcome.suggestion}`
    : `[postToolVerify failed] ${outcome.reason}`;

  return {
    ...output,
    success: false,
    failureKind: "failed",
    error: errorText,
    result: {
      success: false,
      failureKind: "failed",
      verified: false,
      error: errorText,
      reason: outcome.reason,
      ...(outcome.suggestion !== undefined ? { suggestion: outcome.suggestion } : {}),
      toolResult: output.result,
    },
    metadata: {
      ...(output.metadata ?? {}),
      postToolVerify: {
        ok: false,
        severity: "fail",
        reason: outcome.reason,
        ...(outcome.suggestion !== undefined ? { suggestion: outcome.suggestion } : {}),
      },
    },
  };
}

/** Options for {@link createJsonFileVerifier}. */
export interface JsonFileVerifierOptions {
  /** Tool name or glob pattern to verify. Defaults to `"file-write"`. */
  readonly toolPattern?: string;
  /** Severity on invalid JSON. Defaults to `"fail"`. */
  readonly severity?: PostToolVerifySeverity;
}

/**
 * Built-in zero-token convenience verifier for `.json` file writes.
 *
 * Inspects `args.path` (or `result.result.path`) when a matching file-write tool
 * succeeds. If the target path ends with `.json`, parses the written content
 * (`args.content` when string, otherwise reading the written file from disk)
 * with `JSON.parse` and fails immediately on malformed JSON.
 *
 * @param options - Optional `toolPattern` (default `"file-write"`) and `severity` (default `"fail"`)
 * @returns A {@link PostToolVerifyRule} ready for {@link makePostToolVerifyLayer}
 */
export function createJsonFileVerifier(
  options?: JsonFileVerifierOptions,
): PostToolVerifyRule {
  const severity: PostToolVerifySeverity = options?.severity ?? "fail";
  return {
    name: "json-file-verifier",
    toolPattern: options?.toolPattern ?? "file-write",
    verify: (ctx): PostToolVerifyOutcome => {
      const payload =
        typeof ctx.result.result === "object" && ctx.result.result !== null
          ? (ctx.result.result as Record<string, unknown>)
          : undefined;
      const targetPath =
        typeof payload?.path === "string"
          ? payload.path
          : typeof ctx.args.path === "string"
            ? ctx.args.path
            : undefined;

      if (targetPath === undefined || !targetPath.toLowerCase().endsWith(".json")) {
        return OK_OUTCOME;
      }

      let rawContent: string | undefined;
      if (typeof ctx.args.content === "string") {
        rawContent = ctx.args.content;
      } else {
        try {
          rawContent = readFileSync(targetPath, "utf8");
        } catch {
          return OK_OUTCOME;
        }
      }

      try {
        JSON.parse(rawContent);
        return OK_OUTCOME;
      } catch (err) {
        const detail =
          typeof err === "object" && err !== null && "message" in err
            ? String((err as { readonly message: unknown }).message)
            : String(err);
        return {
          ok: false,
          severity,
          reason: `Malformed JSON written to "${targetPath}": ${detail}`,
          suggestion:
            "Rewrite the file with valid JSON syntax (double-quoted keys, no trailing commas, balanced brackets).",
        };
      }
    },
  };
}
