/**
 * emit-verifier-verdict.ts — the `VerifierVerdictEmitted` publish, moved out of
 * diagnostics.ts (LOC ceiling). diagnostics.ts re-exports it, so every import
 * path (`./diagnostics.js`, the package index) is unchanged.
 */
import { Effect } from "effect";
import { EventBus, emitErrorSwallowed, errorTag } from "@reactive-agents/core";

export function emitVerifierVerdict(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly action: string;
  readonly terminal: boolean;
  readonly verified: boolean;
  readonly summary: string;
  readonly checks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly reason?: string;
    readonly severity?: "pass" | "warn" | "reject" | "escalate";
  }[];
  /** Worst check severity; `warn` with `verified: false` reads as verified with warnings. */
  readonly severity?: "pass" | "warn" | "reject" | "escalate";
  /** Which verifier produced the verdict; the kernel's verifier (the only caller here) is the default. */
  readonly source?: "kernel" | "runtime";
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;

    yield* busOpt.value
      .publish({
        _tag: "VerifierVerdictEmitted",
        source: args.source ?? "kernel",
        taskId: args.taskId,
        iteration: args.iteration,
        action: args.action,
        terminal: args.terminal,
        verified: args.verified,
        summary: args.summary,
        ...(args.severity !== undefined ? { severity: args.severity } : {}),
        checks: args.checks,
        timestamp: Date.now(),
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitVerifierVerdict",
            tag: errorTag(err),
          }),
        ),
      );
  });
}
