/**
 * Act capability — input prefetch (harness switch `inputPrefetch`, default ON).
 *
 * Efficiency census 2026-12-02 (wiki/Research/Harness-Reports/2026-12-02-efficiency-waste-census.md,
 * lever L1): in 43-56% of qwen3 and gemma runs the first iteration only reads
 * an input file the task names, and qwen3:14b wrote its output before reading
 * the input in 7 of 9 runs of one task. Before the first model call, the harness
 * makes those reads itself, as if the model had called `file-read` for each.
 *
 * Activation (adaptive: every condition is a fact of this run, never a model id):
 *  - the switch is on, this is the pass's first think call (iteration 0, no
 *    tool call or tool result yet), and the run is not under plan posture;
 *  - the task names input files ({@link unreadNamedInputs}): never a file the
 *    task writes (its deliverables, in-place edit targets, contract artifacts);
 *  - the run's own read tool (`file-read`) is on its tool list, passes the tool
 *    policy and the act-time guard chain, and needs no approval;
 *  - each file exists, is a regular file inside the run's file roots
 *    (additional roots included), is not a credential path, and fits a size
 *    budget scaled to the context window ({@link prefetchBudget});
 *  - every named input qualifies (all or nothing). When some would read and
 *    any other is skipped, none is read: state is unchanged and one `pass`
 *    event with `metadata.cause: "partial"` lists the skipped inputs (activity
 *    key `guard:input-prefetch:pass@partial`).
 * A task with no qualifying file is untouched (no step, message or event).
 *
 * Execution goes through the one tool execution boundary
 * (`executeToolAndObserve`: tool policy, approval preflight, durable recovery,
 * result compression and storage, traces) plus the kernel's `onAction` /
 * `onObservation` hooks. The thread gains an assistant turn with the calls and
 * one tool result per call, built by the same conversation assembly act uses;
 * no guidance prose is added. Provenance: each observation step carries an
 * `intervention` (actor {@link INPUT_PREFETCH_ACTOR}, so it reaches
 * `receipt.interventions[]`), and one `guard-fired` event records the
 * activation (activity key `guard:input-prefetch:redirect`).
 */
import { Effect, Ref } from "effect";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { LLMService, selectAdapter } from "@reactive-agents/llm-provider";
import { currentFileRoot, currentScratchpadStore, getAdditionalRoots, isSecretPath, type ToolCallSpec } from "@reactive-agents/tools";
import { asKernelStateLike, transitionState, type KernelContext, type KernelState } from "../../state/kernel-state.js";
import type { ReasoningStep } from "../../../types/index.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { forbiddenTools, type RunContract } from "../../contract/run-contract.js";
import { isPlanPosture } from "../../policy/run-posture.js";
import { resolveEffectiveNumCtx } from "../../../context/context-profile.js";
import { unreadNamedInputs } from "../reason/answer-only-facts.js";
import { deriveWriteTargets } from "../verify/derive-inputs.js";
import { shouldGate } from "../decide/tool-gating.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { adapterCalibrationArg } from "../../utils/calibration-trace.js";
import { makeStep } from "../sense/step-utils.js";
import { executeToolAndObserve, evaluateToolPolicy } from "./tool-observe.js";
import { resultSizingOf } from "./bound-tool-result.js";
import { checkToolCall, activeGuards } from "./guard.js";
import { assembleConversation } from "./conversation-assembly.js";

/** Intervention actor on every prefetched observation (receipt provenance). */
export const INPUT_PREFETCH_ACTOR = "input-prefetch";
/** Trace `guard` name of the activation event. */
export const INPUT_PREFETCH_GUARD = "input-prefetch";
/** The run's read tool the prefetch calls. */
export const PREFETCH_READ_TOOL = "file-read";
/** At most this many files are prefetched per run. */
export const MAX_PREFETCH_FILES = 4;
/** Call id prefix of a prefetched read (provider-safe: letters, digits, dashes). */
const CALL_ID_PREFIX = "prefetch";
/** Context window assumed when the profile names none (tokens). */
const DEFAULT_WINDOW_TOKENS = 8192;
/** Bytes per token for the size budget (the projection's 4 chars per token). */
const BYTES_PER_TOKEN = 4;

/** Per-file and total byte budgets for one run's prefetch. */
export interface PrefetchBudget {
  readonly perFileBytes: number;
  readonly totalBytes: number;
}

/**
 * The size budget from the context window class: one file at most 10% of the
 * window, all files together at most 25%, so prefetched inputs never crowd out
 * the task, the tool list and the model's own work. Pure.
 */
export function prefetchBudget(windowTokens: number | undefined): PrefetchBudget {
  const window = windowTokens !== undefined && Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : DEFAULT_WINDOW_TOKENS;
  return {
    perFileBytes: Math.floor(window * 0.1) * BYTES_PER_TOKEN,
    totalBytes: Math.floor(window * 0.25) * BYTES_PER_TOKEN,
  };
}

const bare = (p: string): string => p.replace(/^\.\//, "");

/**
 * Negation and exclusion cues. A file named after one of these in the same
 * clause ("do not open a.env", "ignore b.csv", "without reading c.txt",
 * "except d.json", "don't touch e.json") is never prefetched. Small and
 * generic on purpose: a false skip costs one iteration, a false read can
 * expose a file the user asked the agent to leave alone.
 *
 * A cue is a standalone word: `\b` also matches beside `-` and `/`, so the
 * edges reject any adjacent word character, `-` or `/` instead. `no-op`,
 * `non-null`, `well-known` and `gateway-no-reply/a.txt` are not cues.
 */
export const EXCLUSION_CUE =
  /(?:(?<![\w/-])(?:not|no|never|without|except|excluding|exclude|ignore|ignoring|skip|skipping|avoid|avoiding|other\s+than|rather\s+than|instead\s+of)(?![\w/-])|n't(?![\w/-]))/i;

/** Clause boundaries: `;`, a newline, or `.`/`!`/`?` followed by whitespace (a dot inside a file name is not one). */
const CLAUSE_BOUNDARY = /[;\n]|[.!?](?=\s)/g;

/**
 * A path or URL token: a run of non-space characters holding a `/` or `\`
 * (covers `scheme://host`). A cue word inside one ("/tmp/gateway-no-reply-silence/a.txt",
 * "https://no-reply.example.com") is part of a name, not a negation.
 */
const PATH_OR_URL_TOKEN = /\S*[/\\]\S*/g;

/**
 * True when some mention of `name` in `task` has an exclusion cue
 * ({@link EXCLUSION_CUE}) before it in the same clause. Path and URL tokens
 * are masked first, so a cue word inside one never counts. Any such mention
 * excludes the file (when unsure, do not read). Pure.
 */
export function excludedByCue(task: string, name: string): boolean {
  let from = 0;
  for (let at = task.indexOf(name); at !== -1; at = task.indexOf(name, from)) {
    from = at + name.length;
    // A mention is the whole name, not part of a longer one (`data.csv` in `old-data.csv`).
    if (at > 0 && /[\w.\-]/.test(task[at - 1] ?? "")) continue;
    let start = 0;
    for (const m of task.slice(0, at).matchAll(CLAUSE_BOUNDARY)) start = (m.index ?? 0) + m[0].length;
    if (EXCLUSION_CUE.test(task.slice(start, at).replace(PATH_OR_URL_TOKEN, " "))) return true;
  }
  return false;
}

/**
 * Input files the task names, in task order, minus every file the task will
 * write: deliverables (dropped by {@link unreadNamedInputs}), in-place edit
 * targets ({@link deriveWriteTargets}) and the contract's artifact paths;
 * minus every file named in a negated or excluded clause ({@link excludedByCue}).
 * `~` paths are skipped (never resolved for a harness read). Pure.
 */
export function namedInputCandidates(task: string, contract?: RunContract): readonly string[] {
  const written = new Set<string>([
    ...deriveWriteTargets(task).map((t) => bare(t.entity)),
    ...(contract?.deliverables ?? []).flatMap((d) => (d.matcher.kind === "ArtifactProduced" ? [bare(d.matcher.path)] : [])),
  ]);
  return unreadNamedInputs(task, []).filter(
    (p) => !p.startsWith("~") && !written.has(bare(p)) && !excludedByCue(task, bare(p)),
  );
}

/**
 * Why the run's read tool may not be used for a harness read, or `undefined`
 * when it may: it must be on the run's tool list, allowed by the tool policy
 * (allowlist, contract deny-list, blocked tools) and not approval-gated.
 */
export function readToolBlocker(
  args: {
    readonly tools: readonly ToolSchema[];
    readonly allowedTools?: readonly string[];
    readonly forbidden: readonly string[];
    readonly blockedTools?: readonly string[];
    readonly approvalPolicies: readonly (Parameters<typeof shouldGate>[1] | undefined)[];
  },
  callArgs: Readonly<Record<string, unknown>>,
): string | undefined {
  if (!args.tools.some((t) => t.name === PREFETCH_READ_TOOL)) return "the read tool is not on the run's tool list";
  if ((args.blockedTools ?? []).includes(PREFETCH_READ_TOOL)) return "the read tool is blocked";
  const policy = evaluateToolPolicy(PREFETCH_READ_TOOL, {
    ...(args.allowedTools !== undefined ? { allowedTools: args.allowedTools } : {}),
    forbiddenTools: args.forbidden,
  });
  if (policy.blocked) return "the tool policy blocks the read tool";
  const gated = args.approvalPolicies.some((p) => p !== undefined && shouldGate(PREFETCH_READ_TOOL, p, { iteration: 0, args: callArgs }));
  return gated ? "the read needs approval" : undefined;
}

/** True when `target` is `root` or inside it (separator-aware). */
const within = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** A file the prefetch will read, or why a named input was skipped. */
type Checked = { readonly path: string; readonly bytes: number } | { readonly path: string; readonly skipped: string };

/**
 * Resolve one named input (relative to the primary root, as `file-read`
 * resolves it) and check it is an existing regular file inside one of the
 * roots, not a credential path, and within the per-file budget.
 */
function checkFile(raw: string, primary: string, roots: readonly string[], perFileBytes: number): Effect.Effect<Checked> {
  return Effect.gen(function* () {
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(primary, raw);
    const root = roots.find((r) => within(r, resolved));
    if (root === undefined) return { path: raw, skipped: "outside the file roots" };
    if (isSecretPath(root, resolved)) return { path: raw, skipped: "credential path" };
    const stat = yield* Effect.tryPromise(() => fs.stat(resolved)).pipe(Effect.orElseSucceed(() => undefined));
    if (stat === undefined || !stat.isFile()) return { path: raw, skipped: "not an existing file" };
    if (stat.size > perFileBytes) return { path: raw, skipped: `larger than ${perFileBytes} bytes` };
    return { path: raw, bytes: stat.size };
  });
}

/** True on the pass's first think call, before any tool call or tool result. */
const firstThinkCall = (state: KernelState): boolean =>
  state.status === "thinking" &&
  state.iteration === 0 &&
  !state.steps.some((s) => s.type === "action") &&
  !state.messages.some((m) => m.role === "tool_result");

/**
 * The input prefetch kernel step. Returns `state` unchanged (same object) when
 * the switch is off or nothing qualifies; otherwise the state after the reads,
 * with the action and observation steps, the thread entry, the tool use and the
 * scratchpad updated as an act round would leave them. `state.iteration` is
 * unchanged: the next think call is still the run's first model call.
 */
export function prefetchNamedInputs(
  state: KernelState,
  context: KernelContext,
): Effect.Effect<KernelState, never, LLMService> {
  return Effect.gen(function* () {
    const { input } = context;
    if (input.harness?.inputPrefetch !== true || !firstThinkCall(state) || isPlanPosture(input)) return state;
    if (context.toolService._tag === "None") return state;
    const named = namedInputCandidates(input.task, state.meta.runContract);
    if (named.length === 0) return state;

    const tools = input.availableToolSchemas ?? [];
    const readSchema = tools.find((t) => t.name === PREFETCH_READ_TOOL);
    const envelope = yield* Effect.serviceOption(RunEnvelope);
    const blockerArgs = {
      tools,
      ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
      forbidden: forbiddenTools(state.meta.runContract),
      ...(input.blockedTools !== undefined ? { blockedTools: input.blockedTools } : {}),
      approvalPolicies: [input.approvalPolicy, envelope._tag === "Some" ? envelope.value.rails.approvalPolicy : undefined],
    };
    if (readSchema === undefined || readToolBlocker(blockerArgs, {}) !== undefined) return state;

    const fileRoot = path.resolve(yield* currentFileRoot);
    const roots = [fileRoot, ...getAdditionalRoots().map((r) => r.path)];
    const budget = prefetchBudget(resolveEffectiveNumCtx(context.profile));
    const guardCheck = checkToolCall(activeGuards(input.harness));
    const calls: ToolCallSpec[] = [];
    const skipped: { path: string; why: string }[] = [];
    let total = 0;
    for (const raw of named) {
      if (calls.length >= MAX_PREFETCH_FILES) {
        skipped.push({ path: raw, why: `over the ${MAX_PREFETCH_FILES}-file cap` });
        continue;
      }
      const checked = yield* checkFile(raw, fileRoot, roots, budget.perFileBytes);
      if ("skipped" in checked) {
        skipped.push({ path: raw, why: checked.skipped });
        continue;
      }
      if (total + checked.bytes > budget.totalBytes) {
        skipped.push({ path: raw, why: `over the ${budget.totalBytes}-byte total budget` });
        continue;
      }
      const call: ToolCallSpec = { id: `${CALL_ID_PREFIX}-${calls.length}`, name: PREFETCH_READ_TOOL, arguments: { path: raw } };
      // Per-call approval (a `requireFor` rule may read the path) and the act-time guard chain.
      if (readToolBlocker(blockerArgs, call.arguments) !== undefined) {
        skipped.push({ path: raw, why: "the read needs approval" });
        continue;
      }
      const guard = guardCheck(call, state, input);
      if (!guard.pass) {
        skipped.push({ path: raw, why: `refused by ${guard.guard ?? "a guard"}` });
        continue;
      }
      total += checked.bytes;
      calls.push(call);
    }
    if (calls.length === 0) return state;
    // All or nothing: a partial prefetch misleads. Shown some of the task's
    // inputs as "the task's named inputs", a model can act on them as the
    // whole set and never read the rest (adaptive A/B 2026-12-02: a task named
    // "notes-1.txt through notes-6.txt", two were read, the model wrote all six
    // outputs from two). So any skipped input means no read; the event records
    // the skipped list so the trace shows why.
    if (skipped.length > 0) {
      yield* emitGuardFired({
        taskId: state.taskId,
        iteration: state.iteration,
        guard: INPUT_PREFETCH_GUARD,
        outcome: "pass",
        reason: "not every named input could be read, so the harness read none",
        metadata: { cause: "partial", tool: PREFETCH_READ_TOOL, readable: calls.map((c) => String(c.arguments.path)), skipped, budget },
      });
      return state;
    }

    const sharedScratchpad = yield* Ref.get(yield* currentScratchpadStore);
    for (const [k, v] of state.scratchpad) sharedScratchpad.set(k, v);
    let steps: ReasoningStep[] = [...state.steps];
    const toolsUsed = new Set(state.toolsUsed);
    for (const call of calls) {
      const action = makeStep("action", `${call.name}(${JSON.stringify(call.arguments)})`, {
        toolCall: { id: call.id, name: call.name, arguments: call.arguments },
        toolUsed: call.name,
        // No model reply is behind this call: the published tool events say so.
        initiator: "harness",
      });
      steps = [...steps, action];
      toolsUsed.add(call.name);
      yield* context.hooks.onAction(state, call.name, JSON.stringify(call.arguments), { callId: call.id, initiator: "harness" });
      const observe = yield* executeToolAndObserve(
        context.toolService,
        { toolName: call.name, args: call.arguments },
        { iteration: state.iteration, phase: "act", strategy: state.strategy ?? "react", state: asKernelStateLike(state), callId: call.id, healed: false, schemas: [readSchema], kernelGated: true },
        {
          ...resultSizingOf(context),
          profile: context.profile,
          scratchpad: sharedScratchpad,
          ...(input.harnessPipeline !== undefined ? { pipeline: input.harnessPipeline } : {}),
          ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
          forbiddenTools: blockerArgs.forbidden,
          ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        },
      );
      const obs: ReasoningStep = {
        ...observe.obsStep,
        metadata: {
          ...(observe.obsStep.metadata ?? {}),
          intervention: {
            actor: INPUT_PREFETCH_ACTOR,
            authorityClass: "deterministic",
            evidence: `the task names ${String(call.arguments.path)}`,
            whatChanged: "the harness read a task-named input before the first model call",
            iter: state.iteration,
          },
        },
      };
      yield* context.hooks.onObservation(transitionState(state, { steps }), observe.content, observe.success, observe.obsStep.metadata?.observationResult);
      steps = [...steps, obs];
    }

    const scratchpad = yield* Ref.updateAndGet(
      yield* currentScratchpadStore,
      (toolWrites) => new Map([...state.scratchpad, ...sharedScratchpad, ...toolWrites]),
    );
    const { adapter } = selectAdapter({ supportsToolCalling: true }, context.profile.tier, input.modelId, adapterCalibrationArg(input));
    // The thread entry only: the guidance an act round adds is not used (no prose).
    const { messages } = assembleConversation({
      state, context, adapter, allSteps: steps, normalizedPendingCalls: calls, newToolsUsed: toolsUsed,
    });
    yield* emitGuardFired({
      taskId: state.taskId,
      iteration: state.iteration,
      guard: INPUT_PREFETCH_GUARD,
      outcome: "redirect",
      reason: "the harness read the task's named inputs before the first model call",
      metadata: { tool: PREFETCH_READ_TOOL, paths: calls.map((c) => String(c.arguments.path)), skipped, budget },
    });
    return transitionState(state, { steps, toolsUsed, scratchpad, messages: [...messages] });
  });
}
