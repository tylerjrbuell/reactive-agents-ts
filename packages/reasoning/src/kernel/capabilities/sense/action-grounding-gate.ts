// File: src/kernel/capabilities/sense/action-grounding-gate.ts
//
// The action-grounding arm of the shared terminal mint (`finalizeStrategyResult`,
// AGENTS.md pitfall 12). Coding-agent spike 2026-11-30, gap N1: a run whose task
// asked for a change reported `success` with no successful change in its ledger.
//
// Two opt-in halves, one verdict:
//   1. `harness.actionGrounding`: the pure ledger rule (verify/action-grounding.ts).
//   2. `harness.verifyCommand`: after a run that made at least one successful
//      action call, run the declared command through the registered
//      `shell-execute` tool (same allowlist and sandbox as the model's calls).
//      A non-zero exit fails the run with the output tail as the reason.
//
// Both off => returns `{}` without reading anything (byte-identical terminal).
// Every evaluation emits ONE `action_grounding` guard-fired record, so a trace
// shows what the gate saw even when it passed.

import { Effect } from "effect";
import { ToolService } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../../types/index.js";
import type { RunLedger } from "../../ledger/run-ledger.js";
import type { ResolvedHarness } from "../../../harness-config.js";
import { resolveCurrentTurn } from "../../contract/current-turn.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import {
  judgeActionGrounding,
  verifyCommandFailure,
  type VerifyCommandResult,
} from "../verify/action-grounding.js";

/** Runs a verify command. Production: {@link runVerifyCommandViaShellTool}. */
export type VerifyCommandRunner = (command: string, taskId: string) => Effect.Effect<VerifyCommandResult, never>;

/** The shell tool's result fields this gate reads (`{ executed, output, stderr, exitCode }` or a refusal `{ executed: false, error }`). */
const shellField = (v: unknown, key: "executed" | "output" | "stderr" | "error" | "exitCode"): unknown => {
  if (typeof v !== "object" || v === null) return undefined;
  for (const [k, value] of Object.entries(v)) if (k === key) return value;
  return undefined;
};

/**
 * Run `command` through the registered `shell-execute` tool. No ToolService, no
 * shell tool, a refusal or a missing approval => `ran: false` (never a failure).
 */
export const runVerifyCommandViaShellTool: VerifyCommandRunner = (command, taskId) =>
  Effect.gen(function* () {
    const svc = yield* Effect.serviceOption(ToolService);
    if (svc._tag === "None") return { ran: false, detail: "no tool service in this run" };
    return yield* svc.value
      .execute({ toolName: "shell-execute", arguments: { command }, agentId: "harness:verify-command", sessionId: taskId })
      .pipe(
        Effect.map((out): VerifyCommandResult => {
          const r = out.result;
          const code = shellField(r, "exitCode");
          const exitCode = typeof code === "number" ? code : undefined;
          const text = [shellField(r, "output"), shellField(r, "stderr"), shellField(r, "error")]
            .filter((x): x is string => typeof x === "string")
            .join("\n");
          if (shellField(r, "executed") === false || exitCode === undefined) {
            return { ran: false, detail: text.length > 0 ? text : "the shell tool did not run the command" };
          }
          return { ran: true, exitCode, detail: text };
        }),
        Effect.catchAll((err) =>
          Effect.succeed<VerifyCommandResult>({ ran: false, detail: `verify command could not run: ${err._tag}` }),
        ),
      );
  });

/**
 * Judge the run at the terminal mint. Returns `failure` (one sentence for
 * `result.error`) when the run must not report success, else `{}`. `fenced`
 * runs (paused, auxiliary, already failed or abstained) are not judged.
 */
export function judgeActionGroundingAtTerminal(args: {
  readonly harness: ResolvedHarness;
  /** The run's task (`policy.actionTask`); absent => the ledger rule is skipped. */
  readonly task: string | undefined;
  readonly currentTurnText: string | undefined;
  readonly output: string;
  readonly steps: readonly ReasoningStep[];
  readonly ledger: RunLedger | undefined;
  /** `false` = no domain tool was offered: nothing to act with, the ledger rule is skipped. */
  readonly toolsVisible: boolean | undefined;
  readonly fenced: boolean;
  readonly taskId: string;
  readonly runVerifyCommand?: VerifyCommandRunner;
}): Effect.Effect<{ readonly failure?: string }, never> {
  return Effect.gen(function* () {
    const { harness } = args;
    if ((harness.actionGrounding !== true && harness.verifyCommand === undefined) || args.fenced) return {};
    const turn = args.task !== undefined ? resolveCurrentTurn(args.task, args.currentTurnText).text : "";
    const verdict = judgeActionGrounding({ task: turn, answer: args.output, steps: args.steps, ledger: args.ledger });
    const ruleOn = harness.actionGrounding === true && args.task !== undefined && args.toolsVisible !== false;
    let failure = ruleOn && !verdict.grounded ? verdict.reason : undefined;
    let verify: { readonly command: string; readonly result: VerifyCommandResult } | undefined;
    if (failure === undefined && harness.verifyCommand !== undefined && verdict.tally.succeeded > 0) {
      const run = args.runVerifyCommand ?? runVerifyCommandViaShellTool;
      const result = yield* run(harness.verifyCommand, args.taskId);
      verify = { command: harness.verifyCommand, result };
      failure = verifyCommandFailure(harness.verifyCommand, result);
    }
    yield* emitGuardFired({
      taskId: args.taskId,
      iteration: args.steps.filter((s) => s.type === "thought").length,
      guard: "action_grounding",
      outcome: failure !== undefined ? "terminate" : verify !== undefined && !verify.result.ran ? "warn" : "pass",
      reason: failure ?? (verdict.grounded ? "grounded" : verdict.code),
      metadata: {
        rule: ruleOn,
        actionsSucceeded: verdict.tally.succeeded,
        actionsFailed: verdict.tally.failed,
        ...(verdict.grounded ? {} : { code: verdict.code }),
        ...(verify !== undefined
          ? {
              verifyCommand: verify.command,
              verifyRan: verify.result.ran,
              ...(verify.result.exitCode !== undefined ? { verifyExitCode: verify.result.exitCode } : {}),
              verifyDetail: verify.result.detail.slice(-400),
            }
          : {}),
      },
    });
    return failure !== undefined ? { failure } : {};
  });
}
