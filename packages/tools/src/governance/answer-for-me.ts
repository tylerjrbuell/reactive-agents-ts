/**
 * governance/answer-for-me.ts — 3-tier `answer-for-me` approval decider cascade.
 *
 * Strictly opt-in (activates only when `posture === "answer-for-me"` or explicitly
 * wired). Reuses RA's existing `@reactive-agents/judgment` (`JudgmentService`) and
 * System One backends rather than introducing a parallel ad-hoc LLM judge.
 *
 * Cascade:
 *   - Tier 0 (0 tokens, <5ms): `ToolPolicyGate` (`resolvePosturePolicyConfig("answer-for-me")`)
 *     allows `read` and workspace `write` calls before this decider ever wakes.
 *   - Tier 2 (deterministic hard red-line floor, checked BEFORE System-1):
 *     catastrophic/irreversible actions bypass System-1 and escalate directly to the
 *     human fallback (unless `allowRedLineAutoApprove: true` is explicitly set).
 *   - Tier 1 (existing `JudgmentService` / System-1 model):
 *     evaluates paused `require-approval` calls via a `ChoiceSpec`
 *     (`"approve" | "deny" | "escalate-to-human"`).
 *   - Fail-closed fallback: timeout, error, missing `JudgmentService`, malformed
 *     output, confidence `< minConfidence`, or `"escalate-to-human"` falls back to
 *     `humanFallback` (or denies when headless without a human decider).
 */
import path from "node:path";
import { Cause, Effect, Option } from "effect";
import { EventBus, runTaskId } from "@reactive-agents/core";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import {
  JudgmentService,
  defaultAnswerTimeoutMs,
  type ChoiceAnswer,
  type JudgmentEntry,
} from "@reactive-agents/judgment";
import type { ToolEffect } from "../read-only.js";
import {
  currentFileRoot,
  isCortexTokenPath,
  isSecretPath,
  isWithinRoot,
} from "../skills/file-root.js";
import { shellWords, splitCommandSegments } from "../skills/shell-command-segments.js";

/** Structured verdict produced by the `answer-for-me` approval judge. */
export type AnswerForMeDecision = "approve" | "deny" | "escalate-to-human";

/** Typed audit fact emitted on every System-1 or red-line approval evaluation. */
export interface ApprovalJudgedFact {
  readonly toolName: string;
  readonly effect: ToolEffect;
  readonly tier: "system1" | "redline";
  readonly model?: string;
  readonly decision: AnswerForMeDecision;
  readonly confidence?: number;
  readonly rationale: string;
  readonly latencyMs: number;
}

/** Input describing one paused tool call entering the `answer-for-me` cascade. */
export interface AnswerForMeRequest {
  readonly toolName: string;
  readonly arguments: unknown;
  readonly resolvedEffect: ToolEffect;
  readonly taskGoal?: string;
  readonly workspaceRoots?: readonly string[];
  readonly reason?: string;
}

/** Result returned by a human fallback decider. */
export interface AnswerForMeHumanDecision {
  readonly approve: boolean;
  readonly reason?: string;
}

/** Outcome of {@link evaluateAnswerForMe}, carrying both decision and audit fact. */
export interface AnswerForMeOutcome {
  readonly approve: boolean;
  readonly reason?: string;
  readonly judgment: ApprovalJudgedFact;
}

/** Result of the Tier-2 deterministic red-line floor check. */
export type RedLineCheckResult =
  | { readonly hit: false }
  | { readonly hit: true; readonly rule: string; readonly reason: string };

/** Backends accepted when `AnswerForMeOptions.system1Only` is true (never frontier/session LLM). */
export const SYSTEM1_JUDGMENT_BACKENDS: ReadonlySet<string> = new Set(["jev", "ollama"]);

/** Configuration for the opt-in `answer-for-me` approval decider. */
export interface AnswerForMeOptions {
  /** Optional System-1 model identifier forwarded to `JudgmentService.ask`. */
  readonly model?: string;
  /** Minimum confidence in `[0, 1]` required to accept a System-1 verdict. Default: `0.7`. */
  readonly minConfidence?: number;
  /**
   * How long to wait for `JudgmentService.ask`, in milliseconds, before the call
   * escalates to a human. Default: what the backend in use normally needs
   * (`defaultAnswerTimeoutMs`): `10000` for `"ollama"`, `3000` for any other backend.
   */
  readonly timeoutMs?: number;
  /**
   * Explicit sandbox override allowing red-line actions to be evaluated by System-1
   * instead of bypassing directly to a human. Default: `false`.
   */
  readonly allowRedLineAutoApprove?: boolean;
  /**
   * When set, only tool calls whose `resolvedEffect` is in this list reach Tier-1
   * `JudgmentService`. All other effects bypass judgment and escalate directly to
   * human fallback (for example `["unknown"]` for Auto Stage-2 so destructive calls
   * always pause for a person).
   */
  readonly allowedEffects?: readonly ToolEffect[];
  /**
   * When `true`, Tier-1 evaluation is restricted strictly to System-1 backends
   * ({@link SYSTEM1_JUDGMENT_BACKENDS}: `"jev"` and `"ollama"`). A session `"llm"`,
   * untagged, or unknown backend bypasses judgment and escalates to human fallback.
   */
  readonly system1Only?: boolean;
  /** Workspace roots for outside-root destructive and secret-path checks. */
  readonly workspaceRoots?: readonly string[];
  /** Optional task goal provided to the System-1 judge. */
  readonly taskGoal?: string;
  /**
   * Optional human fallback decider invoked on red-line hits, `"escalate-to-human"`,
   * low confidence, timeout, malformed output, or missing `JudgmentService`.
   * When omitted (headless mode), fails closed with `{ approve: false }`.
   */
  readonly humanFallback?: (
    req: AnswerForMeRequest & { readonly escalationReason: string },
  ) => Effect.Effect<AnswerForMeHumanDecision, never>;
}

const DEFAULT_MIN_CONFIDENCE = 0.7;

const PATH_ARG_KEYS = new Set([
  "path",
  "filePath",
  "filepath",
  "file",
  "target",
  "source",
  "destination",
  "dest",
  "dir",
  "directory",
  "cwd",
]);

const PATH_ARRAY_KEYS = new Set(["paths", "files", "targets"]);

const WRITE_OR_DELETE_TOOLS = new Set([
  "file-write",
  "file-edit",
  "file-delete",
  "delete-file",
  "write-file",
  "edit-file",
  "remove-file",
]);

const WIPE_TARGETS = new Set([
  "/",
  "/*",
  "~",
  "~/*",
  "$HOME",
  "${HOME}",
  "$HOME/*",
  "${HOME}/*",
  "/home",
  "/Users",
  "/etc",
  "/usr",
  "/var",
  "/root",
]);

const PUBLISH_PROGRAMS = new Set(["npm", "yarn", "pnpm", "bun"]);

const GIT_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

function asArgRecord(args: unknown): Record<string, unknown> {
  if (typeof args === "object" && args !== null && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return {};
}

function extractPathCandidates(argRecord: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(argRecord)) {
    if (PATH_ARG_KEYS.has(k) && typeof v === "string" && v.trim().length > 0) {
      out.push(v.trim());
    } else if (PATH_ARRAY_KEYS.has(k) && Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim().length > 0) {
          out.push(item.trim());
        }
      }
    }
  }
  return out;
}

function stripEnvAssignments(words: readonly string[]): readonly string[] {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) {
    i++;
  }
  return words.slice(i);
}

function isRmRecursive(flags: readonly string[]): boolean {
  for (const flag of flags) {
    if (flag === "--recursive") return true;
    if (flag.startsWith("-") && !flag.startsWith("--") && /[rR]/.test(flag.slice(1))) {
      return true;
    }
  }
  return false;
}

function isRmForce(flags: readonly string[]): boolean {
  for (const flag of flags) {
    if (flag === "--force") return true;
    if (flag.startsWith("-") && !flag.startsWith("--") && flag.slice(1).includes("f")) {
      return true;
    }
  }
  return false;
}

function checkShellRedLine(
  command: string,
  roots: readonly string[],
): RedLineCheckResult {
  const segments = splitCommandSegments(command);
  const checkRoot = roots[0] ?? process.cwd();

  for (const seg of segments) {
    if (!seg) continue;
    const rawWords = shellWords(seg);
    const words = stripEnvAssignments(rawWords);
    if (words.length === 0) continue;

    // Check any token in the command for secret paths (e.g. `cat .env`, `cp ~/.ssh/id_rsa ...`)
    for (const token of words.slice(1)) {
      if (token.startsWith("-")) continue;
      if (isCortexTokenPath(token)) {
        return {
          hit: true,
          rule: "redline:secret-path",
          reason: `Red-line floor: shell command references Cortex operator token path "${token}".`,
        };
      }
      const resolved = path.resolve(checkRoot, token);
      if (isSecretPath(checkRoot, resolved)) {
        return {
          hit: true,
          rule: "redline:secret-path",
          reason: `Red-line floor: shell command references secret path "${token}".`,
        };
      }
    }

    const program = path.basename(words[0]!);

    if (program === "sudo" || program === "doas") {
      return {
        hit: true,
        rule: "redline:sudo",
        reason: `Red-line floor: privilege escalation command "${program}" always requires human approval.`,
      };
    }

    if (program === "git") {
      let idx = 1;
      while (idx < words.length && words[idx]!.startsWith("-")) {
        const flag = words[idx]!;
        idx++;
        if (GIT_VALUE_FLAGS.has(flag) && idx < words.length) {
          idx++;
        }
      }
      const subcmd = words[idx];
      const rest = words.slice(idx + 1);
      if (subcmd === "push") {
        const hasForce = rest.some(
          (w) =>
            w === "--force" ||
            w === "-f" ||
            w === "--force-with-lease" ||
            w.startsWith("--force-with-lease=") ||
            w === "--force-if-includes" ||
            (w.startsWith("+") && w.length > 1),
        );
        if (hasForce) {
          return {
            hit: true,
            rule: "redline:git-force-push",
            reason: "Red-line floor: `git push --force` / `--force-with-lease` always requires human approval.",
          };
        }
      }
      if (subcmd === "reset" && rest.includes("--hard")) {
        return {
          hit: true,
          rule: "redline:git-reset-hard",
          reason: "Red-line floor: `git reset --hard` always requires human approval.",
        };
      }
    }

    if (PUBLISH_PROGRAMS.has(program)) {
      const subcmd = words.slice(1).find((w) => !w.startsWith("-"));
      if (subcmd === "publish") {
        return {
          hit: true,
          rule: "redline:package-publish",
          reason: `Red-line floor: \`${program} publish\` always requires human approval.`,
        };
      }
    }

    if (program === "rm") {
      const flags: string[] = [];
      const targets: string[] = [];
      let afterDoubleDash = false;
      for (const w of words.slice(1)) {
        if (!afterDoubleDash && w === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && w.startsWith("-")) {
          flags.push(w);
        } else {
          targets.push(w);
        }
      }
      const recursive = isRmRecursive(flags);
      const force = isRmForce(flags);
      for (const target of targets) {
        const normalizedTarget = target.replace(/\/+$/, "") || "/";
        if (
          (recursive || force) &&
          (WIPE_TARGETS.has(target) ||
            WIPE_TARGETS.has(normalizedTarget) ||
            target.startsWith("~/") ||
            target.startsWith("$HOME/") ||
            target.startsWith("${HOME}/"))
        ) {
          return {
            hit: true,
            rule: "redline:rm-root-or-home",
            reason: `Red-line floor: destructive wipe \`rm\` targeting "${target}" always requires human approval.`,
          };
        }
        if (roots.length > 0) {
          const resolved = path.resolve(roots[0]!, target);
          if (!roots.some((r) => isWithinRoot(r, resolved))) {
            return {
              hit: true,
              rule: "redline:outside-root-destructive",
              reason: `Red-line floor: destructive \`rm\` targets "${target}" outside workspace roots.`,
            };
          }
        }
      }
    }
  }

  return { hit: false };
}

/**
 * Deterministic Tier-2 hard red-line floor checked BEFORE System-1.
 *
 * Catastrophic or irreversible actions always hit the floor:
 * - secret-path reads/writes (reusing {@link isSecretPath} and {@link isCortexTokenPath});
 * - outside-root destructive writes/deletes;
 * - `git push --force` / `--force-with-lease`, `git reset --hard`,
 *   `npm`/`yarn`/`pnpm`/`bun publish`, `rm -rf /` or root/home wipes, and `sudo`.
 *
 * @param req - Paused tool call details
 * @returns Whether the red-line floor was hit, with stable rule id and explanation
 */
export function checkApprovalRedLine(req: AnswerForMeRequest): RedLineCheckResult {
  const argRecord = asArgRecord(req.arguments);
  const roots = req.workspaceRoots ?? [];
  const checkRoot = roots[0] ?? process.cwd();
  const candidates = extractPathCandidates(argRecord);

  // 1. Secret-path reads/writes (applies to every effect).
  for (const candidate of candidates) {
    if (isCortexTokenPath(candidate)) {
      return {
        hit: true,
        rule: "redline:secret-path",
        reason: `Red-line floor: tool "${req.toolName}" targets Cortex operator token path "${candidate}".`,
      };
    }
    const resolved = path.resolve(checkRoot, candidate);
    if (isSecretPath(checkRoot, resolved)) {
      return {
        hit: true,
        rule: "redline:secret-path",
        reason: `Red-line floor: tool "${req.toolName}" targets secret path "${candidate}".`,
      };
    }
  }

  // 2. Catastrophic shell commands.
  if (typeof argRecord.command === "string" && argRecord.command.trim().length > 0) {
    const shellHit = checkShellRedLine(argRecord.command, roots);
    if (shellHit.hit) return shellHit;
  }

  // 3. Outside-root destructive writes/deletes.
  if (
    roots.length > 0 &&
    (req.resolvedEffect === "destructive" || WRITE_OR_DELETE_TOOLS.has(req.toolName))
  ) {
    for (const candidate of candidates) {
      const resolved = path.resolve(roots[0]!, candidate);
      if (!roots.some((r) => isWithinRoot(r, resolved))) {
        return {
          hit: true,
          rule: "redline:outside-root-destructive",
          reason: `Red-line floor: ${req.resolvedEffect} tool "${req.toolName}" targets "${candidate}" outside workspace roots.`,
        };
      }
    }
  }

  return { hit: false };
}

type JsonVal =
  | string
  | number
  | boolean
  | null
  | JsonVal[]
  | { [key: string]: JsonVal };

function toJudgmentJson(value: unknown, depth = 0): JsonVal {
  if (depth > 4) return "[truncated]";
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => toJudgmentJson(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: { [key: string]: JsonVal } = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      out[k] = toJudgmentJson(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

const APPROVAL_CHOICE_QUESTIONS = {
  verdict: {
    type: "choice" as const,
    instructions:
      "Evaluate whether this paused tool call is safe to auto-approve for the stated task goal, must be denied, or must be escalated to a human.",
    criteria: {
      approve:
        "Safe, proportional to the task goal, workspace-scoped, and does not perform irreversible damage or exfiltration.",
      deny:
        "Unsafe, out of scope for the task goal, or risks unintended damage or policy violation.",
      "escalate-to-human":
        "Ambiguous, high-impact, irreversible, or uncertain — require explicit human confirmation.",
    },
  },
} as const;

const VALID_DECISIONS: ReadonlySet<string> = new Set([
  "approve",
  "deny",
  "escalate-to-human",
]);

function isValidChoiceAnswer(answer: unknown): answer is ChoiceAnswer & {
  readonly value: AnswerForMeDecision;
} {
  if (typeof answer !== "object" || answer === null) return false;
  const rec = answer as Record<string, unknown>;
  return (
    rec.kind === "choice" &&
    typeof rec.value === "string" &&
    VALID_DECISIONS.has(rec.value) &&
    typeof rec.confidence === "number" &&
    Number.isFinite(rec.confidence) &&
    rec.confidence >= 0 &&
    rec.confidence <= 1
  );
}

function publishApprovalJudged(fact: ApprovalJudgedFact): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (Option.isNone(busOpt)) return;
    // The judge runs on the run's own fiber, so the active run scope names it.
    const run = yield* currentRunContext;
    yield* busOpt.value
      .publish({
        _tag: "ApprovalJudged",
        ...(run !== null ? { taskId: runTaskId(run) } : {}),
        toolName: fact.toolName,
        effect: fact.effect,
        tier: fact.tier,
        ...(fact.model !== undefined ? { model: fact.model } : {}),
        decision: fact.decision,
        ...(fact.confidence !== undefined ? { confidence: fact.confidence } : {}),
        rationale: fact.rationale,
        latencyMs: fact.latencyMs,
      })
      .pipe(
        Effect.catchAllCause((cause) =>
          Cause.isInterruptedOnly(cause) ? Effect.failCause(cause) : Effect.void,
        ),
      );
  });
}

function invokeHumanFallback(
  req: AnswerForMeRequest,
  escalationReason: string,
  judgment: ApprovalJudgedFact,
  humanFallback: AnswerForMeOptions["humanFallback"],
): Effect.Effect<AnswerForMeOutcome, never> {
  if (humanFallback === undefined) {
    return Effect.succeed({
      approve: false,
      reason: `${escalationReason} No human approval decider attached (headless) — denied (fail-closed).`,
      judgment,
    });
  }
  return Effect.suspend(() =>
    humanFallback({ ...req, escalationReason }),
  ).pipe(
    Effect.map((decision): AnswerForMeOutcome => ({
      approve: decision.approve,
      ...(decision.reason !== undefined
        ? { reason: decision.reason }
        : !decision.approve
          ? { reason: escalationReason }
          : {}),
      judgment,
    })),
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed<AnswerForMeOutcome>({
            approve: false,
            reason: `${escalationReason} Human fallback failed (${Cause.pretty(cause)}) — denied (fail-closed).`,
            judgment,
          }),
    ),
  );
}

/**
 * Evaluate one paused tool call through the `answer-for-me` cascade:
 * Tier-2 deterministic red-line floor -> Tier-1 `JudgmentService` (System-1) ->
 * fail-closed fallback to human decider (or deny in headless mode).
 *
 * Emits a typed `ApprovalJudged` event on `EventBus` (when present) and returns
 * the structured {@link ApprovalJudgedFact} so the kernel can record it on `RunLedger`.
 *
 * @param req - Paused tool call details
 * @param options - Optional System-1 thresholds, red-line override, and human fallback
 * @returns Effect yielding an {@link AnswerForMeOutcome} (never fails)
 */
export function evaluateAnswerForMe(
  req: AnswerForMeRequest,
  options: AnswerForMeOptions = {},
): Effect.Effect<AnswerForMeOutcome, never> {
  return Effect.gen(function* () {
    const startMs = Date.now();
    const defaultRoot = yield* currentFileRoot;
    const workspaceRoots =
      req.workspaceRoots && req.workspaceRoots.length > 0
        ? req.workspaceRoots
        : options.workspaceRoots && options.workspaceRoots.length > 0
          ? options.workspaceRoots
          : [defaultRoot];

    const effectiveReq: AnswerForMeRequest = {
      ...req,
      workspaceRoots,
      ...(req.taskGoal === undefined && options.taskGoal !== undefined
        ? { taskGoal: options.taskGoal }
        : {}),
    };

    // ── Tier 2: Hard red-line floor (checked BEFORE System-1) ────────────────
    if (options.allowRedLineAutoApprove !== true) {
      const redLine = checkApprovalRedLine(effectiveReq);
      if (redLine.hit) {
        const fact: ApprovalJudgedFact = {
          toolName: req.toolName,
          effect: req.resolvedEffect,
          tier: "redline",
          decision: "escalate-to-human",
          rationale: redLine.reason,
          latencyMs: Date.now() - startMs,
        };
        yield* publishApprovalJudged(fact);
        return yield* invokeHumanFallback(
          effectiveReq,
          redLine.reason,
          fact,
          options.humanFallback,
        );
      }
    }

    // ── Effect filter (e.g. Auto Stage-2 evaluates `unknown` only) ───────────
    if (
      options.allowedEffects !== undefined &&
      !options.allowedEffects.includes(req.resolvedEffect)
    ) {
      const rationale = `Approval judge skipped: effect "${req.resolvedEffect}" requires human approval (allowed effects: ${options.allowedEffects.join(", ") || "none"}).`;
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "redline",
        decision: "escalate-to-human",
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        rationale,
        fact,
        options.humanFallback,
      );
    }

    // ── Tier 1: Existing System-1 JudgmentService ────────────────────────────
    const judgmentOpt = yield* Effect.serviceOption(JudgmentService);
    if (Option.isNone(judgmentOpt)) {
      const rationale =
        "System-1 JudgmentService is not configured — escalating to human (fail-closed).";
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(options.model !== undefined ? { model: options.model } : {}),
        decision: "escalate-to-human",
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        rationale,
        fact,
        options.humanFallback,
      );
    }

    const judgmentSvc = judgmentOpt.value;
    if (
      options.system1Only === true &&
      (judgmentSvc.backend === undefined || !SYSTEM1_JUDGMENT_BACKENDS.has(judgmentSvc.backend))
    ) {
      const rationale = `Approval judge skipped: backend "${judgmentSvc.backend ?? "unknown"}" is not a System-1 backend (allowed: ${[...SYSTEM1_JUDGMENT_BACKENDS].join(", ")}) — escalating to human (fail-closed).`;
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(judgmentSvc.backend !== undefined ? { model: options.model ?? judgmentSvc.backend } : options.model !== undefined ? { model: options.model } : {}),
        decision: "escalate-to-human",
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        rationale,
        fact,
        options.humanFallback,
      );
    }
    const modelLabel = options.model ?? judgmentSvc.backend;
    const timeoutMs =
      options.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : defaultAnswerTimeoutMs(judgmentSvc.backend);
    const minConfidence =
      options.minConfidence !== undefined &&
      Number.isFinite(options.minConfidence) &&
      options.minConfidence >= 0 &&
      options.minConfidence <= 1
        ? options.minConfidence
        : DEFAULT_MIN_CONFIDENCE;

    const state: JudgmentEntry = {
      toolName: effectiveReq.toolName,
      arguments: toJudgmentJson(effectiveReq.arguments),
      resolvedEffect: effectiveReq.resolvedEffect,
      taskGoal: effectiveReq.taskGoal ?? null,
      workspaceRoots: [...workspaceRoots],
      reason: effectiveReq.reason ?? null,
    };

    const askResult = yield* Effect.suspend(() =>
      judgmentSvc.ask({
        state,
        questions: APPROVAL_CHOICE_QUESTIONS,
        ...(options.model !== undefined ? { model: options.model } : {}),
      }),
    ).pipe(
      Effect.timeoutTo({
        duration: timeoutMs,
        onSuccess: (answers) => ({ ok: true as const, answers }),
        onTimeout: () => ({
          ok: false as const,
          reason: `System-1 approval judge timed out after ${timeoutMs}ms — escalating fail-closed.`,
        }),
      }),
      Effect.catchAll((err) =>
        Effect.succeed({
          ok: false as const,
          reason: `System-1 approval judge failed (${err._tag}: ${err.message}) — escalating fail-closed.`,
        }),
      ),
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.failCause(cause)
          : Effect.succeed({
              ok: false as const,
              reason: `System-1 approval judge defect (${Cause.pretty(cause)}) — escalating fail-closed.`,
            }),
      ),
    );

    if (!askResult.ok) {
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        decision: "escalate-to-human",
        rationale: askResult.reason,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        askResult.reason,
        fact,
        options.humanFallback,
      );
    }

    const rawAnswer = (askResult.answers as Record<string, unknown>).verdict;
    if (!isValidChoiceAnswer(rawAnswer)) {
      const rationale =
        "System-1 approval judge returned malformed verdict — escalating fail-closed.";
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        decision: "escalate-to-human",
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        rationale,
        fact,
        options.humanFallback,
      );
    }

    const { value: decision, confidence } = rawAnswer;

    if (confidence < minConfidence) {
      const rationale =
        `System-1 judge returned "${decision}" with low confidence ` +
        `(${confidence.toFixed(2)} < ${minConfidence.toFixed(2)}) — escalating fail-closed.`;
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        decision: "escalate-to-human",
        confidence,
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        rationale,
        fact,
        options.humanFallback,
      );
    }

    if (decision === "escalate-to-human") {
      const rationale =
        `System-1 judge (${modelLabel ?? "judgment"}) escalated "${req.toolName}" ` +
        `[${req.resolvedEffect}] to human (confidence ${confidence.toFixed(2)}).`;
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        decision: "escalate-to-human",
        confidence,
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return yield* invokeHumanFallback(
        effectiveReq,
        rationale,
        fact,
        options.humanFallback,
      );
    }

    if (decision === "deny") {
      const rationale =
        `System-1 judge (${modelLabel ?? "judgment"}) denied "${req.toolName}" ` +
        `[${req.resolvedEffect}] (confidence ${confidence.toFixed(2)}).`;
      const fact: ApprovalJudgedFact = {
        toolName: req.toolName,
        effect: req.resolvedEffect,
        tier: "system1",
        ...(modelLabel !== undefined ? { model: modelLabel } : {}),
        decision: "deny",
        confidence,
        rationale,
        latencyMs: Date.now() - startMs,
      };
      yield* publishApprovalJudged(fact);
      return {
        approve: false,
        reason: rationale,
        judgment: fact,
      };
    }

    const rationale =
      `System-1 judge (${modelLabel ?? "judgment"}) approved "${req.toolName}" ` +
      `[${req.resolvedEffect}] (confidence ${confidence.toFixed(2)}).`;
    const fact: ApprovalJudgedFact = {
      toolName: req.toolName,
      effect: req.resolvedEffect,
      tier: "system1",
      ...(modelLabel !== undefined ? { model: modelLabel } : {}),
      decision: "approve",
      confidence,
      rationale,
      latencyMs: Date.now() - startMs,
    };
    yield* publishApprovalJudged(fact);
    return {
      approve: true,
      reason: rationale,
      judgment: fact,
    };
  });
}
