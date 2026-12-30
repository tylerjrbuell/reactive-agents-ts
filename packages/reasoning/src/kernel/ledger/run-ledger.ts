// File: src/kernel/ledger/run-ledger.ts
//
// RunLedger — the append-only event store (meta-loop spec §"ledger", the
// SECOND node of the one-directional DAG after RunContract):
//
//   RunContract → RunLedger → RunAssessment → (Control / Policy) → Actuators → Projector
//
// One typed, append-only record of everything that HAPPENED in a run — the
// substrate every later wave projects from (Assessment reads evidence deltas,
// the Projector renders outstanding work + handoffs, Control re-enters as
// ledger entries only). Arc-1's trace JSONL / EventBus / run_events / steps[]
// all eventually become PROJECTIONS of this store (spec ruling C1); that
// convergence is deferred (see C1b in the plan). This module is the spine.
//
// DAG law: entries are FACTS. `appendEntry` is pure — it returns a NEW ledger
// and never mutates the input; prior entries keep their object identity. `seq`
// is a dense, monotonic, append-assigned index; there are no back-edges and no
// in-place mutation. Compaction (C4) is re-projection, recorded as a NEW
// `compaction-marker` entry — never a rewrite of history.
//
// The ledger is stored on `KernelState.ledger` as a plain readonly array of
// plain-data entries (no class instances, no methods) so the durable
// kernel-codec round-trips it automatically for crash-resume. Query + append
// live as pure FREE functions here (not methods) to honor that plain-data
// contract and the codebase's readonly-immutable state convention.

import {
  contentText,
  extractSessionEntryChain,
  type ChecklistItemOp,
  type ChecklistItemOrigin,
  type SessionEntry,
  type ToolCallFailureKind,
  type ToolResultSessionEntry,
  type TrustScope,
  type TurnSessionEntry,
} from "@reactive-agents/core";
import { extractArtifactFacts, failureKindOf, resolveProduces } from "@reactive-agents/tools";
import type { PostCondition } from "../capabilities/verify/post-condition-types.js";
import type { RequirementKind } from "../contract/run-contract.js";

// ─── Entry kinds ───────────────────────────────────────────────────────────────
//
// `LedgerEntryKind` is DERIVED from the `LedgerEntry` union below
// (`LedgerEntry["kind"]`), not hand-maintained. A kind literal that no entry
// interface declares is therefore impossible, and a new entry interface's kind
// joins the union automatically — the two lists cannot drift (Wave 4:
// declarations derive from implementations; an orphan kind is a compile error,
// not an audit finding). The base intentionally omits `kind` so the derivation
// is non-circular; every concrete entry declares its own literal `kind`.

/** Fields carried by EVERY entry. `seq` is assigned by {@link appendEntry}. */
interface LedgerEntryBase {
  /** Dense, monotonic, append-assigned index (the entry's stable address). */
  readonly seq: number;
  /** The run iteration this fact was recorded at (advisory correlation). */
  readonly iteration: number;
  /**
   * Which pass of the run produced this fact (Wave C.2). Absent on the run's
   * primary pass — stamped by `mergePassLedger` (ledger/run-scope.ts) when a
   * sibling pass's ledger is absorbed, so a merged fact stays attributable to
   * the verification retry / continuation / sub-agent that recorded it.
   */
  readonly pass?: import("./ledger-pass.js").LedgerPass;
}

/** A tool call was issued (grown from an `action` step; enriched by C2). */
export interface ToolInvocationEntry extends LedgerEntryBase {
  readonly kind: "tool-invocation";
  readonly toolName: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly toolCallId?: string;
  /** The originating ReasoningStep id, so steps ⇄ ledger stay cross-referable. */
  readonly stepId?: string;
}

/** A tool returned (grown from an `observation` step). */
export interface ToolResultEntry extends LedgerEntryBase {
  readonly kind: "tool-result";
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly success: boolean;
  /** Tools a delegated child used (observationResult.delegatedToolsUsed), credited as evidence. */
  readonly delegatedToolsUsed?: readonly string[];
  /** A bounded preview of the result content (full content lives on steps/refs). */
  readonly preview: string;
  /** Scratchpad ref key when the result was auto-stored (`_tool_result_*`). */
  readonly storedKey?: string;
  /** Distilled key fact (from step metadata.extractedFact). */
  readonly extractedFact?: string;
  /** The content is a harness guard's warning, not the tool's output (GUARD_OBSERVATION_TAG). */
  readonly harnessAuthored?: true;
  /** The tool gate refused the call (it never ran): not a failure, not a success. */
  readonly refused?: true;
  /** Why the call failed, when known (`ObservationResult.failureKind`). */
  readonly failureKind?: ToolCallFailureKind;
  /**
   * The call succeeded and returned no content (blank text, no media parts), so
   * it is no evidence for an answer. `null`, `[]` and `{}` are answers, not empty.
   */
  readonly empty?: true;
  readonly stepId?: string;
}

/**
 * A concrete deliverable was produced. Typed NOW; populated for real by C2
 * (tool registry `produces` + path extraction). Until then the emit point
 * exists but no production caller mints these — the field shape is the contract
 * C2 fills in.
 */
export interface ArtifactEntry extends LedgerEntryBase {
  readonly kind: "artifact";
  readonly path: string;
  readonly op: "write" | "append" | "delete" | "unknown";
  readonly digest?: string;
  readonly toolCallId?: string;
}

/** Lifecycle of a contract requirement (declared → satisfied|blocked). */
export type RequirementStatus = "declared" | "satisfied" | "blocked";
export interface RequirementEntry extends LedgerEntryBase {
  readonly kind: "requirement";
  readonly requirementId: string;
  readonly status: RequirementStatus;
  /** Ledger ref (e.g. seq or storedKey) of the evidence that satisfied it. */
  readonly evidenceRef?: string;
  readonly reason?: string;
  /** Human description of the requirement; set on `declared` entries only. */
  readonly description?: string;
  /** Contract requirement family; set on `declared` entries only. */
  readonly requirementKind?: RequirementKind;
}

/**
 * An advisory checklist change (the `todo` tool's facts). Advisory only: never
 * counts toward done-ness and is never rendered to the model by the projector.
 */
export interface ChecklistItemEntry extends LedgerEntryBase {
  readonly kind: "checklist-item";
  readonly change: ChecklistItemOp;
  readonly toolCallId?: string;
  /**
   * Who wrote the row. `"plan"` marks rows the harness derived from a
   * strategy's plan (D9 P7: plan-execute's steps ARE the checklist);
   * `"harness-derived"` marks rows the terminal plan-checklist step derived
   * from a plan-posture reply (loop/plan-checklist-step.ts). Absent on `todo`
   * facts — the model is the default author.
   */
  readonly origin?: ChecklistItemOrigin;
  /**
   * Set only on a status change the HARNESS wrote from recorded evidence
   * (kernel/capabilities/verify/checklist-evidence.ts): `"harness:evidence"` =
   * a successful tool call (its id in `toolCallId`) or the ledger evidence the
   * checklist inference anchors; `"harness:answer"` = the accepted final
   * answer delivered the row. Absent on every model `todo` fact.
   */
  readonly provenance?: ChecklistProvenance;
}

/** Who closed an advisory row when the model did not (see {@link ChecklistItemEntry.provenance}). */
export type ChecklistProvenance = "harness:evidence" | "harness:answer";

/**
 * An empirical claim the model asserted (extracted by evidence-grounding).
 * Previously extracted and DISCARDED (audit 01-F2); now a first-class fact.
 */
export interface ClaimEntry extends LedgerEntryBase {
  readonly kind: "claim";
  readonly text: string;
  readonly value?: number;
  /** Whether the claim's magnitude was found in the tool-observation corpus. */
  readonly grounded?: boolean;
  readonly sourceStepId?: string;
}

/**
 * A verification verdict. Previously recomputed and DISCARDED at both gates
 * (audit 01); now persisted so the Assessment + receipt read it directly.
 */
export interface VerdictEntry extends LedgerEntryBase {
  readonly kind: "verdict";
  readonly gate: "per-step" | "in-loop" | "terminal";
  readonly verified: boolean;
  readonly reason?: string;
  /** How the run terminated, when this is a terminal verdict. */
  readonly terminatedBy?: string;
  /** Unmet post-conditions (deterministic side), when known. */
  readonly unmet?: readonly PostCondition[];
  /**
   * Spec §3 — the AuthorityClass of the actor that produced this verdict
   * (deterministic | model-grade | lexical). Present on terminal verdicts so
   * the receipt can name the terminating authority.
   */
  readonly authorityClass?: "deterministic" | "model-grade" | "lexical";
  /**
   * Spec §1a — `"none"` when a lexical actor terminated a contractless run with
   * no goal evidence. Absent on grounded / contract terminals.
   */
  readonly evidence?: "none";
}

/** A harness-injected control signal (guard, redirect, terminal-gate decision). */
export interface HarnessSignalEntry extends LedgerEntryBase {
  readonly kind: "harness-signal";
  readonly signal: string;
  readonly detail?: string;
  readonly stepId?: string;
}

/**
 * A compaction happened. Carries the ENUMERATION of dropped refs (audit 03-F4:
 * no more "summarized" lies) so C4's protected-class + resolvable-ref
 * invariants are checkable.
 */
export interface CompactionMarkerEntry extends LedgerEntryBase {
  readonly kind: "compaction-marker";
  readonly droppedRefs: readonly string[];
  readonly reason?: string;
}

/**
 * A tool result was rendered as `preview+ref` this iteration — the model did NOT
 * see it in full (FM-17). Carries the ENUMERATION of truncated refs so assess()
 * can compute per-requirement stall without re-deriving from raw trace data.
 */
export interface ResultTruncatedEntry extends LedgerEntryBase {
  readonly kind: "result-truncated";
  readonly truncatedRefs: readonly string[];
}

/**
 * An aged tool result was written to disk by `observationMasking.spillover`; its
 * inline copy is a head+tail preview. The file exists when this fact is recorded.
 */
export interface ObservationSpilloverEntry extends LedgerEntryBase {
  readonly kind: "observation-spillover";
  /** Zero-based index among executed tool results in thread order. */
  readonly obsSeq: number;
  readonly toolName: string;
  /** Run-relative path: `.rax/runs/<runId>/obs/<obsSeq>.txt`. */
  readonly path: string;
  readonly bytes: number;
  readonly chars: number;
  /** Code points kept at each end of the inline preview. */
  readonly previewChars: number;
}

/**
 * A skill body entered the run's context and stays there, protected from
 * compaction (skills spec §4 "Record", step 4). The fold of these facts is the
 * run's loaded-skill set and its spent skill budget: the `activate-skill`
 * handler derives dedupe and the remaining budget from them each call, so no
 * mutable state field carries either.
 */
export interface SkillActivatedEntry extends LedgerEntryBase {
  readonly kind: "skill-activated";
  readonly name: string;
  /** Hash of the skill body, as discovery resolved it. */
  readonly sha256: string;
  /** Envelope `source` attribute (e.g. "installed", "learned"). */
  readonly source: string;
  /** Who activated it. Only "agent" is recorded today (the `activate-skill` call). */
  readonly via: "agent" | "pin" | "user" | "relevance";
  /**
   * Estimated tokens this activation pins in context: the envelope plus, for
   * the first activation of a round, the rest of the round's preserved block
   * (compaction keeps a whole assistant batch together).
   */
  readonly tokens: number;
  readonly toolCallId?: string;
}

/**
 * A fact a plan-posture run learned by bounded read-only recon (a successful
 * call of a tool the posture let run). Harness-written, never model-written;
 * the planning run's findings travel to the execute run
 * (`kernel/policy/plan-recon.ts`).
 */
export interface PlanFindingEntry extends LedgerEntryBase {
  readonly kind: "plan-finding";
  /** Stable per-run id (`f1`, `f2`, ...), assigned in record order. */
  readonly id: string;
  /** The recon tool that produced it. */
  readonly tool: string;
  /** The tool result, whitespace-collapsed and clipped to ~200 characters. */
  readonly summary: string;
}

/**
 * A steering message (user input queued onto the live run) was applied at an
 * iteration boundary. A fact of the user's input, not a harness signal: it
 * lets `rax-diagnose` attribute the next iteration's behavior to it.
 */
export interface UserSteeringEntry extends LedgerEntryBase {
  readonly kind: "user-steering";
  /** `SteeringMessage.id`; pairs with the `UserSteeringApplied` event. */
  readonly id: string;
  /** The user's text, whitespace-collapsed and clipped to ~200 characters. */
  readonly preview: string;
}

/**
 * Typed audit fact for an `answer-for-me` approval judgment (Tier-1 System-1
 * `JudgmentService` verdict or Tier-2 deterministic red-line floor hit).
 */
export interface ApprovalJudgedEntry extends LedgerEntryBase {
  readonly kind: "approval-judged";
  readonly toolName: string;
  readonly effect: "read" | "write" | "destructive" | "unknown";
  readonly tier: "system1" | "redline";
  readonly model?: string;
  readonly decision: "approve" | "deny" | "escalate-to-human";
  readonly confidence?: number;
  readonly rationale: string;
  readonly latencyMs: number;
  readonly stepId?: string;
}

/** The distress readings a model escalation was decided on (`kernel/policy/model-escalation.ts`). */
export interface ModelEscalationSignal {
  /** Latest entropy composite, when the entropy sensor is on. */
  readonly entropy?: number;
  /** Consecutive iterations with no new non-meta tool result. */
  readonly stalledIterations: number;
  /** Consecutive turns whose tool calls were all refused for empty arguments. */
  readonly emptyArgsTurns: number;
  /** Consecutive low-token-delta iterations. */
  readonly lowDeltaCount: number;
  /** A loop-detector verdict or a guard exit was about to end the run. */
  readonly terminalPending?: "low-delta" | "loop" | "early-stop";
}

/**
 * The run moved to a stronger model ("model escalation", opt-in
 * `KernelInput.modelEscalation`). The ledger is the one source of "already
 * escalated" and the count: it survives strategy switches, extra passes and
 * resume. `entropyScores` is how many entropy scores existed at the switch, so
 * the entropy trigger reads only scores the new model produced.
 */
export interface ModelEscalationEntry extends LedgerEntryBase {
  readonly kind: "model-escalation";
  readonly fromModel: string;
  readonly toModel: string;
  readonly reason: import("@reactive-agents/core").ModelEscalationReason;
  readonly signal: ModelEscalationSignal;
  readonly entropyScores: number;
}

/** A scoped TrustGrant was created or updated from an approval decision. */
export interface GrantCreatedEntry extends LedgerEntryBase {
  readonly kind: "grant-created";
  readonly grantId: string;
  readonly scope: TrustScope;
  readonly target: string;
  readonly scopeOwnerId?: string;
  readonly workspaceRoot?: string;
  readonly expiresAt?: number;
  readonly maxCalls?: number;
  readonly maxCost?: number;
}

/** A tool call was authorized by an active scoped TrustGrant without pausing. */
export interface GrantMatchedEntry extends LedgerEntryBase {
  readonly kind: "grant-matched";
  readonly grantId: string;
  readonly scope: TrustScope;
  readonly target: string;
  readonly toolName: string;
  readonly toolCallId?: string;
}

/** A previously matching TrustGrant was expired or exhausted and triggered re-approval. */
export interface GrantExpiredEntry extends LedgerEntryBase {
  readonly kind: "grant-expired";
  readonly grantId: string;
  readonly scope: TrustScope;
  readonly target: string;
  readonly toolName: string;
  readonly expiredReason: "ttl" | "max-calls" | "max-cost" | "revoked";
  readonly callsUsed?: number;
  readonly maxCalls?: number;
}

/** A scoped TrustGrant was revoked. */
export interface GrantRevokedEntry extends LedgerEntryBase {
  readonly kind: "grant-revoked";
  readonly grantId: string;
  readonly scope?: TrustScope;
  readonly target?: string;
  readonly reason?: string;
}

/** The append-only entry union. */
export type LedgerEntry =
  | ToolInvocationEntry
  | ToolResultEntry
  | ArtifactEntry
  | RequirementEntry
  | ChecklistItemEntry
  | ClaimEntry
  | VerdictEntry
  | HarnessSignalEntry
  | CompactionMarkerEntry
  | ResultTruncatedEntry
  | ObservationSpilloverEntry
  | SkillActivatedEntry
  | PlanFindingEntry
  | UserSteeringEntry
  | ApprovalJudgedEntry
  | ModelEscalationEntry
  | GrantCreatedEntry
  | GrantMatchedEntry
  | GrantExpiredEntry
  | GrantRevokedEntry;

/**
 * The fact families the ledger can record — DERIVED from {@link LedgerEntry}
 * (meta-loop spec §"ledger"). Do NOT hand-edit; add an entry interface to the
 * union above and its `kind` joins here automatically.
 */
export type LedgerEntryKind = LedgerEntry["kind"];

/** The ledger IS a plain readonly array of facts — codec-round-trippable. */
export type RunLedger = readonly LedgerEntry[];

/** An entry as supplied to `appendEntry` — everything except the assigned `seq`. */
export type LedgerEntryInput = LedgerEntry extends infer T
  ? T extends LedgerEntry
    ? Omit<T, "seq">
    : never
  : never;

// ─── Append (pure, immutable) ───────────────────────────────────────────────────

/**
 * Append one fact, returning a NEW ledger with `seq` assigned. Pure — the input
 * ledger is never mutated; prior entries keep their identity (DAG law).
 * `undefined` is treated as an empty ledger (state-field convention).
 */
export function appendEntry(ledger: RunLedger | undefined, entry: LedgerEntryInput): RunLedger {
  const base = ledger ?? [];
  const withSeq = { ...entry, seq: base.length } as LedgerEntry;
  return [...base, withSeq];
}

/** Append several facts in one shot, assigning consecutive seqs. */
export function appendEntries(
  ledger: RunLedger | undefined,
  entries: readonly LedgerEntryInput[],
): RunLedger {
  let out = ledger ?? [];
  for (const e of entries) out = appendEntry(out, e);
  return out;
}

// ─── Query (pure, typed) ────────────────────────────────────────────────────────

/** All entries of a kind, narrowed to the matching variant. */
export function entriesOfKind<K extends LedgerEntryKind>(
  ledger: RunLedger | undefined,
  kind: K,
): ReadonlyArray<Extract<LedgerEntry, { kind: K }>> {
  return (ledger ?? []).filter(
    (e): e is Extract<LedgerEntry, { kind: K }> => e.kind === kind,
  );
}

/**
 * Tool results of calls that actually EXECUTED: a guard-blocked call's
 * harness-authored warning is excluded. Every "was tool X called / did it
 * succeed" reader goes through here, so a blocked call cannot satisfy anything.
 */
export function executedToolResults(ledger: RunLedger | undefined): ReadonlyArray<ToolResultEntry> {
  return entriesOfKind(ledger, "tool-result").filter((e) => e.harnessAuthored !== true);
}

/** The seq the NEXT appended entry will receive (== current length). */
export function nextSeq(ledger: RunLedger | undefined): number {
  return (ledger ?? []).length;
}

/** Total entry count. */
export function ledgerSize(ledger: RunLedger | undefined): number {
  return (ledger ?? []).length;
}

/**
 * Widen ledger entries to the package-boundary shape `LedgerEntryAppendedEvent`
 * carries. `@reactive-agents/core` cannot depend on reasoning's `LedgerEntry`
 * union, so the event types `entries` as `Record<string, unknown>[]`; every
 * concrete variant satisfies that structurally, but TS's structural check wants
 * an explicit index signature.
 *
 * This exists so the widening is written ONCE. Both ledger publishers (the
 * kernel tap in `kernel-hooks.ts` and the announced seam in `ledger-sink.ts`)
 * route through here rather than each carrying its own `as unknown as` — the
 * `as-unknown-as-ceiling` test's standing rule is to design a cast out, not to
 * raise the ceiling for it.
 */
export function ledgerEntriesForEvent(
  entries: RunLedger,
): ReadonlyArray<Record<string, unknown>> {
  return entries as unknown as ReadonlyArray<Record<string, unknown>>;
}

// ─── One Log Projection (Path C / G8 Step 2b) ───────────────────────────────────

const PROJECTION_PREVIEW_MAX = 240;

const EXTRA_POLICY_REFUSAL_RE =
  /\b(?:denied by (?:tool )?policy|access denied|read-only(?:\s+root)?|outside the (?:working )?root|outside the sandbox|out-of-scope absolute path)\b/i;

const POLICY_DENIAL_RE =
  /(?:\b(?:blocked|forbidden|sandbox)\b|\bnot allowed\b|allow(?:list|edtools?)\b|path traversal|permission denied|outside the working root)/i;

const ORDINARY_TOOL_ERROR_RE =
  /\b(?:no such file|enoent|filenotfounderror|not found|does not exist|traceback)\b/i;

function isProjectionRefusalText(text: string): boolean {
  if (text.length === 0) return false;
  if (EXTRA_POLICY_REFUSAL_RE.test(text)) return true;
  if (ORDINARY_TOOL_ERROR_RE.test(text)) return false;
  return POLICY_DENIAL_RE.test(text);
}

function parseJsonRecord(text: string): Readonly<Record<string, unknown>> | undefined {
  if (!text.trimStart().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isChildSubAgentTurn(entry: TurnSessionEntry): boolean {
  const tracePass = entry.traceMeta?.pass;
  const ctxPass = entry.context?.pass;
  return (
    (typeof tracePass === "string" && tracePass.startsWith("sub-agent:")) ||
    (typeof ctxPass === "string" && ctxPass.startsWith("sub-agent:")) ||
    entry.traceMeta?.subAgent === true ||
    entry.context?.subAgent === true
  );
}

interface ProjectedToolOutcome {
  readonly success: boolean;
  readonly refused: boolean;
  readonly harnessAuthored: boolean;
  readonly failureKind?: ToolCallFailureKind;
  readonly empty: boolean;
}

function resolveToolResultOutcome(entry: ToolResultSessionEntry, text: string): ProjectedToolOutcome {
  const payload = parseJsonRecord(text);
  const explicitKind = failureKindOf(entry) ?? failureKindOf(payload);
  const okFalse =
    Reflect.get(entry, "ok") === false || payload?.ok === false || payload?.success === false;
  const explicitRefused =
    Reflect.get(entry, "refused") === true || payload?.refused === true || explicitKind === "refused";
  const notExecuted =
    Reflect.get(entry, "notExecuted") === true ||
    payload?.notExecuted === true ||
    (payload !== undefined && payload.executed === false && !("exitCode" in payload)) ||
    explicitKind === "not-executed";
  const refused =
    explicitRefused ||
    EXTRA_POLICY_REFUSAL_RE.test(text) ||
    ((entry.isError === true || okFalse) && isProjectionRefusalText(text));
  const failureKind: ToolCallFailureKind | undefined =
    explicitKind ?? (refused ? "refused" : notExecuted ? "not-executed" : undefined);
  const harnessAuthored = Reflect.get(entry, "harnessAuthored") === true || (!refused && notExecuted);
  const success = !(entry.isError === true || okFalse || refused || notExecuted || failureKind !== undefined);
  const hasMediaParts = Array.isArray(entry.content) && entry.content.some((p) => p.type !== "text");
  const empty = success && text.trim() === "" && !hasMediaParts && !harnessAuthored && !refused;
  return { success, refused, harnessAuthored, ...(failureKind !== undefined ? { failureKind } : {}), empty };
}

/**
 * Purely project a {@link RunLedger} view for `runId` from a durable
 * `SessionEntry[]` log.
 *
 * Resolves the active lineage via {@link extractSessionEntryChain} (honoring
 * `branch_head` rewinds and excluding abandoned branches and markers), filters
 * to `runId`, excludes child sub-agent answers (`sub-agent:*` passes or foreign
 * `runId`s), preserves `toolCallId` parity and PR #723 `refused` /
 * `failureKind` / `notExecuted` / `ok` truthfulness, and derives `artifact`
 * entries for successful `produces: "file"` tool calls.
 *
 * @param entries - Durable session DAG entries in log order.
 * @param runId - Target run identifier to project.
 */
export function projectRunLedgerFromEntries(
  entries: readonly SessionEntry[],
  runId: string,
): RunLedger {
  if (entries.length === 0 || runId.length === 0) return [];
  const activeChain = extractSessionEntryChain(entries);
  const callsById = new Map<
    string,
    { readonly toolName: string; readonly args: Record<string, unknown>; readonly iteration: number }
  >();
  const inputs: LedgerEntryInput[] = [];
  let iteration = 0;
  let sawResultInRound = false;
  let answerSatisfied = false;

  for (const entry of activeChain) {
    if (entry.runId !== runId) continue;

    if (entry.kind === "tool_call") {
      if (sawResultInRound) {
        iteration += 1;
        sawResultInRound = false;
      }
      callsById.set(entry.toolCallId, {
        toolName: entry.toolName,
        args: entry.arguments,
        iteration,
      });
      inputs.push({
        kind: "tool-invocation",
        iteration,
        toolName: entry.toolName,
        args: entry.arguments,
        toolCallId: entry.toolCallId,
      });
      continue;
    }

    if (entry.kind === "tool_result") {
      const call = callsById.get(entry.toolCallId);
      const iter = call?.iteration ?? iteration;
      sawResultInRound = true;
      const text = contentText(entry.content);
      const outcome = resolveToolResultOutcome(entry, text);

      inputs.push({
        kind: "tool-result",
        iteration: iter,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        success: outcome.success,
        preview: text.slice(0, PROJECTION_PREVIEW_MAX),
        ...(entry.storedKey !== undefined && entry.storedKey.length > 0
          ? { storedKey: entry.storedKey }
          : {}),
        ...(outcome.harnessAuthored ? { harnessAuthored: true as const } : {}),
        ...(outcome.refused ? { refused: true as const } : {}),
        ...(outcome.failureKind !== undefined ? { failureKind: outcome.failureKind } : {}),
        ...(outcome.empty ? { empty: true as const } : {}),
      });

      if (outcome.success && !outcome.harnessAuthored && !outcome.refused && call !== undefined) {
        const produces = resolveProduces(call.toolName);
        if (produces === "file") {
          for (const fact of extractArtifactFacts(call.toolName, call.args, produces)) {
            inputs.push({
              kind: "artifact",
              iteration: iter,
              path: fact.path,
              op: fact.op,
              ...(fact.digest !== undefined ? { digest: fact.digest } : {}),
              toolCallId: entry.toolCallId,
            });
          }
        }
      }
      continue;
    }

    if (entry.kind === "turn" && entry.role === "assistant") {
      if (isChildSubAgentTurn(entry)) continue;
      sawResultInRound = true;
      if (
        !answerSatisfied &&
        entry.failed !== true &&
        entry.traceMeta?.abstained !== true &&
        entry.context?.abstained !== true &&
        contentText(entry.content).trim().length > 0
      ) {
        answerSatisfied = true;
        inputs.push({
          kind: "requirement",
          iteration,
          requirementId: "answer",
          status: "satisfied",
        });
      }
    }
  }

  return appendEntries(undefined, inputs);
}
