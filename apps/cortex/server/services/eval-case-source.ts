/**
 * Where an eval case comes from, and what a finished run offers a grader. Pure; the routes own I/O.
 *
 *  - {@link launchSnapshotOf}: the secret-free launch snapshot a case stores. It goes through the same
 *    funnel prompt snapshots use (`sanitizeSnapshotConfig`: credential keys and credential-shaped values
 *    dropped, URL credentials replaced by the framework's `{{secret.URL_SECRET}}` placeholder), so a key
 *    that reached a run's launch config never reaches the case table. `{{secret.*}}` placeholders stay
 *    unresolved and are resolved by the runner at start, as for any run.
 *  - {@link factsOfRun}: the grader's inputs read from a run's row and its recorded events.
 */
import { HARNESS_PSEUDO_TOOLS, META_TOOLS } from "@reactive-agents/core";
import { redactUrlSecrets, redactUrlSecretsDeep } from "./export-url-redaction.js";
import { sanitizeSnapshotConfig, MAX_SNAPSHOT_BYTES } from "./prompt-snapshot.js";
import type { Expectation, RunFacts } from "./eval-expectations.js";
import type { RunSummary } from "../types.js";

/** The longest task a case stores. */
export const MAX_TASK_CHARS = 20_000;

export type SnapshotOutcome =
  | { readonly ok: true; readonly launch: Record<string, unknown>; readonly task: string; readonly dropped: readonly string[] }
  | { readonly ok: false; readonly error: string };

/**
 * The launch snapshot for a case: `config` (a run's saved launch, or a chat session's config) with the
 * task as `prompt`, credentials removed. Refuses a task that itself looks like a credential rather than
 * storing it. `dropped` names what was left out (paths, never values) so the UI can say so. Pure.
 */
export function launchSnapshotOf(config: Readonly<Record<string, unknown>>, taskText: string): SnapshotOutcome {
  const task = taskText.trim();
  if (task === "") return { ok: false, error: "A case needs a task." };
  if (task.length > MAX_TASK_CHARS) return { ok: false, error: `The task is longer than ${MAX_TASK_CHARS} characters.` };
  // The task goes through the same filter on its own: a credential in it would otherwise be dropped silently as a key.
  const taskCheck = sanitizeSnapshotConfig({ task });
  if (taskCheck.dropped.includes("task")) return { ok: false, error: "The task contains what looks like a credential. Remove it (or use a {{secret.NAME}} placeholder) and save again." };
  const { prompt: _prompt, ...rest } = config;
  const { config: clean, dropped } = sanitizeSnapshotConfig(rest);
  const cleanTask = redactUrlsInText(task);
  const launch: Record<string, unknown> = { ...clean, prompt: cleanTask };
  if (JSON.stringify(launch).length > MAX_SNAPSHOT_BYTES) return { ok: false, error: "This run's config is too large to save as a case." };
  return { ok: true, launch, task: cleanTask, dropped: cleanTask !== task ? [...dropped, "task (URL credentials)"] : dropped };
}

/**
 * Free text with the credential in each URL replaced. The framework's rule (`redactUrlSecrets`) works on a
 * whole URL, and a task or expectation is prose that holds URLs, so each `http(s)://` run of characters is
 * redacted on its own. Pure.
 */
export function redactUrlsInText(s: string): string {
  return s.replace(/https?:\/\/[^\s"'<>`)\]]+/g, (url) => redactUrlSecrets(url).value);
}

/** Expectation text with URL credentials replaced, same rule as the task. Pure. */
export function redactExpectations(expectations: readonly Expectation[]): readonly Expectation[] {
  const out = redactUrlSecretsDeep(expectations).value;
  const swept = (v: unknown): unknown =>
    typeof v === "string" ? redactUrlsInText(v) : Array.isArray(v) ? v.map(swept) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swept(x)])) : v;
  const done = swept(out);
  return Array.isArray(done) ? (done as Expectation[]) : expectations;
}

interface RunEvent {
  readonly type: string;
  readonly payload: string;
}

const payloadOf = (e: RunEvent): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(e.payload);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * The task a run was given, read from its first `AgentStarted` event. This is the case input for a run
 * Cortex did not launch (an externally reported run has events but no launch snapshot). Undefined when the
 * event is absent, has no task, or marks the task as clipped at the publisher cap (a clipped input would
 * pin a different task than the run got). Pure.
 */
export function taskOfRunEvents(events: readonly RunEvent[]): string | undefined {
  const started = events.find((e) => e.type === "AgentStarted");
  if (!started) return undefined;
  const p = payloadOf(started);
  if (p.taskTruncated === true) return undefined;
  return typeof p.task === "string" && p.task.trim() !== "" ? p.task.trim() : undefined;
}

/**
 * What a grader needs from a finished run. The answer is the last `AgentCompleted.output`, else the last
 * `FinalAnswerProduced.answer`; a run a guardrail blocked after its answer has no answer here (the model's
 * text is withheld from the person, so it is withheld from the check too). Tools are every
 * `ToolCallCompleted`, in order. Iterations and cost come from the run's row. Pure.
 */
export function factsOfRun(run: Pick<RunSummary, "iterationCount" | "cost" | "costComplete">, events: readonly RunEvent[]): RunFacts {
  let completedOutput: string | undefined;
  let answer: string | undefined;
  let withheld = false;
  const tools: string[] = [];
  for (const e of events) {
    if (e.type === "AgentCompleted") {
      const out = payloadOf(e).output;
      if (typeof out === "string") completedOutput = out;
    } else if (e.type === "FinalAnswerProduced") {
      const a = payloadOf(e).answer;
      if (typeof a === "string") answer = a;
      withheld = false;
    } else if (e.type === "GuardrailViolationDetected" && answer !== undefined && payloadOf(e).blocked === true) {
      withheld = true;
    } else if (e.type === "ToolCallCompleted") {
      const t = payloadOf(e).toolName;
      if (typeof t === "string") tools.push(t);
    }
  }
  const output = withheld ? "" : (completedOutput !== undefined && completedOutput !== "" ? completedOutput : (answer ?? ""));
  return { output, toolsCalled: tools, iterations: run.iterationCount, costUsd: run.cost, costComplete: run.costComplete !== false, askedUser: false };
}

/**
 * Expectations worth proposing from what a run did: each distinct tool it called that is not a framework
 * meta-tool or harness pseudo-tool (those are part of every run's loop, never what a person means by "the
 * agent used a tool"; the framework's own sets, `@reactive-agents/core`), at most 5. Pure.
 */
export function suggestedExpectations(facts: RunFacts): readonly Expectation[] {
  const used = [...new Set(facts.toolsCalled)].filter((t) => !META_TOOLS.has(t) && !HARNESS_PSEUDO_TOOLS.has(t)).slice(0, 5);
  return used.map((tool) => ({ kind: "tool-called" as const, tool }));
}

/** A short case name from a task: its first line, at most 60 characters. */
export function caseNameOf(task: string): string {
  const first = (task.split("\n").find((l) => l.trim() !== "") ?? task).trim();
  return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

/** Most characters of a run's output kept on a result (the run itself holds the rest). */
export const OUTPUT_EXCERPT_CHARS = 2_000;
