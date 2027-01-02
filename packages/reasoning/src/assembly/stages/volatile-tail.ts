import { contentText } from "@reactive-agents/core";
import type { AssemblyCtx } from "../assembly-ctx.js";
import { pushStage, recordContextParts } from "../trace.js";
import { renderStandingFrame, type StandingFrameSection } from "../standing-frame.js";
import { asHarnessStatus, GOAL_LINE_PREFIX } from "../../kernel/state/guidance-channel.js";
import { ownRowsOpen } from "../../kernel/capabilities/reflect/checklist-reminder.js";

/**
 * F10 — put per-iteration content where it cannot break the cache.
 *
 * Anthropic caches by exact prefix, ordered `tools` -> `system` -> `messages`.
 * Content that changes between iterations therefore has exactly one safe home:
 * after the last cache breakpoint, in the message tail. The standing frame and
 * the remaining-steps list both change every iteration and both used to live
 * inside the system prompt, which invalidated the system breakpoint — and every
 * breakpoint after it — on every single turn. Measured cacheRead was 0 on the
 * default kernel path.
 *
 * This placement is also what leading harnesses do for a second, independent
 * reason: re-stating the plan at the END of the context biases attention toward
 * the goal, where the middle of a long context is where instructions go to die.
 * One move, two defects.
 *
 * Rendering is IDENTICAL to what systemPromptStage used to emit — same
 * `renderStandingFrame` call, same section order, same `Remaining steps:` line.
 * Only the destination changed. A run with neither a frame nor a plan appends
 * nothing and is byte-identical to the pre-F10 behaviour.
 *
 * NOTE on `goal_state` (DEBT-REGISTER D-2026-07-28-C): wired 2026-09-05.
 * `KernelInput.remainingGoals` — populated today only by plan-execute's
 * composite steps, from `Plan.steps` (the one typed sub-goal ledger in the
 * codebase; reactive/ToT/reflexion track progress as tool-name coverage, not
 * named sub-goals, so they have nothing to feed this from) — seeds this event
 * via `fromKernelState`. Structurally opt-in: absent/empty ⇒ no event ⇒
 * byte-identical to the pre-wiring no-op, so wiring it costs plan-execute
 * callers nothing until measured. See the D-2026-07-28-C ablation report
 * before wiring a second producer (e.g. reactive/ToT) off this result.
 */
export const volatileTailStage = (c: AssemblyCtx): AssemblyCtx => {
  const remaining = c.log.byKind("goal_state").at(-1)?.remaining ?? [];
  // Turn 0 keeps its outstanding-requirements suppression (behavior carried
  // over unchanged; the tail no longer merges into msg[0], so it is no longer
  // needed for the byte prefix and is a candidate for removal after an ablation).
  const isTurnZero = c.iteration === 0 && c.messages.length === 1 && c.messages[0]?.role === "user";
  const frame = renderStandingFrame({
    priorContext: c.priorContext,
    ledger: c.ledger,
    contract: c.contract,
    assessment: c.assessment,
    longHorizon: c.longHorizon,
    ...(c.toolsWithheld ? { toolsWithheld: true } : {}),
    ...(ownRowsOpen(c.ledger) ? { holdAnswer: true } : {}),
    ...(isTurnZero ? { suppressOutstanding: true } : {}),
  });

  const parts: string[] = [];
  // G7: the goal of THIS turn rides here, never in the cached system prompt or
  // an earlier message: a session-chat turn changes it, which would break the
  // byte prefix. `systemGoal` is the current-turn text when the task inlines
  // the chat history. After input prefetch (`restateTask`) the tail's marker
  // already points at the request, so the goal is not repeated there.
  // On Turn 0 when messages[0] already carries the exact task, omit the
  // redundant `Goal:` line so the user prompt is not duplicated verbatim.
  const goal = c.systemGoal ?? c.log.byKind("goal").at(-1)?.text ?? "";
  const turnZeroAlreadyHasExactGoal =
    isTurnZero &&
    goal.length > 0 &&
    c.messages[0]?.role === "user" &&
    contentText(c.messages[0].content) === goal;
  if (goal && c.restateTask !== true && !turnZeroAlreadyHasExactGoal) {
    parts.push(`${GOAL_LINE_PREFIX}${goal}`);
  }
  const standingSections: StandingFrameSection[] = [];
  for (const s of frame.sections) {
    parts.push(s.text);
    standingSections.push(s);
  }
  if (remaining.length) parts.push(`Remaining steps: ${remaining.join(", ")}`);
  // Reactive, self-retiring iteration-budget wrap-up cue: zero tokens when
  // remainingIterations > 2 or on Turn 0; warns at 2 and instructs final synthesis at <= 1.
  if (
    c.iteration !== 0 &&
    c.remainingIterations !== undefined &&
    c.remainingIterations <= 2
  ) {
    parts.push(
      c.remainingIterations === 2
        ? "Iteration budget: 2 iterations remaining (including this one). Finish any essential tool call and prepare to synthesize your final answer."
        : "Iteration budget: final iteration remaining. Synthesize your final answer now from the gathered evidence; do not start new exploratory tool calls.",
    );
  }
  // Resource meter (opt-in): the last line of the block. It changes every
  // iteration, so it lives here and never in the cached system prompt.
  const meter = c.resourceMeter !== undefined && c.resourceMeter.length > 0 ? c.resourceMeter : undefined;
  if (meter !== undefined) parts.push(meter);

  // Nothing volatile this iteration — leave the request untouched so the
  // no-plan case stays byte-identical to every historical baseline.
  if (parts.length === 0) {
    return {
      ...c,
      standingSections,
      trace: pushStage(c.trace, "volatileTail", "none"),
    };
  }

  // Section texts carry a leading blank line so they read as their own block
  // inside the system prompt. At the head of a message that leading newline is
  // just noise, so it is stripped; every byte after it is unchanged.
  // The tail is harness-written: it opens with the harness-status label so a
  // model does not read it as the user speaking (guidance-channel.ts).
  // A goal-only tail (no frame, remaining steps or meter) rides unlabeled: the
  // shared `GOAL_LINE_PREFIX` test in guidance-channel.ts still marks it as the
  // rewritten request tail.
  const body = parts.join("\n").replace(/^\n+/, "");
  const goalOnly = parts.length === 1 && body.startsWith(GOAL_LINE_PREFIX);
  const text = goalOnly ? body : asHarnessStatus(body);
  const messages = appendToTail(c.messages, text, c.restateTask === true);
  return {
    ...c,
    messages,
    standingSections,
    // Context attribution (§8): the tail is its own trailing message; the
    // kernel finds this text in that message and sizes it as standing-frame.
    trace: recordContextParts(
      pushStage(c.trace, "volatileTail", `${standingSections.length} frame section(s) + ${remaining.length} remaining${meter !== undefined ? " + meter" : ""}`),
      [{ section: "standing-frame", text }],
    ),
  };
};

/**
 * Append volatile text to the end of the message list as its own request-only
 * `user` message, never merged into an existing turn (G7: a prior message must
 * stay byte-identical across iterations, or the provider's KV cache prefills
 * from scratch). The same shape already follows every tool round-trip and the
 * guidance tail (`joinRequestTail`), so the provider adapters already take a
 * trailing `user` turn after a `user` turn. With `restateTask` (prefetch, no
 * model turn yet) that user turn restates the task first.
 */
const PREFETCHED_TAIL_MARKER = "[Prefetched inputs above; answer the user's request]";

function appendToTail(
  messages: AssemblyCtx["messages"],
  text: string,
  restateTask = false,
): AssemblyCtx["messages"] {
  const list = [...messages];

  if (restateTask) {
    list.push({ role: "user", content: `${PREFETCHED_TAIL_MARKER}\n\n${text}` });
    return list;
  }

  list.push({ role: "user", content: text });
  return list;
}
