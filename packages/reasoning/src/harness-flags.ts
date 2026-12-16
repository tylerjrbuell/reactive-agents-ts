/**
 * Harness killswitch resolution — ONE place decides what each env flag means.
 *
 * `RA_LAZY_TOOLS` was read directly at three sites, and it gated three
 * INDEPENDENT mechanisms:
 *
 *   tool-capabilities.ts:128  `!== "0"` → register the `discover-tools` meta-tool
 *   think.ts:296              `!== "0"` → lazy per-iteration disclosure pruning
 *   system-prompt.ts:87       `=== "0"` → inject the verbose ReAct RULES block
 *
 * So `RA_LAZY_TOOLS=0` simultaneously removed discovery, disabled pruning AND
 * added a large prompt block — in opposite directions. Any ablation using it
 * moved three variables at once, which is precisely why F3 ("the kernel spends
 * model calls discovering tools the inline path simply uses") could not be
 * measured: there was no way to turn discovery off while leaving the pruning
 * that CREATES the need for discovery in place.
 *
 * That is the simplification program's root complaint in miniature — a harness
 * whose mechanisms cannot be ablated independently cannot be shown to earn
 * their cost. Splitting them is a prerequisite for measuring them, not a
 * cosmetic tidy-up.
 *
 * BACK-COMPAT IS EXACT. With no new variables set, `RA_LAZY_TOOLS=0` still
 * flips all three exactly as before, and the unset default is byte-identical to
 * the previous behaviour. The new variables are overrides: set one and it wins
 * for its own mechanism only.
 */

/** `undefined` when unset/blank, so an explicit "0" is distinguishable. */
function readFlag(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

/** A flag is OFF only on an explicit "0". Any other value is ON. */
function isOff(v: string | undefined): boolean {
  return v === "0";
}

/**
 * Per-iteration lazy tool disclosure: the visible set is
 * required ∪ relevant ∪ floor ∪ heuristic ∪ used ∪ discovered ∪ meta,
 * rather than every permitted tool.
 *
 * Default ON (since 2026-04-26). Off via `RA_LAZY_TOOLS=0`.
 */
export function lazyDisclosureEnabled(defaultValue = true): boolean {
  const v = readFlag("RA_LAZY_TOOLS");
  return v === undefined ? defaultValue : !isOff(v);
}

/**
 * Registration of the `discover-tools` meta-tool — the escape hatch that lets
 * the model surface a permitted tool that lazy disclosure pruned from view.
 *
 * Built-in default ON (disclosure `"discover"`). That is the fallback when no
 * tier default fills the hole: a run the runtime builds gets its tier's mode
 * from the context profile (`defaultToolDisclosureMode`: `"auto"` on local and
 * mid, `"discover"` on large and frontier), and `"auto"` turns discovery off.
 * `RA_TOOL_DISCOVERY=1` turns it on, `=0` off. `RA_LAZY_TOOLS=0` still turns it
 * off with pruning.
 *
 * Note the dependency, which is real rather than incidental: with pruning off
 * every permitted tool is already visible, so discovery has nothing to add.
 */
export function toolDiscoveryEnabled(defaultValue = true): boolean {
  const explicit = readFlag("RA_TOOL_DISCOVERY");
  if (explicit !== undefined) return !isOff(explicit);
  return isOff(readFlag("RA_LAZY_TOOLS")) ? false : defaultValue;
}

/**
 * Always-visible lightweight index of hidden-but-permitted tools (progressive
 * disclosure, 2026-08-19 — counter-proposal to 09-UNIFIED-PROGRAM.md §5.2's
 * discover-tools removal ruling). `discover-tools` is a REACTIVE meta-tool —
 * the model must already suspect something is hidden to think to call it,
 * and `tool-surface.ts`'s own reason map (why each tool is hidden) is
 * computed every iteration but never rendered into the prompt, so the model
 * has zero signal. This renders a cheap name+one-line index of currently
 * hidden tools directly in the dynamic tail instead — no FC schema tax, just
 * plain text, only present when something is actually hidden.
 *
 * With lazy disclosure it selects the tool schema allocator (disclosure
 * `"auto"`, kernel/capabilities/reason/tool-schema-allocator.ts), whose rule 4
 * is this index. Built-in default OFF; the tier default fills the hole first:
 * local and mid tiers default to `"auto"` (index on), large and frontier to
 * `"discover"` (context-profile.ts `defaultToolDisclosureMode`). Its ablation
 * gate returned OPT-IN (wiki/Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation-rerun.md,
 * ledger entry 04f171eb), so on large and frontier it stays an explicit choice.
 * `RA_TOOL_INDEX=1` or `.withTools({ disclosure: "auto" })` turns it on.
 */
export function toolIndexEnabled(defaultValue = false): boolean {
  const v = readFlag("RA_TOOL_INDEX");
  return v === undefined ? defaultValue : v === "1";
}

/**
 * Env-flag fallback for `ContextProfile.toolIndexMaxEntries` (the tool index's
 * line cap — see context-profile.ts) — no public builder API sets the field
 * per-run yet, so this is the only way to drive it outside a
 * `CONTEXT_PROFILES` tier default. `profile.toolIndexMaxEntries` always wins
 * when set; this is consulted only as a fallback. Unset ⇒ undefined (no cap,
 * "index" mode's behavior).
 */
export function toolIndexMaxEntriesFlag(): number | undefined {
  const raw = readFlag("RA_TOOL_INDEX_MAX_ENTRIES");
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * The verbose ReAct RULES block in the system prompt.
 *
 * Default OFF. Historically it rode the INVERSE of `RA_LAZY_TOOLS` (`=== "0"`),
 * so anyone disabling lazy tools to cut prompt size silently ADDED this block.
 * `RA_VERBOSE_RULES=1` now asks for it directly.
 */
export function verboseRulesEnabled(): boolean {
  const explicit = readFlag("RA_VERBOSE_RULES");
  if (explicit !== undefined) return !isOff(explicit);
  return readFlag("RA_LAZY_TOOLS") === "0";
}

/**
 * Recency budget override (chars) — Task 15 ablatability audit.
 *
 * Was read directly at `assembly/capability.ts`. Test/ablation knob: forces
 * the recency budget low so a normal-sized tool result deterministically
 * exercises the summary+ref overflow branch. `undefined` (unset) leaves the
 * derived budget (`window * 0.35 * 4`) untouched — this does not gate a
 * mechanism on/off, it overrides one input to an always-on computation, which
 * is exactly why it belongs in the same registry as the on/off switches: a
 * direct read here duplicated the "which of N sites decides this" problem
 * `RA_LAZY_TOOLS` created, just for a number instead of a boolean.
 */
export function recencyBudgetCharsOverride(): number | undefined {
  const v = readFlag("RA_RECENCY_BUDGET_CHARS");
  return v === undefined ? undefined : Number(v);
}

/**
 * Per-result tool-output preservation budget override (chars) — Task 15.
 *
 * Was read directly at `assembly/capability.ts`. Env override for ablation;
 * `undefined` (unset) leaves the tier default (`TIER_TOOL_RESULT_PRESERVE`)
 * untouched.
 */
export function toolResultBudgetCharsOverride(): number | undefined {
  const v = readFlag("RA_TOOL_RESULT_BUDGET_CHARS");
  return v === undefined ? undefined : Number(v);
}

/**
 * Rationale-audit gate — MANDATORY per-tool-call rationale blocks.
 *
 * Default OFF: the rationale block is decode-tax-only (audit, not quality).
 * `RA_RATIONALE_AUDIT=1` (or the per-call `KernelInput.auditRationale ===
 * true`, which callers still check independently) turns it on. Rung1 sweep
 * 2026-07-28: INERT on the current golden corpus.
 *
 * Was read directly at TWO sites — `kernel/capabilities/reason/think.ts:626`
 * and `strategies/plan-execute.ts:370` — the exact multi-site-same-flag shape
 * this audit exists to close off, even though (unlike `RA_LAZY_TOOLS`) both
 * sites already agreed on direction.
 *
 * See wiki/Decisions/2026-09-15-experimental-flag-verdicts.md — KEEP-OPT-IN
 * (insufficient measurement power / non-accuracy audit purpose), 2026-09-15.
 */
export function rationaleAuditEnabled(): boolean {
  return readFlag("RA_RATIONALE_AUDIT") === "1";
}

/**
 * Tree-of-thought explore-phase wall-clock budget (ms).
 *
 * Default 120_000. The BFS explore phase makes many serial expansion/scoring
 * LLM calls; on slow thinking models it can run minutes and starve Phase 2
 * (the react execute) of time before an external timeout kills the run with 0
 * output. Env-overridable so the default sits comfortably under typical run
 * timeouts. Rung1 sweep 2026-07-28: UNTESTABLE on the current corpus — every
 * golden runs the `reactive` strategy, none exercise tree-of-thought.
 *
 * Was read directly at `strategies/tree-of-thought.ts:231`.
 */
export function treeOfThoughtExploreBudgetMs(): number {
  return Number(readFlag("RA_TOT_EXPLORE_BUDGET_MS") ?? 120_000);
}

/**
 * Assembly debug trace — dumps the per-iteration projection trace
 * (`[RA_ASSEMBLY_TRACE]`) to stderr. Diagnostic only; never changes model
 * behavior or the assembled request.
 *
 * Default OFF. Was read directly at `kernel/capabilities/reason/think.ts:520`.
 */
export function assemblyDebugEnabled(): boolean {
  return readFlag("RA_ASSEMBLY_DEBUG") === "1";
}

/**
 * Act-or-answer: re-ask a no-call think turn once with `toolChoice: "required"`
 * while tool work is outstanding (`kernel/capabilities/reason/act-or-answer.ts`).
 * Default OFF pending an ablation-warden measurement. `RA_ACT_OR_ANSWER=1`
 * enables the retry mode; `RA_ACT_OR_ANSWER=proactive` forces the first request
 * of such a turn (retry kept as the fallback); `RA_ACT_OR_ANSWER=auto` picks
 * the mode per model at run start (harness-config.ts `resolveActOrAnswer`);
 * `RA_ACT_OR_ANSWER=adaptive` is the retry with its two harm exclusions
 * (`kernel/capabilities/reason/act-or-answer-adaptive.ts`). Any other value is off.
 */
export function actOrAnswerMode(): boolean | "proactive" | "auto" | "adaptive" {
  const v = readFlag("RA_ACT_OR_ANSWER");
  return v === "proactive" || v === "auto" || v === "adaptive" ? v : v === "1";
}

/** `true` when `RA_ACT_OR_ANSWER` is unset or blank (the OFF-by-default state). */
export function actOrAnswerFlagUnset(): boolean {
  return readFlag("RA_ACT_OR_ANSWER") === undefined;
}

/**
 * Input coverage: compile one requirement per input the task lists, so one read
 * does not satisfy every listed input (`kernel/capabilities/verify/derive-inputs.ts`).
 * Default OFF pending an ablation-warden measurement. `RA_INPUT_COVERAGE=1` enables it.
 */
export function inputCoverageEnabled(): boolean {
  return readFlag("RA_INPUT_COVERAGE") === "1";
}

/**
 * Write coverage: compile one requirement per in-place edit target the task
 * lists, so one write does not credit every target
 * (`kernel/capabilities/verify/derive-inputs.ts` `deriveWriteTargets`).
 * Default OFF pending an ablation-warden measurement. `RA_WRITE_COVERAGE=1` enables it.
 */
export function writeCoverageEnabled(): boolean {
  return readFlag("RA_WRITE_COVERAGE") === "1";
}

/**
 * Action grounding: a run whose task asks for a change and whose ledger shows
 * no successful action call (or only failed ones under a "done" claim) is not a
 * success (`kernel/capabilities/verify/action-grounding.ts`). Default OFF
 * pending an ablation-warden measurement. `RA_ACTION_GROUNDING=1` enables it.
 */
export function actionGroundingEnabled(): boolean {
  return readFlag("RA_ACTION_GROUNDING") === "1";
}

/**
 * Verify command run by the terminal gate after a run made changes (e.g.
 * `bun test`). Unset = none. `RA_VERIFY_COMMAND` sets it.
 */
export function verifyCommandOverride(): string | undefined {
  const v = readFlag("RA_VERIFY_COMMAND");
  return v !== undefined && v.trim().length > 0 ? v.trim() : undefined;
}

/**
 * Stable tool list: a kernel pass resolves its tool list on the first think
 * turn and keeps it; tools are only appended (discovery, a used tool). A tool
 * that is not ready yet is refused at call time instead of hidden
 * (`kernel/capabilities/reason/tool-surface.ts`). Default OFF pending an
 * ablation-warden measurement. `RA_STABLE_TOOL_LIST=1` enables it.
 */
export function stableToolListEnabled(): boolean {
  return readFlag("RA_STABLE_TOOL_LIST") === "1";
}

/**
 * Budget answer turn: when the run holds validated tool evidence and only the
 * answer is outstanding, the last think call the iteration budget allows ships
 * with no tools (`kernel/loop/budget-answer-turn.ts`). Default ON (owner
 * decision 2026-11-19, ablation pending; the 2026-11-10 ablation measured
 * +1.9pp over 3 tiers, within noise). `RA_BUDGET_ANSWER_TURN=0` disables it.
 */
export function budgetAnswerTurnEnabled(): boolean {
  return readFlag("RA_BUDGET_ANSWER_TURN") !== "0";
}

/**
 * Wrap-up reserve: on a run seeded with a plan checklist, the last think call
 * the iteration budget allows ships with no tools and asks for an answer from
 * the evidence gathered, naming what is unfinished
 * (`kernel/loop/wrap-up-reserve.ts`). Default OFF, env-only until an ablation
 * measures it. `RA_WRAPUP_RESERVE=1` enables it.
 */
export function wrapUpReserveEnabled(): boolean {
  return readFlag("RA_WRAPUP_RESERVE") === "1";
}

/**
 * Todo wrap-up: when the model's final answer would be accepted while todo
 * rows are still open, the harness holds it for one bounded turn to reconcile
 * them (`kernel/capabilities/decide/todo-wrap-up.ts`). Costs a model call.
 * Default OFF until an ablation measures it (09 §2 lift law; owner decision
 * wiki/Decisions/2026-11-12-open-owner-decisions.md §4).
 * `RA_TODO_WRAPUP=1` enables it.
 */
export function todoWrapUpEnabled(): boolean {
  return readFlag("RA_TODO_WRAPUP") === "1";
}

/**
 * Plan budget: a run seeded with a plan checklist gets its iteration bound
 * raised at run start to fit the unchecked steps plus a reserve, capped
 * (`kernel/loop/plan-budget.ts`). Default OFF (opt-in since 2026-11-19: its
 * 2026-11-16 ablation cost +15-36% tokens with no success lift);
 * `RA_PLAN_BUDGET=1` enables it (seeded runs only).
 */
export function planBudgetEnabled(): boolean {
  return readFlag("RA_PLAN_BUDGET") === "1";
}

/**
 * Todo auto-tick: a row whose tool hint names a tool that just succeeded is
 * marked done by the harness (`kernel/loop/iterate-follow-plan-seam.ts`), and
 * evidenced rows are closed at the terminal (`verify/checklist-evidence.ts`).
 * Default ON; `RA_AUTO_TICK=0` disables it (a kill switch for ablation).
 */
export function autoTickEnabled(): boolean {
  return readFlag("RA_AUTO_TICK") !== "0";
}

/**
 * Bookkeeping refund: a todo-only (or plan-recon) round on a seeded plan run
 * does not count against `maxIterations`, bounded to half the budget
 * (`kernel/loop/iterate-bookkeeping-refund-seam.ts`). Default ON;
 * `RA_BOOKKEEPING_REFUND=0` disables it (a kill switch for ablation).
 */
export function bookkeepingRefundEnabled(): boolean {
  return readFlag("RA_BOOKKEEPING_REFUND") !== "0";
}

/**
 * Lean thinking: a tool-selection turn on a thinking model runs with thinking
 * off (`kernel/capabilities/reason/lean-thinking.ts`). Default OFF pending an
 * ablation-warden measurement. `RA_LEAN_THINKING=1` enables it.
 */
export function leanThinkingEnabled(): boolean {
  return readFlag("RA_LEAN_THINKING") === "1";
}

/**
 * Parallel tool hint: the system prompt invites batching independent tool calls
 * in one reply (`kernel/capabilities/reason/parallel-tool-hint.ts`). Default
 * ON, calibration-gated: the line shows only for models whose calibration rates
 * parallel calls `reliable`. Owner decision 2026-11-19 (v0.19.0) on efficiency
 * evidence, not the lift gate (which has no non-inferior-plus-savings path):
 * wiki/Research/Ablations/2026-11-18-speedups/README.md measured equal pass on
 * gemma4:e4b and cogito:14b with turns -37% and billed tokens -33..-39%.
 * `RA_PARALLEL_TOOL_HINT=0` (or `off`) disables it; `=always` enables it
 * regardless of calibration; `=1` or any other value keeps the default.
 */
export function parallelToolHintMode(): true | "always" | undefined {
  const raw = readFlag("RA_PARALLEL_TOOL_HINT");
  if (raw === "0" || raw === "off") return undefined;
  return raw === "always" ? "always" : true;
}

/**
 * Lean final turn: when the run contract's tool work is all done and only the
 * answer is left, the next think call ships with no tools, thinking off and the
 * think budget without the thinking allowance
 * (`kernel/capabilities/reason/lean-final-turn.ts`). Default OFF pending an
 * ablation. `RA_LEAN_FINAL_TURN=1` enables it.
 */
export function leanFinalTurnEnabled(): boolean {
  return readFlag("RA_LEAN_FINAL_TURN") === "1";
}

/**
 * Resource meter: each iteration's request ends with one short line of the
 * run's remaining resources (context share, iterations, tokens, time, last
 * prompt-cache status) in the message tail (`assembly/resource-meter.ts`).
 * Default OFF pending a cross-tier ablation. `RA_RESOURCE_METER=1` enables it.
 */
export function resourceMeterEnabled(): boolean {
  return readFlag("RA_RESOURCE_METER") === "1";
}

/**
 * Final-turn thinking: on a thinking-capable model, the answer-only final
 * iteration is requested with thinking off and its tools kept
 * (`kernel/capabilities/reason/final-turn-thinking.ts`). Default `"adaptive"`
 * since the adaptive gate of 2026-12-02 (four local tiers, no tier lost a
 * solved task; model wall per solved task -32..-66% on the thinking tiers;
 * wiki/Research/Ablations/2026-12-02-adaptive-mechanisms/).
 * `RA_FINAL_TURN_THINKING=off` (or `0`) disables it; any other value keeps it on.
 */
export function finalTurnThinkingMode(): "adaptive" | "off" {
  const raw = readFlag("RA_FINAL_TURN_THINKING");
  return raw === "off" || raw === "0" ? "off" : "adaptive";
}

/**
 * Full tool schema fill (allocator rule 3b,
 * `kernel/capabilities/reason/tool-schema-allocator.ts`): spend the schema
 * budget the compact fill left unused by shipping ranked tools full, so tool
 * description and parameter prose reach the wire. Default OFF pending a
 * lift-bar run. `RA_FULL_TOOL_SCHEMA_FILL=adaptive` (or `1`) enables it.
 */
export function fullToolSchemaFillMode(): false | "adaptive" {
  const raw = readFlag("RA_FULL_TOOL_SCHEMA_FILL");
  return raw === "adaptive" || raw === "1" ? "adaptive" : false;
}

/**
 * Input prefetch: before the first model call, the harness reads the input
 * files the task names (existing, inside the run's file roots, readable by the
 * run's own `file-read` without approval, under a size budget) through the
 * one tool execution boundary (`kernel/capabilities/act/input-prefetch.ts`).
 * Default ON since the adaptive gate of 2026-12-02 (four local tiers, no tier
 * lost a solved task; model calls per solved task -30..-45%;
 * wiki/Research/Ablations/2026-12-02-adaptive-mechanisms/).
 * `RA_INPUT_PREFETCH=0` (or `off`) disables it; any other value keeps it on.
 */
export function inputPrefetchEnabled(): boolean {
  const raw = readFlag("RA_INPUT_PREFETCH");
  return !(isOff(raw) || raw === "off");
}

/**
 * Recall from start: when calibration keeps `recall` on the wire once a tool
 * has run (`observationHandling: "uses-recall"`), list it from the first think
 * call instead, and refuse a call made before anything is stored
 * (`kernel/capabilities/reason/tool-surface.ts`). Keeps the tool list prefix
 * stable. Default OFF pending the adaptive gate. `RA_RECALL_FROM_START=1`.
 */
export function recallFromStartEnabled(): boolean {
  return readFlag("RA_RECALL_FROM_START") === "1";
}

/**
 * Compute offload: a task that asks for a numeric aggregate over data it reads
 * keeps `code-execute` on the tool surface and gets one advisory line once data
 * was read without a successful `code-execute` call
 * (`kernel/capabilities/comprehend/compute-offload.ts`). Default OFF pending an
 * ablation-warden measurement. `RA_COMPUTE_OFFLOAD=1` enables it.
 */
export function computeOffloadEnabled(): boolean {
  return readFlag("RA_COMPUTE_OFFLOAD") === "1";
}

/**
 * Plan tool catalog: plan posture's guidance gains one capped line naming the
 * tools the execute phase would have (`kernel/policy/plan-steps.ts`), so plan
 * steps can reference them as `tool: name`. Default ON (plan posture only;
 * execute is untouched), ablation pending. `RA_PLAN_TOOL_CATALOG=0` disables it.
 */
export function planToolCatalogEnabled(): boolean {
  return readFlag("RA_PLAN_TOOL_CATALOG") !== "0";
}

/**
 * Plan recon: plan posture may call tools whose schema `effect` is `read`,
 * bounded by a harness budget (6 calls, 2 per tool); each result is recorded
 * as a plan finding and exhaustion forces the plan reply
 * (`kernel/policy/plan-recon.ts`). Default OFF pending an ablation-warden
 * measurement. `RA_PLAN_RECON=1` enables it.
 */
export function planReconEnabled(): boolean {
  return readFlag("RA_PLAN_RECON") === "1";
}

/**
 * Compact call constraints: compact tool profiles (`names-only`,
 * `names-and-types`) keep the description sentences that limit a parameter's
 * values, and the compact reference lists enum values as `a|b|c`
 * (`compactToolDescription` in `kernel/capabilities/attend/tool-formatting.ts`).
 * Default OFF: ablation 2026-11-10 measured +23/+42pp on one local model,
 * below the promotion band. `RA_COMPACT_CALL_CONSTRAINTS=1` enables it.
 */
export function compactCallConstraintsEnabled(): boolean {
  return readFlag("RA_COMPACT_CALL_CONSTRAINTS") === "1";
}

/**
 * Prompt-dump path prefix — writes the assembled prompt+messages for the
 * current iteration to `${prefix}-iter{N}-{taskId}.json`. Diagnostic only;
 * `undefined` (unset) disables the dump entirely and changes nothing else.
 *
 * Was read directly at `kernel/capabilities/reason/think.ts:526-527`.
 */
export function promptDumpPathPrefix(): string | undefined {
  return readFlag("RA_PROMPT_DUMP");
}
