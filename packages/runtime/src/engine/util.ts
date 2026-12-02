import { contentText, type TaskMetadata, type TerminatedBy } from "@reactive-agents/core";
import { extractCurrentTurn } from "@reactive-agents/reasoning";

/**
 * Shared utilities used across phase modules. Keep this file tiny — only put
 * helpers here that are used by 2+ phases. Single-phase helpers stay in their
 * phase module.
 */

// HS-cleanup-1 (2026-05-23): framework markup is stripped at producers
// (think.ts + step.metadata.frameworkInstrumentation). Runtime no longer
// needs stripFrameworkLeaks; the shim was removed from this file along with
// its callers in `sanitizeOutput` and `normalizeReasoningResult`.

/**
 * Resolve the effective model name for telemetry, snapshot, and capability lookup.
 *
 * Handles the schema's `selectedModel` field shape variance (string on the legacy/
 * reactive paths, object with a `.model` property on the reasoning paths).
 * Replaces the `(ctx.selectedModel as any)?.model ?? ctx.selectedModel ?? config.defaultModel ?? "unknown"`
 * pattern that was previously inlined at execution-engine.ts:834 and :950 (W26-A step 2).
 */
export function resolveModelName(
  ctx: { selectedModel?: unknown; provider?: unknown },
  config: { defaultModel?: unknown },
): string {
  const sel = ctx.selectedModel;
  if (
    sel &&
    typeof sel === "object" &&
    "model" in sel &&
    typeof (sel as { model: unknown }).model === "string"
  ) {
    return (sel as { model: string }).model;
  }
  if (typeof sel === "string") return sel;
  if (typeof config.defaultModel === "string") return config.defaultModel;
  return "unknown";
}

/**
 * Extract a human-readable string from a task input. The input may be:
 * - a plain string (returned as-is)
 * - an object with a `question` field (returned)
 * - anything else (JSON-stringified)
 */
export function extractTaskText(input: unknown): string {
  if (typeof input === "string") return input;
  if (typeof input === "object" && input !== null) {
    const q = (input as Record<string, unknown>).question;
    if (typeof q === "string") return q;
  }
  return JSON.stringify(input);
}

/**
 * The user's CURRENT ask only. Chat callers inline prior turns into the task
 * text; intent readers (tool relevance, literal-mention, strategy/complexity
 * routing, skill/experience queries) must use this, never `extractTaskText`,
 * or they classify on old turns. Execution/verification/telemetry that needs
 * the full task keeps `extractTaskText`.
 *
 * Pass `task.metadata` when you have it: a producer-typed `currentTurn` is the
 * current turn (no marker parsing); absent or blank, the text markers decide.
 */
export function extractIntentText(input: unknown, metadata?: Pick<TaskMetadata, "currentTurn">): string {
  return typedCurrentTurnText(metadata) ?? extractCurrentTurn(extractTaskText(input)).text.trim();
}

/** The text of `metadata.currentTurn`, or `undefined` when absent or blank. */
export function typedCurrentTurnText(metadata?: Pick<TaskMetadata, "currentTurn">): string | undefined {
  const turn = metadata?.currentTurn;
  if (turn === undefined) return undefined;
  const text = contentText(turn.content).trim();
  return text.length > 0 ? text : undefined;
}

/**
 * Returns `allowedTools` names that don't match any registered tool name.
 *
 * Used at bootstrap to warn when the caller specified tool names that are not
 * actually registered (e.g. a typo or an MCP tool name change). Trims each
 * entry so whitespace typos (" recall") don't produce false positives —
 * mirrors the ToolService filter layer normalization.
 *
 * Hoisted from `execution-engine.ts:298` (W23 step 4); re-exported there for
 * backward compatibility.
 */
export function checkAllowedToolsMismatch(
  allowedTools: readonly string[],
  registeredTools: readonly { name: string }[],
): string[] {
  const registered = new Set(registeredTools.map((t) => t.name));
  return allowedTools.filter((name) => !registered.has(name.trim()));
}

/** Map SkillResolver rows on execution metadata into `brief` skill entries. */
export function briefResolvedSkillsFromMetadata(
  metadata: Record<string, unknown>,
): readonly { readonly name: string; readonly purpose: string }[] | undefined {
  const rs = metadata.resolvedSkills;
  if (!Array.isArray(rs) || rs.length === 0) return undefined;
  const out: { name: string; purpose: string }[] = [];
  for (const item of rs) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const name = rec.name;
    if (typeof name !== "string" || name.length === 0) continue;
    const description = rec.description;
    out.push({
      name,
      purpose: typeof description === "string" ? description : "",
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Strip internal agent metadata from output before it reaches the user.
 * This is a safety net — strategies should sanitize their own output, but
 * this catches anything that slips through.
 *
 * Hoisted from `execution-engine.ts` (W24-E step 1).
 */
export function sanitizeOutput(text: string): string {
  if (!text || text.length === 0) return text;
  let result = text;
  // Strip <think>...</think> tags, but capture the last block as a fallback
  // in case the model (e.g. cogito) puts the entire answer inside <think>.
  const thinkBlocks: string[] = [];
  result = result.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    thinkBlocks.push(inner.trim());
    return "";
  });
  // Strip "FINAL ANSWER:" prefix
  result = result.replace(/^FINAL ANSWER:\s*/i, "");
  // Strip internal step markers
  result = result.replace(/^\[(?:STEP \d+\/\d+|EXEC s\d+|SYNTHESIS|REFLECT \d+|SKIP s\d+|PATCH)\]\s*/gim, "");
  // Strip ReAct protocol prefixes at line start
  result = result.replace(/^(?:Thought|Action|Action Input|Observation):\s*/gim, "");
  // Strip tool call echo lines: "tool/name: {json}"
  result = result.replace(/^[\w\-]+\/[\w\-]+:\s*\{[^}]*\}\s*$/gm, "");
  // Strip lines that are just raw JSON with internal keys
  result = result.replace(/^\s*\{\s*"(?:recipient|toolName|callId|stepId|_tag)"[^}]*\}\s*$/gm, "");
  // Collapse multiple blank lines
  result = result.replace(/\n{3,}/g, "\n\n");
  result = result.trim();
  // Fallback: if stripping <think> blocks left nothing, use the last paragraph
  // of the last <think> block (models like cogito embed the answer inside thinking).
  if (!result && thinkBlocks.length > 0) {
    const lastBlock = thinkBlocks[thinkBlocks.length - 1] ?? "";
    const paragraphs = lastBlock.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length > 0);
    result = paragraphs[paragraphs.length - 1] ?? lastBlock;
  }
  return result;
}

// ─── Task Complexity Classification ───

// MOVE-3 Phase 3 (2026-05-26) — type unification. Pre-Phase-3 this file
// owned a duplicate `TaskComplexity = "trivial" | "moderate" | "complex"`
// 3-value type definition that lived alongside the canonical 4-value
// `TaskComplexity = "trivial" | "moderate" | "complex" | "expert"` at
// `telemetry-enrichment.ts:25`. Both types were exported under the same
// name in the same package; `ctx.metadata.taskComplexity` was typed
// against the 4-value version (`types.ts:13`) and assignment compiled
// only because the 3-value is a structural subset. This duplication was
// the master-plan §3 root-cause #1 deficit at the type level: same
// concept defined twice with subtly different vocabularies. Phase 3
// re-routes to the canonical type; `classifyComplexity` keeps its
// in-loop semantics (never returns "expert" — that classification
// requires post-execution telemetry signals the in-loop classifier
// doesn't see).
export type { TaskComplexity } from "../telemetry-enrichment.js";

/**
 * Classify a completed task run as trivial / moderate / complex based on
 * iteration count, entropy, tool usage, and termination signal.
 *
 * Return type uses the 3-value subset literal; the function signature
 * declares the canonical 4-value type via the type-only import above so
 * callers see one TaskComplexity across the package.
 *
 * Hoisted from `execution-engine.ts` (W24-E step 1). Type unified
 * MOVE-3 Phase 3 (2026-05-26).
 */
export function classifyComplexity(
  iteration: number,
  entropy: { composite: number } | undefined,
  toolCallCount: number,
  terminatedBy: string,
): "trivial" | "moderate" | "complex" {
  const stoppedUnfinished = terminatedBy === "max_iterations" || terminatedBy === "guard_stop";
  if (iteration <= 1 && toolCallCount === 0 && !stoppedUnfinished) return "trivial";
  if (toolCallCount <= 2 && iteration <= 3 && (entropy ? entropy.composite < 0.4 : true)) return "moderate";
  return "complex";
}

/** The coarse run-outcome enum of the telemetry / learning / debrief lanes. */
export type RunOutcomeClass = "success" | "partial" | "failure" | "abstained";

/**
 * The reactive-intelligence wire types (`RunReport.outcome`,
 * `RunCompletedData.outcome`) have no `"abstained"` member yet. Until they do,
 * an abstention crosses that ONE boundary as `"failure"`; the same record
 * carries `terminatedBy: "abstained"`, so it stays distinguishable. Learning
 * reads this only to gate skill synthesis on `"success"`, so the mapping does
 * not change what it learns.
 *
 * The remote telemetry server (api.reactiveagents.dev) can't accept
 * `"abstained"` yet (owner, 2026-11-10). Widen the wire types only after the
 * server accepts it; then delete this mapping.
 */
export function toRiWireOutcome(outcome: RunOutcomeClass): "success" | "partial" | "failure" {
  return outcome === "abstained" ? "failure" : outcome;
}

/**
 * Fold the runtime's verdict onto the classifier's. `deriveRunOutcome` reads
 * only kernel facts; a success veto or the verifier gate can fail the run AFTER
 * the kernel finished, and `failureCause` (set iff the shipped run failed)
 * carries that. A run with a cause is never a `"success"`: moved DOWN to
 * `"failure"`, never up (the classifier's own pointwise-conservative rule).
 * The debrief, telemetry and learning lanes all read this one fold.
 */
export function foldRuntimeVeto(outcome: RunOutcomeClass, failureCause: string | undefined): RunOutcomeClass {
  return outcome === "success" && failureCause !== undefined ? "failure" : outcome;
}

/**
 * Classify a finished run into the coarse outcome enum shared by the telemetry
 * record and the procedural-learning loop
 * (`"success" | "partial" | "failure" | "abstained"`).
 *
 * ONE definition because there were three hand-copied copies of this ternary
 * (telemetry-emit, local-learning x2), and all three were wrong in the same way:
 * written against a `terminatedBy` union that omitted `"abstained"`, they let an
 * honest abstention fall through to `"success"` — teaching the learning loop
 * that declining to answer is a win. See DEBT-REGISTER §3 (2026-07-23).
 *
 * ── The debrief lane is now this function too (2026-07-27)
 *
 * `debrief.ts` carried a SECOND classifier over the same inputs, and enumerating
 * the full cross product showed the two disagreed on FOUR of twelve cases — the
 * register had logged only one of them:
 *
 *   terminatedBy         errors   engine     debrief
 *   final_answer_tool    yes      success    partial
 *   final_answer         yes      success    partial
 *   end_turn             yes      failure    partial
 *   llm_error            no       success    failure
 *
 * Resolved POINTWISE-CONSERVATIVE: wherever they disagreed, the harsher verdict
 * wins. That direction is deliberate and matches the trust receipt's own rule —
 * a shared honesty surface may move a run DOWN but never up, so unifying cannot
 * manufacture a better-looking result than either lane already produced. Three
 * of the four cells were genuine semantic splits where either reading was
 * arguable; the fourth (`llm_error` → `"success"`) was simply a bug.
 */
export function deriveRunOutcome(
  terminatedBy: TerminatedBy,
  hadErrors: boolean,
  kernelStatus?: string,
): RunOutcomeClass {
  // The agent honestly declined (owner decision 2026-11-10: abstention is a
  // first-class outcome). Nothing was delivered, so it is not a success and
  // must never be reinforced as one; but an honest "I can't" is not a failure
  // either, so telemetry, debriefs and learning record it on its own label.
  // The kernel's own `abstained` status counts under any termination label.
  if (terminatedBy === "abstained" || kernelStatus === "abstained") return "abstained";

  // The kernel itself ended the run without delivering (strategy result status
  // "failed"): since 2026-11-10 a guard stop with no model answer fails with
  // its evidence attached instead of shipping a harness-written answer.
  // Nothing was delivered, so a `guard_stop` / `max_iterations` / `end_turn`
  // label must not read as "partial" or "success" here. A guard stop where the
  // MODEL wrote a draft ends `partial` in the kernel and keeps the "partial"
  // verdict below.
  if (kernelDeliveredNothing(kernelStatus)) return "failure";

  // A provider failure is not a success. This used to fall through to the
  // trailing `return "success"` whenever the loop happened to collect no error
  // strings — so a run whose LLM call died could be recorded as a clean win,
  // and `recordOutcome(skillId, outcome !== "failure")` CREDITED the procedural
  // skill that led there. The debrief lane had always classified `llm_error` as
  // a failure; this is the two lanes agreeing.
  if (terminatedBy === "llm_error") return "failure";

  // Incomplete work, no provider fault — the iteration cap or a harness guard
  // (loop / stall / low progress) stopped the run before it finished.
  if (terminatedBy === "max_iterations" || terminatedBy === "guard_stop") return "partial";

  // Errors occurred during the loop. An explicit finish (`final_answer` /
  // `final_answer_tool`) means the agent recovered and delivered — "partial",
  // not "success": something went wrong on the way and saying otherwise
  // overstates the run. Anything else stopped without claiming an answer while
  // errors were outstanding, which is a failure.
  if (hadErrors) {
    return terminatedBy === "final_answer_tool" || terminatedBy === "final_answer"
      ? "partial"
      : "failure";
  }

  return "success";
}

/**
 * Did the kernel end the run without delivering an answer? True for the
 * strategy result statuses `"failed"` and `"abstained"` (owner decision
 * 2026-11-10: both ship output "" with the cause on `error`). `rr.status` is a
 * string at the runtime boundary, so every reader that must tell "the kernel
 * delivered nothing" from `completed`/`partial` goes through this one check.
 */
export function kernelDeliveredNothing(status: string | undefined): boolean {
  return status === "failed" || status === "abstained";
}

/**
 * Did the terminal mint ENFORCE an honest abstention on this result?
 *
 * Review C1 fenced enforcement OFF for auxiliary passes (verification retries,
 * post-think continuations) — those passes cannot ground themselves and were
 * destroying good answers. That fence has a mirror obligation: an auxiliary
 * pass must not be allowed to OVERWRITE an abstention the terminal pass
 * honestly produced. The continuation hooks and the verification retry
 * unconditionally replace `metadata.lastResponse`, so without this predicate
 * the C1 fix would trade a false abstention for a false answer: an ungrounded
 * run under `.withFabricationGuard("block")` + `.withMinIterations(2)` would
 * ship the continuation's ungrounded prose in place of the sentinel.
 *
 * Reads the records the kernel writes (`metadata.verdict.enforced`, and since
 * 2026-11-10 the strategy status `"abstained"`, which every abstention trigger
 * sets) rather than sniffing the sentinel text. An abstention ships output "",
 * so an auxiliary pass that overwrote it would refill it with an answer the
 * kernel declined to give.
 */
export function isEnforcedAbstention(
  result:
    | { readonly status?: string; readonly metadata: { readonly verdict?: { readonly enforced: boolean } } }
    | undefined,
): boolean {
  return result?.status === "abstained" || result?.metadata.verdict?.enforced === true;
}

/**
 * Normalized shape of a `ReasoningService.execute()` result, after defensive
 * validation. Hoisted from `execution-engine.ts:237` (W23 step 6a-2 prep)
 * so both the engine and inline-path modules can share the helper.
 */
export type ExecutionReasoningResult = {
  output: unknown;
  status: string;
  strategy?: string;
  /** Kernel failure detail (provider 413/400 message) carried through normalization. */
  error?: string;
  steps?: readonly { id: string; type: string; content: string; metadata?: { toolUsed?: string; duration?: number } }[];
  metadata: { cost: number; tokensUsed: number; inputTokens?: number; outputTokens?: number; stepsCount: number; /** Iterations of this pass; absent when no kernel ran it. */ kernelIterations?: number; strategyFallback?: boolean; planOnly?: boolean; confidence?: number; llmCalls?: number; terminatedBy?: string; rawTerminatedBy?: string; selectedStrategy?: string; /** #40 honesty channel (Task 3): the kernel's own harness-authorship flag, present iff `onlyHarnessAuthorshipFailed` fired at the terminal verifier gate. */ harnessAuthoredOutput?: boolean; awaitingApprovalFor?: { gateId: string; toolName: string; args: unknown }; /** Agentic-UI interaction rail (Task 10): the paused interaction descriptor — present iff terminatedBy === "awaiting-interaction". */ awaitingInteractionFor?: { interactionId: string; kind: string; prompt: string; schemaJson: string }; /** O3 C1: run-level abstention surface — present iff terminatedBy === "abstained". */ abstention?: { reason: string; missing: readonly string[] };
    /**
     * W5 fold (kernel review Important 2): the completion-envelope honesty
     * markers minted by `honestEnvelopeMetadata` (W5.1 contract-coverage cap +
     * honest-partial lanes). They must cross the normalize boundary on EVERY
     * pass (primary, retry, hooks), same whitelist-drop class DEBT-REGISTER
     * §3 tracks for runLedger/verdict/abstention. The engine's
     * outstanding-partition success veto and the result.metadata forwarding
     * read these.
     */
    outstandingCriteria?: readonly string[];
    budgetTerminalPartial?: boolean;
    verificationWarning?: string;
    /** Cross-cutting cascade Task 9: terminal judgment record, preserved through normalization so the engine can forward it onto `TaskResult.metadata.verdict`. */
    verdict?: { enforced: boolean; groundedOnRequired?: boolean; contractSatisfied?: boolean; failed: readonly string[]; auxiliaryPass?: boolean; repairGaps?: readonly string[] };
    /** Cross-cutting cascade Task 9: the typed extension slot (DEBT-REGISTER §3), preserved through normalization so the engine can forward it onto `TaskResult.metadata.extensions` verbatim. */
    extensions?: Readonly<Record<string, unknown>>;
    /**
     * The append-only RunLedger (Wave C1 ledger-convergence), forwarded by every
     * strategy via `extraMetadata.runLedger`. Structurally typed here to mirror
     * the `ctx.metadata.reasoningResult` declaration in `runtime/src/types.ts`.
     *
     * DEBT-REGISTER §3 (2026-07-23): this field was MISSING from the whitelist
     * rebuild below while `types.ts` declared it, so `rr.metadata.runLedger` was
     * `undefined` on every real engine run and both of the engine's readers
     * silently saw nothing. Two types describing one slot, one narrower in fact:
     * no compile error, total data loss.
     *
     * Wave C.2: it is now the REAL `RunLedger` rather than a hand-written
     * structural mirror of it — the mirror was the drift the note above
     * describes, waiting to happen a second time, and the run-scoped merge
     * (`ledger/run-scope.ts`) needs the true entry union to be type-safe.
     */
    runLedger?: import("@reactive-agents/reasoning").RunLedger;
    /**
     * Full (uncompressed) tool-result store, forwarded by the reactive strategy
     * via `extraMetadata.scratchpad` (packages/reasoning/src/strategies/reactive.ts).
     * Same failure mode this file documents repeatedly above (runLedger,
     * verdict, abstention, harnessAuthoredOutput): the whitelist rebuild below
     * silently drops any field not explicitly listed here.
     */
    scratchpad?: Readonly<Record<string, string>>;
    /**
     * The tool-call dialect the kernel last resolved (`state.meta.lastDialectObserved`,
     * relayed by `kernelTerminalMetadata`). Calibration learning and the RunReport
     * read it; the whitelist rebuild dropped it, so every observation recorded
     * "none" (calibration-by-class spike, 2026-12-02).
     */
    lastDialectObserved?: ObservedDialect;
  };
};

/** The tool-call dialects a run observation records (`RunObservation.dialect`). */
export type ObservedDialect = "native-fc" | "fenced-json" | "pseudo-code" | "nameless-shape" | "none";

const OBSERVED_DIALECTS: readonly ObservedDialect[] = ["native-fc", "fenced-json", "pseudo-code", "nameless-shape", "none"];

/**
 * The observed dialect on a reasoning result's metadata, or "none" when it is
 * absent or not a known dialect (a run that made no tool call).
 */
export function readObservedDialect(metadata: unknown): ObservedDialect {
  if (typeof metadata !== "object" || metadata === null) return "none";
  const raw: unknown = Reflect.get(metadata, "lastDialectObserved");
  return OBSERVED_DIALECTS.find((d) => d === raw) ?? "none";
}

export function normalizeReasoningResult(
  value: unknown,
): ExecutionReasoningResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const metadata = candidate.metadata;
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const md = metadata as Record<string, unknown>;
  if (
    typeof md.cost !== "number" ||
    typeof md.tokensUsed !== "number" ||
    typeof md.stepsCount !== "number"
  ) {
    return undefined;
  }

  return {
    output: candidate.output,
    status: typeof candidate.status === "string" ? candidate.status : "error",
    strategy: typeof candidate.strategy === "string" ? candidate.strategy : undefined,
    // Preserve the kernel failure detail (provider 413/400 message) through the
    // whitelist rebuild — without this the engine falls back to a generic
    // "Reasoning failed" and the real cause is lost.
    error: typeof candidate.error === "string" ? candidate.error : undefined,
    steps: Array.isArray(candidate.steps)
      ? (candidate.steps as ExecutionReasoningResult["steps"])
      : undefined,
    metadata: {
      cost: md.cost,
      tokensUsed: md.tokensUsed,
      inputTokens: typeof md.inputTokens === "number" ? md.inputTokens : undefined,
      outputTokens: typeof md.outputTokens === "number" ? md.outputTokens : undefined,
      stepsCount: md.stepsCount,
      // The kernel's turn count for this pass (absent when no kernel ran it);
      // engine/run-kernel-turns.ts reads it. Same whitelist-drop class as below.
      kernelIterations: typeof md.kernelIterations === "number" ? md.kernelIterations : undefined,
      strategyFallback: typeof md.strategyFallback === "boolean"
        ? md.strategyFallback
        : undefined,
      // `agent.plan({ strategy })`: the strategy planned only (status partial, output empty by design; the plan is in `extensions.plan`).
      planOnly: md.planOnly === true ? true : undefined,
      confidence: typeof md.confidence === "number" ? md.confidence : undefined,
      llmCalls: typeof md.llmCalls === "number" ? md.llmCalls : undefined,
      terminatedBy: typeof md.terminatedBy === "string" ? md.terminatedBy : undefined,
      rawTerminatedBy: typeof md.rawTerminatedBy === "string" ? md.rawTerminatedBy : undefined,
      // The sub-strategy an adaptive/router run dispatched to (e.g.
      // "plan-execute-reflect" while `strategy` stays "adaptive"). Declared on
      // ExecutionReasoningResult["metadata"] above and read by
      // `reasoning-think.ts` (`result.metadata?.selectedStrategy ??
      // result.strategy`), but this rebuild never copied it: the same
      // declare-but-drop drift class DEBT-REGISTER §3 tracks for runLedger/
      // verdict/scratchpad. Without this, `AgentResult.metadata.strategyUsed`
      // reports "adaptive" on every adaptive run instead of the sub-strategy.
      selectedStrategy: typeof md.selectedStrategy === "string" ? md.selectedStrategy : undefined,
      // #40 honesty channel (Task 3, 2026-08-13): preserve the kernel's own
      // harness-authorship flag through normalization. Same failure mode
      // DEBT-REGISTER §3 documents for `runLedger`/`verdict`/`abstention`
      // below — a whitelist rebuild silently drops any field not explicitly
      // listed. Without this, `runner.ts`'s `onlyHarnessAuthorshipFailed`
      // degrade (state.meta.harnessAuthoredOutput = true, honestPartialMetadata
      // forwards it into the strategy result's metadata) never survived this
      // boundary, so `execution-engine.ts`'s `rr?.metadata?.harnessAuthoredOutput`
      // read (added to fix the SAME symptom from the other producer) always
      // saw `undefined` — found via engine-empty-output-invariant.test.ts.
      harnessAuthoredOutput: typeof md.harnessAuthoredOutput === "boolean" ? md.harnessAuthoredOutput : undefined,
      // Durable HITL (Phase D): preserve the paused-gate descriptor through
      // normalization so the engine can surface pendingApproval + persist.
      awaitingApprovalFor:
        typeof md.awaitingApprovalFor === "object" && md.awaitingApprovalFor !== null
          ? (md.awaitingApprovalFor as { gateId: string; toolName: string; args: unknown })
          : undefined,
      // Agentic-UI interaction rail (Task 10): preserve the paused-interaction
      // descriptor through normalization so the engine can surface
      // pendingInteraction + persist. Mirrors awaitingApprovalFor above.
      awaitingInteractionFor:
        typeof md.awaitingInteractionFor === "object" && md.awaitingInteractionFor !== null
          ? (md.awaitingInteractionFor as { interactionId: string; kind: string; prompt: string; schemaJson: string })
          : undefined,
      // O3 C1: preserve the run-level abstention surface through normalization.
      // Without this, the whitelist-style rebuild above strips abstention before
      // the engine can forward it onto AgentResult.
      abstention:
        typeof md.abstention === "object" && md.abstention !== null
          ? (md.abstention as { reason: string; missing: readonly string[] })
          : undefined,
      // W5 fold (kernel review Important 2): preserve the completion-envelope
      // honesty markers (W5.1 `honestEnvelopeMetadata`) through the rebuild.
      // Without this the contract-coverage cap's `outstandingCriteria` was
      // dropped at the normalize boundary on every pass, so the engine could
      // not veto success on the coarse bit and the evidence never reached
      // `AgentResult.metadata`. Same whitelist-drop class as §3 above.
      outstandingCriteria: Array.isArray(md.outstandingCriteria)
        ? (md.outstandingCriteria as readonly string[])
        : undefined,
      budgetTerminalPartial:
        typeof md.budgetTerminalPartial === "boolean" ? md.budgetTerminalPartial : undefined,
      verificationWarning:
        typeof md.verificationWarning === "string" ? md.verificationWarning : undefined,
      // Cross-cutting cascade Task 9: preserve the terminal judgment record
      // through normalization so it reaches `TaskResult.metadata.verdict`.
      // Without this the whitelist rebuild silently drops it, same failure
      // mode DEBT-REGISTER §3 tracks at the execution-engine.ts boundary.
      verdict:
        typeof md.verdict === "object" && md.verdict !== null
          ? (md.verdict as {
              enforced: boolean;
              groundedOnRequired?: boolean;
              contractSatisfied?: boolean;
              failed: readonly string[];
              auxiliaryPass?: boolean;
              repairGaps?: readonly string[];
            })
          : undefined,
      // Cross-cutting cascade Task 9: preserve the typed extension slot
      // (DEBT-REGISTER §3) through normalization, verbatim, one level deep.
      // Future strategy-contributed fields ride here with no normalize
      // edit — only this ONE namespaced key crosses the whitelist rebuild.
      extensions:
        typeof md.extensions === "object" && md.extensions !== null
          ? (md.extensions as Readonly<Record<string, unknown>>)
          : undefined,
      // DEBT-REGISTER §3 (2026-07-23): preserve the RunLedger through the
      // whitelist rebuild. `types.ts` declared this field on
      // `ctx.metadata.reasoningResult` and two engine sites read it, but this
      // rebuild never copied it — so the Wave-C1 "receipts read the ledger"
      // guarantee held only for tests calling the receipt helpers directly,
      // never for a strategy run through `ExecutionEngine`.
      runLedger: Array.isArray(md.runLedger)
        ? (md.runLedger as ExecutionReasoningResult["metadata"]["runLedger"])
        : undefined,
      // See the field comment on ExecutionReasoningResult.metadata.scratchpad —
      // same whitelist-drop failure mode as runLedger/verdict/abstention above.
      scratchpad:
        typeof md.scratchpad === "object" && md.scratchpad !== null
          ? (md.scratchpad as Readonly<Record<string, string>>)
          : undefined,
      // Same whitelist-drop class: the observed dialect feeds the run observation.
      lastDialectObserved: md.lastDialectObserved === undefined ? undefined : readObservedDialect(md),
    },
  };
}
