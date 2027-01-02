/**
 * The receipt of a run as a view: what a card shows for a `TrustReceipt` (core
 * `types/receipt.ts`, mirrored here as `TrustReceiptWire`). Pure and
 * framework-free: any run or chat UI can render the result.
 *
 * A receipt is graded evidence about HOW an answer was produced. Its `verdict`
 * grades the run's evidence trail (tool calls, deliverables, the verifier, how
 * the run ended); it never says the answer is true. Every string this module
 * writes keeps to that.
 *
 * Reading rules:
 * - A row exists only for a field the receipt carries. A missing optional field
 *   gives no row, with one exception: an absent `verifierVerdict` is shown as
 *   "did not run", because absent is not a pass and a reader must see that.
 * - The receipt has no list of claims, so the view has none.
 * - A signature cannot be checked here (ui-core has no crypto dependency). The
 *   caller passes the result of a check (`valid` or `invalid`, for example from
 *   the runtime's `verifyReceipt`); without one, a signed receipt reads
 *   `unchecked`, never `valid`.
 */

/** What is known about a receipt's signature. `unchecked` = signed, and nobody verified it for this view. */
export type ReceiptSignatureState = "valid" | "invalid" | "unsigned" | "unchecked";

/** How a line reads: `ok` = a check held, `warn` = a hole in the evidence, `bad` = failed or rejected, `neutral` = a plain fact. */
export type ReceiptTone = "ok" | "warn" | "bad" | "neutral";

/** One label and value of the receipt. */
export interface ReceiptRow {
  /** Stable key (the receipt field it reads). */
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly tone: ReceiptTone;
  /** Optional second line: what the value means. */
  readonly detail?: string;
  /** The value is a machine value (an id, a hash, a reason code): draw it in a mono face. */
  readonly mono: boolean;
}

/** The verdict line. */
export interface ReceiptVerdictView {
  /** The receipt's own `verdict` value. */
  readonly value: string;
  /** The same in words. */
  readonly label: string;
  readonly tone: ReceiptTone;
  /** What this grade says about the evidence trail. */
  readonly meaning: string;
  /** `confidence` as a whole percentage, when the receipt carries a number. */
  readonly confidencePct?: number;
  /** How the verdict was computed (`heuristic`), when the receipt says. */
  readonly method?: string;
}

/** Summary of a successful harness meta-tool when no external tool succeeded. */
export interface ReceiptMetaToolSummary {
  readonly name: string;
  readonly ok: number;
}

/** Tool use, from `toolsUsed` and `toolCallStats`. */
export interface ReceiptToolsView {
  /** Distinct tools with at least one successful substantive call, in first-use order. */
  readonly used: readonly string[];
  /** Successful tool calls; absent when the receipt has no call counts. */
  readonly ok?: number;
  /** Failed tool calls; absent when the receipt has no call counts. */
  readonly failed?: number;
  /** Successful harness meta-tools when `used` is empty; absent otherwise. */
  readonly metaTools?: readonly ReceiptMetaToolSummary[];
  /** Muted summary chip text for `metaTools` (e.g. `"Meta-tools: activate-skill (1 ok)"`). */
  readonly metaSummary?: string;
}

/** One declared deliverable and whether the run produced it. */
export interface ReceiptDeliverableView {
  readonly spec: string;
  readonly produced: boolean;
}

/** One harness intervention: who stepped in, on what authority, what it changed, on what evidence, in which iteration. */
export interface ReceiptInterventionView {
  readonly id: string;
  readonly actor: string;
  /** `deterministic`, `model-grade` or `lexical`. */
  readonly authorityClass: string;
  readonly whatChanged: string;
  readonly evidence: string;
  /** The iteration it fired in, when the receipt carries a number. */
  readonly iteration?: number;
}

/** One recovered tool effect of a durable run that crashed and resumed. */
export interface ReceiptEffectView {
  readonly id: string;
  readonly toolName: string;
  /** `recovered` or `ambiguous-then-replayed`. */
  readonly status: string;
  /** The status in words. */
  readonly meaning: string;
  readonly iteration?: number;
}

/** The signature line. */
export interface ReceiptSignatureView {
  readonly state: ReceiptSignatureState;
  readonly label: string;
  readonly tone: ReceiptTone;
  /** What the state means, and for `unsigned` how to sign and verify. */
  readonly detail: string;
  /** The algorithm, when the receipt is signed. */
  readonly alg?: string;
}

/** A receipt that could be read. */
export interface ReceiptPresentView {
  readonly state: "present";
  readonly verdict: ReceiptVerdictView;
  /** Verifier, how the run ended, replay and fork lineage (the last two only when present). */
  readonly rows: readonly ReceiptRow[];
  readonly tools: ReceiptToolsView;
  /** Declared deliverables; empty when the run declared none. */
  readonly deliverables: readonly ReceiptDeliverableView[];
  /** Harness interventions in the order they fired; empty for a clean run. */
  readonly interventions: readonly ReceiptInterventionView[];
  /** Recovered tool effects; empty for a run that did not crash and resume. */
  readonly effects: readonly ReceiptEffectView[];
  /** Model id, config hash and computed time (each only when present). */
  readonly provenance: readonly ReceiptRow[];
  readonly signature: ReceiptSignatureView;
  /** The scope note every receipt carries: what the verdict does and does not say. */
  readonly footnote: string;
  /** The receipt as indented JSON, for a copy action. */
  readonly rawJson: string;
}

/** No receipt: `none` = nothing stored for the run, `unreadable` = the value is not a receipt. */
export interface ReceiptAbsentView {
  readonly state: "none" | "unreadable";
  readonly title: string;
  readonly detail: string;
}

/** What {@link receiptViewOf} returns. */
export type ReceiptView = ReceiptPresentView | ReceiptAbsentView;

/** Options of {@link receiptViewOf}. */
export interface ReceiptViewOptions {
  /**
   * The result of checking the receipt's signature (for example the runtime's `verifyReceipt`,
   * or the `signature` field of a server route). Without it a signed receipt reads `unchecked`.
   */
  readonly signature?: ReceiptSignatureState;
  /**
   * The copy at hand was changed by its keeper on purpose (a store that replaces secret values
   * before it writes). A signed copy then cannot match its signature, and that mismatch says
   * nothing about tampering: the signature line says so instead of reading as plain `invalid`.
   */
  readonly redacted?: boolean;
  /** Why there is no receipt, in the caller's words; replaces the general sentence of the `none` state. */
  readonly noneReason?: string;
  /**
   * Tool names invoked during the turn (including harness meta-tools such as `activate-skill`
   * that `receipt.toolsUsed` may omit). Distinguishes a meta-tool-only ungrounded run from a
   * zero-tool run without promoting the verdict.
   */
  readonly invokedTools?: readonly string[];
  /**
   * Individual tool call records from the turn (including status/error) used to summarize
   * successful meta-tools when `receipt.toolsUsed` is empty.
   */
  readonly invokedToolCalls?: ReadonlyArray<{
    readonly name?: string;
    readonly status?: string;
    readonly error?: string;
  }>;
}

/** The scope note of every receipt. */
export const RECEIPT_FOOTNOTE = "The verdict grades the evidence trail of this run, not whether the answer is true.";

/**
 * Harness meta-tools (`META_TOOLS` from core plus `load_mcp_server`): bookkeeping, introspection,
 * skill activation, and termination tools whose execution does not check external workspace or web state.
 */
const RECEIPT_META_TOOLS: ReadonlySet<string> = new Set([
  "final-answer",
  "task-complete",
  "context-status",
  "brief",
  "pulse",
  "todo",
  "find",
  "recall",
  "checkpoint",
  "activate-skill",
  "discover-tools",
  "load_mcp_server",
]);

/**
 * Returns `true` when `name` is a harness meta-tool (`META_TOOLS` plus `load_mcp_server`) rather
 * than an external workspace, web, or domain tool.
 */
export function isMetaToolName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && RECEIPT_META_TOOLS.has(trimmed);
}

/**
 * Returns `true` when `tools` contains at least one harness meta-tool and zero external domain
 * tools (blank entries are ignored).
 */
export function isMetaToolOnlyRun(tools: readonly string[] | undefined): boolean {
  if (!tools || tools.length === 0) return false;
  let hasMeta = false;
  for (const raw of tools) {
    const name = raw.trim();
    if (name.length === 0) continue;
    if (!isMetaToolName(name)) return false;
    hasMeta = true;
  }
  return hasMeta;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

const VERDICTS: Readonly<Record<string, { readonly label: string; readonly tone: ReceiptTone; readonly meaning: string }>> = {
  "tool-grounded": {
    label: "Tool-grounded",
    tone: "ok",
    meaning:
      "At least one tool call succeeded and no check on the evidence trail lowered the grade. This grades the run as a whole: it does not show that each statement in the answer came from a tool result.",
  },
  "partially-grounded": {
    label: "Partially grounded",
    tone: "warn",
    meaning: "The evidence trail has a hole.",
  },
  ungrounded: {
    label: "Ungrounded",
    tone: "neutral",
    meaning:
      "The run made no tool calls: the model answered from itself. That is expected for a question that needs no tools. If the answer reports tool output, no tool call in this run backs it.",
  },
  abstained: { label: "Abstained", tone: "neutral", meaning: "The agent declined to answer." },
  failed: { label: "Failed", tone: "bad", meaning: "The run did not succeed." },
};

/** Words for a replayed answer: no model or tool ran, so the plain `ungrounded` sentence would mislead. */
const REPLAYED_MEANING = "The answer was replayed from the semantic cache: no model call and no tool call happened in this run.";

/** Words for an ungrounded run that invoked only skill/meta-tools and zero external domain tools. */
const META_TOOL_ONLY_MEANING =
  "Skill / meta-tool call only — no external workspace or web checks run. External claims are not backed by external tools.";

/** `terminatedBy` values of a run that ended on purpose with an answer. */
const NORMAL_ENDINGS: ReadonlySet<string> = new Set(["end_turn", "final_answer", "final_answer_tool"]);

const SPILL_CHECK = "uninspected-spilled-observation";

const isRefusedReceipt = (r: Record<string, unknown>): boolean =>
  r["policyRefused"] === true ||
  r["failureKind"] === "refused" ||
  r["terminatedBy"] === "policy-refused" ||
  list(r["checks"]).some((c) => record(c)?.["status"] === "refused");

const checkVerdictOf = (r: Record<string, unknown>): string | undefined =>
  str(r["checkVerdict"]) ?? str(record(r["checkResult"])?.["verdict"]);

/**
 * Returns `true` for a `partially-grounded` receipt that has no evidence gap: tool calls
 * succeeded, the verifier passed, the run ended normally, and the only thing missing is a
 * deterministic check (none was configured). Such a run reads "Tool-backed", not as a warning.
 * It never reads as verified: nothing compared the output with the world.
 */
export function isCleanToolBackedReceipt(receipt: unknown): boolean {
  const r = record(receipt);
  if (r === undefined) return false;
  return (
    r["verdict"] === "partially-grounded" &&
    r["method"] === "heuristic" &&
    r["verifierVerdict"] === "pass" &&
    NORMAL_ENDINGS.has(str(r["terminatedBy"]) ?? "") &&
    (toolsOf(r).ok ?? 0) > 0 &&
    r["replayed"] !== true &&
    !isRefusedReceipt(r) &&
    checkVerdictOf(r) === undefined &&
    !list(r["checks"]).some((c) => {
      const status = record(c)?.["status"];
      return status === "fail" || status === "warn";
    }) &&
    !deliverablesOf(r).some((d) => !d.produced) &&
    list(r["evidenceGaps"]).length === 0
  );
}

/** The evidence gaps a receipt records, as plain clauses. Never empty. */
function gapReasonsOf(r: Record<string, unknown>): readonly string[] {
  const reasons: string[] = [];
  const gaps = list(r["evidenceGaps"]);
  if (deliverablesOf(r).some((d) => !d.produced)) reasons.push("a declared deliverable is missing");
  const verifier = str(r["verifierVerdict"]);
  if (verifier === "reject" || verifier === "escalate") reasons.push("the verifier did not pass the answer");
  if (isRefusedReceipt(r)) reasons.push("an action was refused by policy");

  const checkResult = record(r["checkResult"]);
  const checkVerdict = checkVerdictOf(r);
  const checkReason = str(checkResult?.["reason"]);
  const badRows = list(r["checks"]).flatMap((c) => {
    const o = record(c);
    return o !== undefined && (o["status"] === "fail" || o["status"] === "warn")
      ? [str(o["label"]) ?? str(o["id"]) ?? "unnamed"]
      : [];
  });
  const spilled = badRows.includes(SPILL_CHECK) || list(checkResult?.["failedAssertions"]).includes(SPILL_CHECK);
  if (spilled) {
    reasons.push("a large tool result was saved aside and never inspected");
  } else if (checkVerdict === "failed") {
    reasons.push(checkReason ?? "a deterministic check failed");
  } else if (checkVerdict === "unverified") {
    reasons.push(checkReason ?? "deterministic checks did not verify all claims");
  } else if (badRows.length > 0) {
    reasons.push(`a check did not pass (${badRows.join(", ")})`);
  }

  const { ok, failed = 0 } = toolsOf(r);
  if (ok === 0) {
    reasons.push(failed > 0 ? "no tool call succeeded (every call failed)" : "no tool call succeeded");
  } else if (gaps.includes("unresolved-tool-failure")) {
    reasons.push("a tool failure was left unresolved");
  } else if (failed > 0) {
    reasons.push(`${failed} tool call${failed === 1 ? "" : "s"} failed`);
  }
  if (gaps.includes("no-tool-content")) reasons.push("the tool calls that succeeded returned nothing");
  if (gaps.includes("goal-not-achieved")) reasons.push("the run did not reach its goal");

  const ended = str(r["terminatedBy"]);
  if (ended !== undefined && ended !== "policy-refused" && !NORMAL_ENDINGS.has(ended)) {
    reasons.push(`the run did not end normally (${ended})`);
  }
  if (reasons.length > 0) return reasons;
  return [
    verifier === undefined
      ? "the verifier did not run"
      : "no specific cause was recorded, and no deterministic check could confirm the output",
  ];
}

const CLEAN_TOOL_BACKED = {
  label: "Tool-backed",
  tone: "neutral",
  meaning:
    "Tool calls succeeded and the verifier passed the answer. No deterministic file or command check was configured, so nothing compared the output with the world.",
} as const;

function verdictOf(r: Record<string, unknown>, value: string, metaToolOnly: boolean): ReceiptVerdictView {
  const known = isCleanToolBackedReceipt(r)
    ? CLEAN_TOOL_BACKED
    : value === "partially-grounded" && isRefusedReceipt(r)
      ? ({ label: "Refused by policy", tone: "bad", meaning: "" } as const)
      : VERDICTS[value];
  const confidence = num(r["confidence"]);
  const method = str(r["method"]);
  const meaning =
    r["replayed"] === true
      ? REPLAYED_MEANING
      : value === "ungrounded" && metaToolOnly
        ? META_TOOL_ONLY_MEANING
        : value === "partially-grounded" && !isCleanToolBackedReceipt(r)
          ? `${known?.label ?? value}: ${gapReasonsOf(r).join("; ")}.`
          : (known?.meaning ?? "This view does not know this verdict value.");
  return {
    value,
    label: known?.label ?? value,
    tone: known?.tone ?? "neutral",
    meaning,
    ...(confidence !== undefined ? { confidencePct: Math.round(Math.min(1, Math.max(0, confidence)) * 100) } : {}),
    ...(method !== undefined ? { method } : {}),
  };
}

function verifierRow(r: Record<string, unknown>): ReceiptRow {
  const v = str(r["verifierVerdict"]);
  if (v === undefined) {
    return {
      id: "verifierVerdict",
      label: "Verifier",
      value: "Verifier did not run",
      tone: "neutral",
      detail: "Not the same as a pass: the answer is unverified.",
      mono: false,
    };
  }
  const tone: ReceiptTone = v === "pass" ? "ok" : v === "reject" ? "bad" : v === "escalate" ? "warn" : "neutral";
  return { id: "verifierVerdict", label: "Verifier", value: v, tone, mono: true };
}

function runRows(r: Record<string, unknown>): readonly ReceiptRow[] {
  const rows: ReceiptRow[] = [verifierRow(r)];
  const ended = str(r["terminatedBy"]);
  if (ended !== undefined) rows.push({ id: "terminatedBy", label: "Run ended by", value: ended, tone: "neutral", mono: true });
  if (r["replayed"] === true) {
    rows.push({ id: "replayed", label: "Replayed", value: "Yes", tone: "warn", detail: REPLAYED_MEANING, mono: false });
  }
  const forkedFrom = str(r["forkedFrom"]);
  if (forkedFrom !== undefined) rows.push({ id: "forkedFrom", label: "Forked from", value: forkedFrom, tone: "neutral", mono: true });
  return rows;
}

function metaToolsOf(
  used: readonly string[],
  invokedTools: readonly string[] | undefined,
  invokedToolCalls: ReceiptViewOptions["invokedToolCalls"],
): { readonly metaTools?: readonly ReceiptMetaToolSummary[]; readonly metaSummary?: string } {
  if (used.length > 0) return {};
  const counts = new Map<string, number>();
  if (invokedToolCalls && invokedToolCalls.length > 0) {
    for (const tc of invokedToolCalls) {
      const name = str(tc.name);
      if (!name || !isMetaToolName(name)) continue;
      const status = str(tc.status)?.toLowerCase();
      const notSucceeded = status === "failed" || status === "error" || status === "running" || str(tc.error) !== undefined;
      if (notSucceeded) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  } else if (invokedTools && invokedTools.length > 0) {
    for (const raw of invokedTools) {
      const name = str(raw);
      if (!name || !isMetaToolName(name)) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return {};
  const metaTools: ReceiptMetaToolSummary[] = [...counts.entries()].map(([name, ok]) => ({ name, ok }));
  const metaSummary = `Meta-tools: ${metaTools.map((m) => `${m.name} (${m.ok} ok)`).join(", ")}`;
  return { metaTools, metaSummary };
}

function toolsOf(
  r: Record<string, unknown>,
  invokedTools?: readonly string[],
  invokedToolCalls?: ReceiptViewOptions["invokedToolCalls"],
): ReceiptToolsView {
  const stats = record(r["toolCallStats"]);
  const ok = num(stats?.["ok"]);
  const failed = num(stats?.["failed"]);
  const used = list(r["toolsUsed"]).filter((t): t is string => typeof t === "string");
  const meta = metaToolsOf(used, invokedTools, invokedToolCalls);
  return {
    used,
    ...(ok !== undefined ? { ok } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(meta.metaTools !== undefined ? { metaTools: meta.metaTools, metaSummary: meta.metaSummary } : {}),
  };
}

function deliverablesOf(r: Record<string, unknown>): readonly ReceiptDeliverableView[] {
  return list(r["deliverables"]).flatMap((d) => {
    const o = record(d);
    const spec = str(o?.["spec"]);
    return spec !== undefined && typeof o?.["produced"] === "boolean" ? [{ spec, produced: o["produced"] }] : [];
  });
}

function interventionsOf(r: Record<string, unknown>): readonly ReceiptInterventionView[] {
  return list(r["interventions"]).flatMap((entry, index) => {
    const o = record(entry);
    const actor = str(o?.["actor"]);
    if (o === undefined || actor === undefined) return [];
    const iteration = num(o["iter"]);
    return [
      {
        id: `intervention-${index}`,
        actor,
        authorityClass: str(o["authorityClass"]) ?? "",
        whatChanged: str(o["whatChanged"]) ?? "",
        evidence: str(o["evidence"]) ?? "",
        ...(iteration !== undefined ? { iteration } : {}),
      },
    ];
  });
}

const EFFECT_MEANING: Readonly<Record<string, string>> = {
  recovered: "Recorded as done before the crash: the stored result was used on resume and the tool did not run again.",
  "ambiguous-then-replayed": "It is not known whether it happened before the crash: the resumed run ran it again.",
};

function effectsOf(r: Record<string, unknown>): readonly ReceiptEffectView[] {
  return list(r["effects"]).flatMap((entry, index) => {
    const o = record(entry);
    const toolName = str(o?.["toolName"]);
    const status = str(o?.["status"]);
    if (o === undefined || toolName === undefined || status === undefined) return [];
    const iteration = num(o["iteration"]);
    return [
      {
        id: str(o["effectId"]) ?? `effect-${index}`,
        toolName,
        status,
        meaning: EFFECT_MEANING[status] ?? "",
        ...(iteration !== undefined ? { iteration } : {}),
      },
    ];
  });
}

function provenanceOf(r: Record<string, unknown>): readonly ReceiptRow[] {
  const rows: ReceiptRow[] = [];
  const model = str(r["modelId"]);
  if (model !== undefined) rows.push({ id: "modelId", label: "Model", value: model, tone: "neutral", mono: true });
  const hash = str(r["configHash"]);
  if (hash !== undefined) rows.push({ id: "configHash", label: "Config hash", value: hash, tone: "neutral", mono: true });
  const at = num(r["computedAt"]);
  const date = at !== undefined ? new Date(at) : undefined;
  if (date !== undefined && !Number.isNaN(date.getTime())) {
    rows.push({ id: "computedAt", label: "Computed", value: date.toISOString(), tone: "neutral", mono: true });
  }
  return rows;
}

const HOW_TO_SIGN =
  "Sign receipts with .withReceiptSigning() on the builder or the RA_RECEIPT_KEY environment variable, then check one with verifyReceipt(receipt).";
const SIGNATURE_SCOPE = "A signature covers the receipt itself. It never says the answer is correct.";

const REDACTED_NOTE = "A secret value was removed from this stored copy, so it is not byte-for-byte the receipt the run produced.";

function signatureOf(r: Record<string, unknown>, checked: ReceiptSignatureState | undefined, redacted: boolean): ReceiptSignatureView {
  const sig = record(r["signature"]);
  const alg = str(sig?.["alg"]);
  // A receipt with no signature is unsigned whatever a caller says; a signed one is only as good as its check.
  const state: ReceiptSignatureState = sig === undefined ? "unsigned" : checked === "valid" || checked === "invalid" ? checked : "unchecked";
  const withAlg = alg !== undefined ? { alg } : {};
  if (redacted && state === "invalid") {
    return {
      state,
      label: "Signature cannot be checked: redacted copy",
      tone: "warn",
      detail: `${REDACTED_NOTE} The run signed its receipt, and this copy no longer matches that signature for that reason. It cannot show whether anything else changed.`,
      ...withAlg,
    };
  }
  switch (state) {
    case "unsigned":
      return { state, label: "Unsigned", tone: "neutral", detail: `${redacted ? `${REDACTED_NOTE} ` : ""}This receipt is unsigned, so nothing shows it was not changed after the run. ${HOW_TO_SIGN}` };
    case "valid":
      return { state, label: "Signature valid", tone: "ok", detail: `The receipt matches its signature and embedded public key: it was not changed after it was signed. ${SIGNATURE_SCOPE}`, ...withAlg };
    case "invalid":
      return { state, label: "Signature invalid", tone: "bad", detail: "The receipt does not match its signature: it was changed after it was signed, or the signature is damaged. Do not rely on it.", ...withAlg };
    case "unchecked":
      return { state, label: "Signed, not checked", tone: "warn", detail: `The receipt carries a signature that was not checked here. Check it with verifyReceipt(receipt). ${SIGNATURE_SCOPE}`, ...withAlg };
  }
}

function rawJsonOf(receipt: unknown): string {
  try {
    return JSON.stringify(receipt, null, 2) ?? "";
  } catch {
    return "";
  }
}

/**
 * The view of a receipt. `receipt` is whatever the caller has: a `TrustReceipt` from
 * `AgentResult.receipt` or `StreamCompleted.receipt`, a stored copy, or nothing.
 *
 * - `null` / `undefined` gives `state: "none"` (no receipt stored for the run).
 * - A value that is not an object with a string `verdict` gives `state: "unreadable"`.
 * - Anything else gives `state: "present"`; a damaged optional field is left out, never guessed.
 */
export function receiptViewOf(receipt: unknown, options: ReceiptViewOptions = {}): ReceiptView {
  if (receipt === null || receipt === undefined) {
    return {
      state: "none",
      title: "No receipt for this run",
      detail: str(options.noneReason) ?? "A receipt is kept when a run reaches its end. A run that is still going, is paused, broke before it finished, or was recorded before receipts were kept has none.",
    };
  }
  const r = record(receipt);
  const verdict = str(r?.["verdict"]);
  if (r === undefined || verdict === undefined) {
    return { state: "unreadable", title: "This receipt cannot be read", detail: "The stored value is not a receipt (it has no verdict)." };
  }
  const tools = toolsOf(r, options.invokedTools, options.invokedToolCalls);
  const callNames = options.invokedToolCalls?.map((c) => c.name ?? "") ?? [];
  const combinedTools = [...tools.used, ...(options.invokedTools ?? []), ...callNames];
  const metaToolOnly = isMetaToolOnlyRun(combinedTools);
  return {
    state: "present",
    verdict: verdictOf(r, verdict, metaToolOnly),
    rows: runRows(r),
    tools,
    deliverables: deliverablesOf(r),
    interventions: interventionsOf(r),
    effects: effectsOf(r),
    provenance: provenanceOf(r),
    signature: signatureOf(r, options.signature, options.redacted === true),
    footnote: RECEIPT_FOOTNOTE,
    rawJson: rawJsonOf(receipt),
  };
}

/** Why an answer carries a flag: `ungrounded` = no tool call in the run, `partially-grounded` = a recorded hole in the evidence trail of the run (the reason names it; the answer may still report that honestly), `verifier-did-not-pass` = the verifier rejected or escalated the answer. */
export type AnswerFlagKind = "ungrounded" | "partially-grounded" | "verifier-did-not-pass";

/** A short flag to draw on the answer itself, with the plain reason. */
export interface AnswerFlagView {
  readonly kind: AnswerFlagKind;
  /** `warn` for a hole or a verifier that did not pass, `neutral` for a run with no tool call. */
  readonly tone: "warn" | "neutral";
  /** Short label, for example "No tool call backs this answer". */
  readonly title: string;
  /** The plain reason, from fields the receipt already carries. */
  readonly reason: string;
}

/**
 * The flag an answer should wear, read from its receipt, or `undefined` when there is nothing to
 * flag. Pure, and reads only fields the receipt already has: it adds no check of its own, and
 * the receipt has no per-statement ledger, so it never says which statement failed.
 *
 * Flagged: an `ungrounded` run, a `partially-grounded` run with an evidence gap, and any run
 * whose verifier rejected or escalated the answer. Not flagged: `tool-grounded`, a clean
 * tool-backed run ({@link isCleanToolBackedReceipt}), a policy refusal (it is reported as a
 * refusal), `abstained` and `failed` (the run ending note already says so), a replayed answer
 * (no run produced it), and anything that is not a receipt.
 */
export function answerFlagOf(receipt: unknown): AnswerFlagView | undefined {
  const r = record(receipt);
  const verdict = str(r?.["verdict"]);
  if (r === undefined || verdict === undefined || r["replayed"] === true) return undefined;
  if (verdict === "abstained" || verdict === "failed" || isRefusedReceipt(r)) return undefined;
  const verifier = str(r["verifierVerdict"]);
  if (verifier === "reject" || verifier === "escalate") {
    return {
      kind: "verifier-did-not-pass",
      tone: "warn",
      title: "The verifier did not pass this answer",
      reason: "The verifier checked the answer and it did not pass. Open the receipt to see what the run did.",
    };
  }
  if (isCleanToolBackedReceipt(r)) return undefined;
  if (verdict === "ungrounded") {
    return {
      kind: "ungrounded",
      tone: "neutral",
      title: "No tool call backs this answer",
      reason: "The model answered from itself. If the answer reports tool output, no tool call in this run produced it.",
    };
  }
  if (verdict === "partially-grounded") {
    const missing = deliverablesOf(r).some((d) => !d.produced);
    // GH #648: an answer the terminal verifier confirmed honestly reports an
    // unresolved failed or empty tool result (without inventing values or
    // missing a declared deliverable) does not wear a blame flag.
    if (!missing && r["reportsToolGap"] === true) return undefined;
    const joined = gapReasonsOf(r).join("; ");
    const reason = `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
    // The title grades the run, not the answer: an answer that honestly reports an empty or failed result is flagged too.
    return { kind: "partially-grounded", tone: "warn", title: "The evidence trail of this run has a hole", reason };
  }
  return undefined;
}
