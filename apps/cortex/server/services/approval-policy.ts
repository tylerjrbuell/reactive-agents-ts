/**
 * The approval policy a Cortex agent runs with: the data half of the framework's
 * `.withApprovalPolicy()` (`AgentConfig.approvalPolicy`: `mode`, `tools`,
 * `commands`). Cortex stores and forwards that shape as is; this module is the
 * one reader, so the chat, desk-run and gateway paths agree.
 *
 * Older configs kept the gate under `durableRuns`: the Lab shape
 * (`durableRuns.approvalTools` + `approvalMode`) and the server's build shape
 * (`durableRuns.approvalPolicy { tools, mode }`). Both counted only while durable
 * runs were on, and both are read here so no stored gate is lost.
 */

/** The approval modes Cortex offers (framework `ApprovalMode`). */
export type CortexApprovalMode = "detach" | "block";

/** The data half of the framework approval policy, as Cortex stores it. */
export interface CortexApprovalPolicy {
  /**
   * `detach`: a person decides. Without durable runs the run waits live in
   * process until Approve / Deny; with durable runs it pauses durably and
   * resumes after the decision, even across a restart. `block`: decided in process; Cortex supplies
   * no `onApprove`, so a gated call is refused and the agent is told so.
   */
  readonly mode: CortexApprovalMode;
  /** Tool names whose calls need approval. */
  readonly tools?: readonly string[];
  /** Shell command rules (`"git push"` matches `git push origin main`). */
  readonly commands?: readonly string[];
  /**
   * Options for the System-1 approval judge (framework `ApprovalPolicyConfig.answerForMe`), e.g. its
   * `timeoutMs` deadline. The framework's AgentConfig has no form for it, so `buildCortexAgent`
   * applies it as a `.withApprovalPolicy()` overlay on top of the data path.
   */
  readonly answerForMe?: CortexAnswerForMe;
}

/** Tool effects the judge may be limited to (framework `ToolEffect`). */
const JUDGED_EFFECTS = ["read", "write", "destructive", "unknown"] as const;
type JudgedEffect = (typeof JUDGED_EFFECTS)[number];

/**
 * The judge options Cortex forwards. `allowRedLineAutoApprove` is left out on purpose: it lets the
 * judge approve red-line actions, so it is never set from a stored or posted config. `taskGoal` and
 * `workspaceRoots` are left out because the run supplies them.
 */
export interface CortexAnswerForMe {
  readonly enabled?: boolean;
  readonly model?: string;
  readonly minConfidence?: number;
  /**
   * Approval deadline in ms: past it the call goes to a person. Absent = the judgment setup's
   * `timeoutMs`, else the backend's default (10000 for Ollama, 3000 for the others).
   */
  readonly timeoutMs?: number;
  readonly allowedEffects?: readonly JudgedEffect[];
  readonly system1Only?: boolean;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** Trimmed, non-empty, de-duplicated strings in their first order. */
function cleanList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const s = x.trim().replace(/\s+/g, " ");
    if (s !== "" && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * The judge options a config sets under `approvalPolicy.answerForMe`, or `undefined` when it sets
 * none. Field by field: a wrong-typed or unknown field is dropped, never forwarded.
 */
export function answerForMeOf(raw: Readonly<Record<string, unknown>>): CortexAnswerForMe | undefined {
  const afm = record(record(raw.approvalPolicy)?.answerForMe);
  if (!afm) return undefined;
  const effects = Array.isArray(afm.allowedEffects)
    ? afm.allowedEffects.filter((e): e is JudgedEffect => JUDGED_EFFECTS.some((k) => k === e))
    : [];
  const out: CortexAnswerForMe = {
    ...(typeof afm.enabled === "boolean" ? { enabled: afm.enabled } : {}),
    ...(typeof afm.model === "string" && afm.model.trim() !== "" ? { model: afm.model.trim() } : {}),
    ...(typeof afm.minConfidence === "number" && afm.minConfidence >= 0 && afm.minConfidence <= 1
      ? { minConfidence: afm.minConfidence }
      : {}),
    ...(typeof afm.timeoutMs === "number" && Number.isFinite(afm.timeoutMs) && afm.timeoutMs > 0
      ? { timeoutMs: afm.timeoutMs }
      : {}),
    ...(effects.length > 0 ? { allowedEffects: [...new Set(effects)] } : {}),
    ...(typeof afm.system1Only === "boolean" ? { system1Only: afm.system1Only } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

const modeOf = (v: unknown): CortexApprovalMode | undefined => (v === "detach" || v === "block" ? v : undefined);

/**
 * The approval policy a stored or posted config asks for **explicitly**, or `undefined` when it
 * gates nothing (no tools, no command rules). A policy with no rules is dropped on
 * purpose: any policy makes the framework also gate every registered tool flagged
 * `requiresApproval` (file-write, file-edit, code-execute, the full shell).
 *
 * Reads, in order: the top-level `approvalPolicy`; then, while `durableRuns` is on,
 * the legacy `durableRuns.approvalPolicy` and `durableRuns.approvalTools` /
 * `approvalMode`. `mode` defaults to `detach` (Cortex's pause-and-approve flow;
 * an explicit mode is always sent, so the framework's own default never applies).
 */
export function approvalPolicyOf(raw: Readonly<Record<string, unknown>>): CortexApprovalPolicy | undefined {
  const top = record(raw.approvalPolicy);
  const dr = record(raw.durableRuns);
  const legacy = dr && dr.enabled === true ? dr : undefined;
  const legacyPolicy = record(legacy?.approvalPolicy);

  const tools = top
    ? cleanList(top.tools)
    : cleanList(legacyPolicy?.tools).length > 0 ? cleanList(legacyPolicy?.tools) : cleanList(legacy?.approvalTools);
  const commands = cleanList(top?.commands);
  if (tools.length === 0 && commands.length === 0) return undefined;
  const mode = top
    ? modeOf(top.mode)
    : modeOf(legacyPolicy?.mode) === "block" || legacy?.approvalMode === "block" ? "block" : undefined;
  const answerForMe = answerForMeOf(raw);
  return {
    mode: mode ?? "detach",
    ...(tools.length > 0 ? { tools } : {}),
    ...(commands.length > 0 ? { commands } : {}),
    ...(answerForMe ? { answerForMe } : {}),
  };
}

/** Where an agent runs: `headless` means no person is watching to answer a prompt (gateway agents). */
export interface ApprovalSurface {
  readonly headless?: boolean;
}

/**
 * True unless the config opts out with a literal `askBeforeRiskyTools: false`.
 * Cortex asks by default (owner decision 2026-11-12); the framework's own default
 * stays opt-in, so this module is the one place Cortex turns the gate on.
 */
export const asksBeforeRiskyTools = (raw: Readonly<Record<string, unknown>>): boolean => raw.askBeforeRiskyTools !== false;

/**
 * The approval policy a Cortex agent is BUILT with, on every path (chat, desk
 * runs, Lab, gateway): the explicit one ({@link approvalPolicyOf}), else, unless
 * the config sets `askBeforeRiskyTools: false`, a rule-less `{ mode }` policy.
 * A policy with no rules still makes the framework gate every registered tool
 * flagged `requiresApproval` (file-write, file-edit, code-execute, shell-execute,
 * docker), so no tool list is hardcoded here.
 *
 * Mode: `detach` (the run waits live for Approve / Deny in Cortex). A `headless`
 * agent has nobody to answer, so it gets `block`: Cortex supplies no approver, a
 * gated call is refused and the agent is told so (fail closed, no hung run).
 */
export function effectiveApprovalPolicy(
  raw: Readonly<Record<string, unknown>>,
  surface: ApprovalSurface = {},
): CortexApprovalPolicy | undefined {
  const explicit = approvalPolicyOf(raw);
  if (explicit) return explicit;
  if (!asksBeforeRiskyTools(raw)) return undefined;
  // A rule-less policy still carries the judge options the config set.
  const answerForMe = answerForMeOf(raw);
  return { mode: surface.headless === true ? "block" : "detach", ...(answerForMe ? { answerForMe } : {}) };
}
