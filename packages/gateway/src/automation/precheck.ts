import { spawn } from "node:child_process";
import { Effect, Option, Schema } from "effect";

// ─── Schemas & Types ─────────────────────────────────────────────────────────

/**
 * Result of a deterministic, zero-token precheck gate evaluation.
 * When `wake` is `false`, the gateway must NOT invoke the agent (0 LLM tokens).
 */
export const PrecheckResultSchema = Schema.Struct({
  wake: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  diffPayload: Schema.optional(Schema.Unknown),
  durationMs: Schema.Number,
});

/** See {@link PrecheckResultSchema}. */
export type PrecheckResult = typeof PrecheckResultSchema.Type;

/** Decision returned by a custom precheck predicate (without `durationMs`). */
export interface PrecheckDecision {
  readonly wake: boolean;
  readonly reason?: string;
  readonly diffPayload?: unknown;
}

/** Input options for {@link evaluatePrecheck}. */
export interface PrecheckInput<TState = unknown> {
  /** Previously observed state used for delta/change comparison. */
  readonly priorState?: TState;
  /** Latest observed state. */
  readonly currentState: TState;
  /**
   * Optional deterministic predicate returning a boolean, a partial
   * {@link PrecheckDecision}, or an `Effect` yielding either.
   */
  readonly predicate?: (context: {
    readonly priorState: TState | undefined;
    readonly currentState: TState;
  }) =>
    | boolean
    | PrecheckDecision
    | Effect.Effect<boolean | PrecheckDecision, unknown>;
  /**
   * Optional dot/bracket JSON paths to diff between `priorState` and
   * `currentState`. Wakes only when at least one watched path changes.
   */
  readonly watchPaths?: readonly string[];
  /** Optional single dot/bracket JSON path to compare against `expected`. */
  readonly path?: string;
  /** Expected value paired with `path`. */
  readonly expected?: unknown;
  /** When `true`, wakes when the value at `path` does NOT equal `expected`. */
  readonly negate?: boolean;
  /** Optional timeout guard (in ms) for Effect-based predicates. */
  readonly timeoutMs?: number;
  /**
   * Whether a timed-out precheck wakes the agent.
   * Defaults to `false` to preserve zero-token safety on stalled checks.
   */
  readonly wakeOnTimeout?: boolean;
  /** Optional injectable clock (ms) for deterministic `durationMs`. */
  readonly now?: () => number;
}

// ─── Pure Path & Equality Helpers ────────────────────────────────────────────

const parsePathSegments = (path: string): readonly string[] =>
  path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter((segment) => segment.length > 0);

/**
 * Safely resolve a dot/bracket JSON path (e.g. `"a.b[0].c"`) on an unknown value.
 * Returns `undefined` if any intermediate segment is nullish or missing.
 */
export const getJsonPath = (root: unknown, path: string): unknown => {
  const segments = parsePathSegments(path);
  let cursor: unknown = root;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined) {
      return undefined;
    }
    if (Array.isArray(cursor)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
        return undefined;
      }
      cursor = cursor[idx];
    } else if (typeof cursor === "object") {
      const record = cursor as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, segment)) {
        return undefined;
      }
      cursor = record[segment];
    } else {
      return undefined;
    }
  }
  return cursor;
};

/**
 * Deterministic structural equality check for JSON-like values.
 * Handles primitives, `NaN`, arrays, and plain objects without throwing.
 */
export const deepEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(objB, key) &&
      deepEqual(objA[key], objB[key]),
  );
};

// ─── Evaluation ──────────────────────────────────────────────────────────────

const normalizeDecision = (raw: boolean | PrecheckDecision): PrecheckDecision =>
  typeof raw === "boolean"
    ? { wake: raw, reason: raw ? "predicate-matched" : "predicate-skipped" }
    : raw;

const computePathDiff = (
  priorState: unknown,
  currentState: unknown,
  watchPaths: readonly string[],
): PrecheckDecision => {
  const diff: Record<string, { readonly before: unknown; readonly after: unknown }> = {};
  let changed = false;
  for (const path of watchPaths) {
    const before = getJsonPath(priorState, path);
    const after = getJsonPath(currentState, path);
    if (!deepEqual(before, after)) {
      diff[path] = { before, after };
      changed = true;
    }
  }
  if (!changed) {
    return { wake: false, reason: "no-change" };
  }
  return { wake: true, reason: "state-changed", diffPayload: diff };
};

const evaluatePathEquality = (
  currentState: unknown,
  path: string,
  expected: unknown,
  negate: boolean,
): PrecheckDecision => {
  const actual = getJsonPath(currentState, path);
  const matches = deepEqual(actual, expected);
  const wake = negate ? !matches : matches;
  return {
    wake,
    reason: wake
      ? negate
        ? "path-mismatch"
        : "path-matched"
      : negate
        ? "path-matched-negated"
        : "path-mismatch",
    diffPayload: { path, expected, actual },
  };
};

/**
 * Evaluate a zero-token precheck gate against prior and current state.
 *
 * Evaluation order:
 * 1. Custom `predicate` (optionally timeout-guarded via `timeoutMs`)
 * 2. Single-path equality check (`path` + `expected`, optionally `negate`)
 * 3. Multi-path delta comparison (`watchPaths`)
 * 4. Whole-state equality fallback (`!deepEqual(priorState, currentState)`)
 *
 * Never fails the Effect fiber: timeouts and predicate errors resolve to
 * `{ wake: wakeOnTimeout ?? false, reason, durationMs }`.
 */
export const evaluatePrecheck = <TState = unknown>(
  input: PrecheckInput<TState>,
): Effect.Effect<PrecheckResult, never> => {
  const now = input.now ?? (() => Date.now());

  return Effect.gen(function* () {
    const startMs = now();
    const finish = (decision: PrecheckDecision): PrecheckResult => ({
      wake: decision.wake,
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      ...(decision.diffPayload !== undefined
        ? { diffPayload: decision.diffPayload }
        : {}),
      durationMs: Math.max(0, now() - startMs),
    });

    if (input.predicate !== undefined) {
      const predicateEffect = Effect.suspend(() => {
        const out = input.predicate!({
          priorState: input.priorState,
          currentState: input.currentState,
        });
        return Effect.isEffect(out)
          ? (out as Effect.Effect<boolean | PrecheckDecision, unknown>)
          : Effect.succeed(out);
      });

      const guarded =
        input.timeoutMs !== undefined && input.timeoutMs >= 0
          ? predicateEffect.pipe(
              Effect.timeoutOption(input.timeoutMs),
              Effect.map((opt) =>
                Option.isSome(opt)
                  ? normalizeDecision(opt.value)
                  : {
                      wake: input.wakeOnTimeout ?? false,
                      reason: "precheck-timeout",
                    },
              ),
            )
          : predicateEffect.pipe(Effect.map(normalizeDecision));

      const decision = yield* guarded.pipe(
        Effect.catchAll(() =>
          Effect.succeed<PrecheckDecision>({
            wake: false,
            reason: "precheck-error",
          }),
        ),
      );
      return finish(decision);
    }

    if (input.path !== undefined) {
      return finish(
        evaluatePathEquality(
          input.currentState,
          input.path,
          input.expected,
          input.negate ?? false,
        ),
      );
    }

    if (input.watchPaths !== undefined && input.watchPaths.length > 0) {
      return finish(
        computePathDiff(input.priorState, input.currentState, input.watchPaths),
      );
    }

    const changed = !deepEqual(input.priorState, input.currentState);
    return finish(
      changed
        ? {
            wake: true,
            reason: "state-changed",
            diffPayload: {
              before: input.priorState,
              after: input.currentState,
            },
          }
        : { wake: false, reason: "no-change" },
    );
  });
};

// ─── Shell Command Precheck Gate ─────────────────────────────────────────────

/** Input options for {@link evaluateCommandPrecheck}. */
export interface CommandPrecheckInput {
  /** Shell command to execute deterministically (0 LLM tokens). */
  readonly command: string;
  /** Working directory for the command (defaults to process cwd). */
  readonly cwd?: string;
  /** Timeout in milliseconds before terminating the child process (default: 10_000). */
  readonly timeoutMs?: number;
  /** Whether a timed-out command wakes the agent (default: false for zero-token safety). */
  readonly wakeOnTimeout?: boolean;
  /** Exit codes that indicate the precheck passed and should wake the agent (default: `[0]`). */
  readonly wakeOnExitCodes?: readonly number[];
  /** Optional environment variables merged over `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Maximum stdout/stderr bytes captured per stream (default: 16_384). */
  readonly maxOutputBytes?: number;
  /** Optional injectable clock (ms) for deterministic `durationMs`. */
  readonly now?: () => number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16_384;

/**
 * Execute a deterministic, zero-token shell command precheck gate with timeout.
 *
 * - Exit code in `wakeOnExitCodes` (default `[0]`) → `{ wake: true, reason: "command-passed" }`.
 * - Any other exit code → `{ wake: false, reason: "command-exited-<code>" }`.
 * - Timeout → kills child process and returns `{ wake: wakeOnTimeout ?? false, reason: "precheck-timeout" }`.
 * - Empty command or spawn error → `{ wake: false, reason: "precheck-error" }`.
 *
 * Never fails the Effect fiber.
 */
export const evaluateCommandPrecheck = (
  input: CommandPrecheckInput,
): Effect.Effect<PrecheckResult, never> => {
  const now = input.now ?? (() => Date.now());
  const command = input.command.trim();
  const timeoutMs =
    input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs >= 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_COMMAND_TIMEOUT_MS;
  const maxBytes =
    input.maxOutputBytes !== undefined && input.maxOutputBytes > 0
      ? Math.floor(input.maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;
  const wakeCodes = new Set(input.wakeOnExitCodes ?? [0]);
  const wakeOnTimeout = input.wakeOnTimeout ?? false;

  if (!command) {
    return Effect.succeed({
      wake: false,
      reason: "precheck-error",
      diffPayload: { error: "empty command" },
      durationMs: 0,
    });
  }

  return Effect.async<PrecheckResult, never>((resume) => {
    const startMs = now();
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(command, {
      shell: true,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.env !== undefined ? { env: { ...process.env, ...input.env } } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const appendBounded = (cur: string, chunk: Buffer | string): string => {
      if (cur.length >= maxBytes) return cur;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const remaining = maxBytes - cur.length;
      return text.length <= remaining ? cur + text : cur + text.slice(0, remaining);
    };

    const finish = (result: Omit<PrecheckResult, "durationMs">) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resume(
        Effect.succeed({
          ...result,
          durationMs: Math.max(0, now() - startMs),
        }),
      );
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch { /* ignore */ }
        }, 500);
        finish({
          wake: wakeOnTimeout,
          reason: "precheck-timeout",
          diffPayload: { timeoutMs, stdout: stdout.trim(), stderr: stderr.trim() },
        });
      }, timeoutMs);
    }

    child.on("error", (err) => {
      finish({
        wake: false,
        reason: "precheck-error",
        diffPayload: { error: err.message },
      });
    });

    child.on("close", (code) => {
      if (timedOut) return;
      const exitCode = code ?? -1;
      const wake = wakeCodes.has(exitCode);
      finish({
        wake,
        reason: wake ? "command-passed" : `command-exited-${exitCode}`,
        diffPayload: {
          exitCode,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        },
      });
    });

    return Effect.sync(() => {
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (!settled) {
        try {
          child.kill("SIGKILL");
        } catch { /* ignore */ }
      }
    });
  });
};
