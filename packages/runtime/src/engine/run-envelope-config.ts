/**
 * run-envelope-config.ts — the ONE `ReactiveAgentsConfig → RunEnvelope` mapping.
 *
 * The cross-cutting cascade (2026-07-22) deleted seven hand-threaded strategy
 * input fields and replaced them with an ambient `RunEnvelope`. That fixed the
 * drop INSIDE the reasoning package — but it left the drop site one level up:
 * THREE runtime builders (`reasoning-think.ts`, `reasoning-harness-hooks.ts`,
 * `verification-think-retry.ts`) each re-enumerated the config→envelope mapping
 * by hand, and each of them ends in an `as unknown as ReasoningExecuteRequest`
 * cast, so the compiler checked nothing about `envelope`. A new wither would
 * have had to be remembered at 3 sites, which is the original defect class with
 * a smaller N (review finding I3, 2026-07-23).
 *
 * This module is that one seam. A new cross-cutting concern is added by editing
 * `BuildRunEnvelopeOptions` (reasoning) and this function — nothing else.
 * `scripts/check-cross-cutting.sh` check 4 fails CI if a reasoning execute
 * request is built without going through it.
 */
import {
  buildRunEnvelope,
  wrapApprovalDecider,
  defaultToolDisclosureMode,
  fromDisclosureMode,
} from "@reactive-agents/reasoning";
import type {
  BlockApprovalDecider,
  BuildRunEnvelopeOptions,
  PendingApproval,
  RunEnvelopeData,
} from "@reactive-agents/reasoning";
import { Effect } from "effect";
import { evaluateAnswerForMe, type AnswerForMeRequest, type ApprovalJudgedFact } from "@reactive-agents/tools";
import type { RunPosture, TaskContract } from "@reactive-agents/core";
import type { ReactiveAgentsConfig } from "../types.js";
import { disclosureHarness } from "./tool-disclosure.js";
import { liveApprovalDecider, liveAskUser, withDecisionTimeout } from "./human-gate.js";

/**
 * The `answer-for-me` judge as a durable-detach pre-pause check: settles one
 * gated call (`approve` / `deny`) or returns `escalate` (could not decide), in
 * which case the kernel pauses for the human card. Shape of
 * `ResolvedApprovalPolicy.preJudge` (reasoning). `answerForMe` goes with it: the
 * kernel reads the judge's model there when the policy's `timeoutMs` cuts it off.
 */
type PreApprovalJudge = (pending: PendingApproval) => Effect.Effect<{
  readonly verdict: "approve" | "deny" | "escalate";
  readonly reason?: string;
  readonly judgment?: ApprovalJudgedFact;
}>;

/**
 * Resolve the disclosure-mode floor for the harness config: the profile's
 * explicit `toolDisclosureMode`, else its tier's default
 * (`CONTEXT_PROFILES[tier].toolDisclosureMode` via reasoning's
 * `defaultToolDisclosureMode`: `auto` on local and mid, `discover` on large
 * and frontier; no tier ⇒ `local` on Ollama, else `mid`, the runner's own
 * fallback), expanded to the real mechanism switches.
 *
 * Closes F-4 (2026-08-24 external-research-convergence amendment): a profile's
 * `toolDisclosureMode` is read, not just declared. This is the floor, not the
 * ceiling — an explicit `config.reasoningOptions.harness` field and any
 * `RA_*` env flag still win (see call site below), and `.withTools({
 * disclosure })` wins over all of them (tool-disclosure.ts).
 */
export function disclosureFloor(config: ReactiveAgentsConfig): BuildRunEnvelopeOptions["harness"] {
  return fromDisclosureMode(defaultToolDisclosureMode(config.contextProfile, config.provider));
}

/**
 * Per-pass additions the CONFIG cannot know about.
 *
 * `approvalDecision` / `interactionResponse` are one-shot FiberRef resume
 * values, not config: the runner applies them ONLY against a restored pause in
 * `resumeState` (`kernel/loop/runner.ts:595` —
 * `state.meta.awaitingApprovalFor && effectiveInput.approvalDecision`). A pass
 * that starts from a fresh kernel state provably cannot consume one, and
 * forwarding a stale decision to a LATER pass would be worse than dropping it:
 * it could satisfy a gate the human never saw. So the two continuation-style
 * builders omit them DELIBERATELY (verified 2026-07-23, review I3), and the
 * omission is expressed here as "the caller does not pass the extra" rather
 * than as a comment in three files.
 *
 * `initialAdvisory` is the conversation's prior to-do list (seeded into the
 * ledger at run start). It is per-run, not config, and only the TERMINAL pass
 * passes it: an auxiliary/continuation pass starts from a fresh ledger whose
 * facts merge into the run ledger, so re-seeding would duplicate the list.
 *
 * `auxiliaryPass` marks a pass as a FRAGMENT of a run whose grounding evidence
 * lives in a sibling pass — see `RunEnvelopePolicy.auxiliaryPass`.
 */
export type RunEnvelopeExtras = Pick<
  BuildRunEnvelopeOptions,
  "approvalDecision" | "interactionResponse" | "auxiliaryPass" | "initialAdvisory" | "planFindings"
> & {
  /**
   * Rendered between-turn environment notice (chat engine). Lands on
   * `envelope.rails.environmentUpdate`; absent ⇒ the envelope is byte-identical
   * to one built without the feature. TERMINAL pass only, like `initialAdvisory`.
   */
  readonly environmentUpdate?: string;
  /**
   * Run posture. `"plan"` lands on `envelope.rails.posture`; absent/`"execute"`
   * ⇒ the key is ABSENT (envelope byte-identical). Carried on EVERY pass
   * (terminal, continuation, verification retry): posture is a restriction, so an
   * auxiliary pass must not regain the execute tool surface.
   */
  readonly posture?: RunPosture;
  /**
   * The run's task text. Only read by the live approval gate, which shows it
   * on pending requests (`listPendingApprovals().task`). Never reaches the
   * envelope itself.
   */
  readonly runTask?: string;
  /**
   * Registered tools the approval policy must gate in addition to the
   * configured list: tools registered after build (MCP, sub-agent tools,
   * `registerTool`). Read per pass by `registeredApprovalTools`. Ignored when
   * the agent has no approval policy. Carried on EVERY pass: a continuation
   * that could call the tool must gate it too.
   */
  readonly gatedTools?: readonly string[];
};

/**
 * True when `detach` approvals wait LIVE: a `detach` policy on an agent with
 * no durable store. The kernel cannot detach a run with nowhere to persist
 * it, so the run blocks at the gate in process (`engine/human-gate.ts`) until
 * `approveRun` / `denyRun` answers. With `.withDurableRuns()` the kernel
 * pauses and the store carries the decision across processes instead.
 */
export const approvalWaitsLive = (config: ReactiveAgentsConfig): boolean =>
  config.approvalPolicy?.mode === "detach" && !config.durableRuns;

/**
 * True when a `request_user_input` question waits LIVE: user interaction is on
 * and the agent has no durable store to pause the run in. The run then asks
 * through the agent's human gate (`liveAskUser`) and continues with the
 * answer; with `.withDurableRuns()` it pauses `awaiting-interaction` instead.
 */
export const askWaitsLive = (config: ReactiveAgentsConfig): boolean =>
  config.metaTools?.userInteraction === true && !config.durableRuns;

/**
 * Plan posture is plan-only: a `.withContract` taskContract's REQUIRED tools must
 * not reach the terminal mint (`requiredToolsForJudgment` falls back to
 * `envelope.policy.taskContract.tools`), or a plan turn that cannot call them
 * would be judged ungrounded. Drops `kind: "required"` entries; `available` /
 * `forbidden` entries and every other contract field are kept. Execute posture
 * never calls this (envelope byte-identical).
 */
function withoutRequiredTools(contract: TaskContract): TaskContract {
  return { ...contract, tools: contract.tools.filter((t) => t.kind !== "required") };
}

/**
 * Build the run-wide `RunEnvelope` for one reasoning pass from the agent config.
 *
 * Every field is read from `config` exactly once, here. `approvalPolicy`'s
 * `tools` is widened from the config's array form to the `Set` the kernel gate
 * reads.
 */
export function buildRunEnvelopeFromConfig(
  config: ReactiveAgentsConfig,
  extras: RunEnvelopeExtras = {},
): RunEnvelopeData {
  const { environmentUpdate, posture, runTask, gatedTools = [], ...buildExtras } = extras;
  const live = approvalWaitsLive(config);
  const envelope = buildRunEnvelope({
    taskContract:
      posture === "plan" && config.taskContract
        ? withoutRequiredTools(config.taskContract)
        : config.taskContract,
    fabricationGuard: config.fabricationGuard,
    grounding: config.grounding,
    stallPolicy: config.stallPolicy,
    // `.withTools({ disclosure })` expanded over the `.withHarness` switches;
    // unset ⇒ the caller's harness config unchanged. See tool-disclosure.ts.
    harness: disclosureHarness(config),
    // Lowest-priority layer, beneath env — see `resolveHarnessConfig`'s
    // `profileDefault` parameter. An explicit `harness` field above, or any
    // explicit `RA_*` env var, still wins.
    harnessProfileDefault: disclosureFloor(config),
    // `.withTools({ focusedTools })`: the tool schema allocator always pins
    // these with their schema. Presentation only (never permission).
    focusedTools: config.focusedTools,
    ...(config.reasoningOptions?.modelEscalation !== undefined
      ? { modelEscalation: config.reasoningOptions.modelEscalation }
      : {}),
    ...(config.availableLazyServers !== undefined
      ? { availableLazyServers: config.availableLazyServers }
      : {}),
    approvalPolicy: config.approvalPolicy
      ? {
          // A live `detach` wait is the kernel's in-process (`block`) seam with
          // the human gate as its decider; see `approvalWaitsLive`.
          mode: live ? "block" : config.approvalPolicy.mode,
          tools: new Set([...config.approvalPolicy.tools, ...gatedTools]),
          requireFor: config.approvalPolicy.requireFor,
          // Shell command rules; the agent's shells hold the same list
          // (`approvalCommandsOf`), so a matched write runs only once approved.
          ...(config.approvalPolicy.commands !== undefined
            ? { commands: config.approvalPolicy.commands }
            : {}),
          // How long a decider waits for a person. The live gate and the
          // `onApprove` wrapper both deny on expiry.
          ...(config.approvalPolicy.timeoutMs !== undefined
            ? { timeoutMs: config.approvalPolicy.timeoutMs }
            : {}),
          // Block-mode in-process decider: lift the public `onApprove` callback
          // into the kernel's Effect-returning `decide` HERE, the ONE config→
          // envelope seam. `detach` ignores it (it pauses instead); absent in
          // block mode ⇒ `resolveBlockApproval` denies by default.
          // A live `detach` wait asks a person (approveRun/denyRun) and, like a
          // durable detach, ignores `onApprove`.
          ...(() => {
            const humanDecider: BlockApprovalDecider | undefined = live
              ? liveApprovalDecider(runTask !== undefined ? { task: runTask } : {})
              : config.approvalPolicy!.onApprove
                ? withDecisionTimeout(wrapApprovalDecider(config.approvalPolicy!.onApprove))
                : undefined;
            const afm = config.approvalPolicy!.answerForMe;
            if (afm !== undefined && afm.enabled !== false) {
              const judgeRequest = (pending: PendingApproval): AnswerForMeRequest => ({
                toolName: pending.toolName,
                arguments: pending.args,
                resolvedEffect: pending.effect ?? "unknown",
                ...(runTask !== undefined ? { taskGoal: runTask } : {}),
                ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
              });
              if (config.approvalPolicy!.mode === "detach" && !live) {
                const preJudge: PreApprovalJudge = (pending) =>
                  evaluateAnswerForMe(judgeRequest(pending), afm).pipe(
                    Effect.map((outcome) => ({
                      verdict: outcome.judgment.decision === "escalate-to-human" ? "escalate" : outcome.approve ? "approve" : "deny",
                      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
                      judgment: outcome.judgment,
                    })),
                  );
                return { preJudge, answerForMe: afm };
              }
              const decide: BlockApprovalDecider = (pending) =>
                evaluateAnswerForMe(
                  judgeRequest(pending),
                  {
                    ...afm,
                    ...(humanDecider !== undefined
                      ? {
                          humanFallback: (req) =>
                            humanDecider({
                              ...pending,
                              toolName: req.toolName,
                              args: req.arguments,
                              reason: req.escalationReason,
                            }),
                        }
                      : {}),
                  },
                );
              return { decide };
            }
            return humanDecider !== undefined ? { decide: humanDecider } : {};
          })(),
        }
      : undefined,
    ...(askWaitsLive(config) ? { askUser: liveAskUser(runTask !== undefined ? { task: runTask } : {}) } : {}),
    ...buildExtras,
  });
  if (!environmentUpdate && posture !== "plan") return envelope;
  const rails: RunEnvelopeData["rails"] = {
    ...envelope.rails,
    ...(environmentUpdate ? { environmentUpdate } : {}),
    ...(posture === "plan" ? { posture } : {}),
  };
  return { ...envelope, rails };
}
