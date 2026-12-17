/**
 * reason/context-attribution.ts — what one think request was made of
 * (context economy system map §8).
 *
 * The kernel is the only producer that knows which bytes of a request are
 * persona, guidance or tool results, so it fills `traceContext.context` on its
 * think calls; the observable-LLM wrapper copies it onto `llm-exchange`.
 * Three facts per call:
 *
 * - `callId`: one id per request (a retry in the same turn gets its own), the
 *   join key for `llmCallId` on tool-call and signal-rendered events.
 * - `toolSchemas`: per-tool wire sizes, plus the full bodies only when the
 *   ordered-body hash differs from the previous think request of the run
 *   (`state.meta.lastToolSchemaHash`), so a stable surface is recorded once.
 * - `context`: per-section sizes (chars exact, tokens estimated and labelled
 *   so) and the items the window lost since the previous request, each
 *   reported once per run.
 *
 * Pure apart from id allocation. No conversation text is copied into the
 * record; the harness-written tail is the one exception (`harnessTail`).
 */
import { Effect } from "effect";
import {
  estimateTokenCount,
  messageContentToString,
  type LLMMessage,
  type TokenizerFamily,
} from "@reactive-agents/llm-provider";
import type {
  ContextAttribution,
  ContextItemChange,
  ContextSectionKind,
  ContextSectionSize,
  ToolSchemaManifest,
} from "@reactive-agents/core";
import type { AssemblyTrace, ContextPartTrace } from "../../../assembly/trace.js";
import type { ReasoningStep } from "../../../types/index.js";
import { transitionState, type KernelState } from "../../state/kernel-state.js";
import { hashToolSchemaBodies } from "../../utils/prefix-hash.js";
import { wireEntryTokens, type WireTool } from "./wire-parameter-schema.js";

// Interface merging keeps kernel-state.ts (LOC-pinned) untouched.
declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /** `callId` of the latest think request; act stamps it as `llmCallId` on the tool calls that request produced. */
    readonly llmCallId?: string;
    /** Ordered-body hash of the tool schemas the previous think request shipped. */
    readonly lastToolSchemaHash?: string;
    /** `change:ref` keys already reported on an exchange (each change is reported once per run). */
    readonly contextChangesReported?: readonly string[];
    /** `state.steps.length` when think last collected spills. */
    readonly contextChangeStepMark?: number;
  }
}

export { newLlmCallId } from "../../utils/exchange-attribution.js";

/**
 * Most chars of the harness tail recorded as `harnessTail`. Over the cap the
 * END is kept, because the resource meter is the tail's last line.
 */
export const HARNESS_TAIL_CAP = 4_000;

/** `estimateTokenCount` adds this per message for role framing; a section is not a message. */
const MESSAGE_FRAMING_TOKENS = 4;

/** Estimated tokens of one section's text (the shared estimator, framing excluded). */
function sectionTokens(text: string, family: TokenizerFamily | undefined): number {
  if (text.length === 0) return 0;
  return Math.max(0, Effect.runSync(estimateTokenCount([{ role: "user", content: text }], family)) - MESSAGE_FRAMING_TOKENS);
}

/**
 * The manifest of the tool schemas one request shipped. `wireChars` is the
 * JSON length of the entry the kernel hands the provider; tokens come from the
 * one per-tool cost function (`wireEntryTokens`). Bodies ride only when the
 * hash differs from `previousHash`.
 */
export function buildToolSchemaManifest(
  wireTools: readonly WireTool[],
  previousHash: string | undefined,
  family?: TokenizerFamily,
): ToolSchemaManifest {
  const hash = hashToolSchemaBodies(wireTools);
  return {
    hash,
    tools: wireTools.map((t) => ({
      name: t.name,
      wireChars: JSON.stringify(t).length,
      tokens: wireEntryTokens(t, family),
      tokenSource: "estimate" as const,
    })),
    ...(hash !== previousHash ? { bodies: wireTools.map((t) => ({ name: t.name, schema: t })) } : {}),
  };
}

/** What think hands the gateway preflight to attribute one request. */
export interface ThinkAttribution {
  /** System-prompt parts in render order (assembly parts, then think's own). */
  readonly systemParts: readonly ContextPartTrace[];
  /** The standing-frame text the assembly appended inside the message tail. Empty when none. */
  readonly standingFrame: string;
  /** The guidance text sent as the trailing user message. Null when none. */
  readonly guidanceText: string | null;
  /** Items the window lost since the previous think request. */
  readonly changes: readonly ContextItemChange[];
}

/** Think's own system-prompt parts, labelled. Empty texts are skipped. */
export function thinkSystemParts(
  trace: AssemblyTrace,
  extra: { readonly driver: string; readonly rationale: string; readonly toolIndex: string; readonly checklist?: string; readonly parallelHint?: string },
): readonly ContextPartTrace[] {
  const own: ContextPartTrace[] = [
    { section: "other", text: extra.driver },
    { section: "other", text: extra.rationale },
    { section: "tool-index", text: extra.toolIndex },
    { section: "other", text: extra.checklist ?? "" },
    { section: "other", text: extra.parallelHint ?? "" },
  ];
  const assembled = (trace.contextParts ?? []).filter((p) => p.section !== "standing-frame");
  return [...assembled, ...own].filter((p) => p.text.length > 0);
}

/** The standing-frame text of a projection ("" when the tail rendered none). */
export function standingFrameText(trace: AssemblyTrace): string {
  return (trace.contextParts ?? []).filter((p) => p.section === "standing-frame").map((p) => p.text).join("\n");
}

const hasToolResultBlock = (m: LLMMessage): boolean =>
  Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result");

/**
 * Per-section sizes of one request: the system parts, then the wire messages
 * grouped by kind (first user message = task, tool results, the rest history;
 * the trailing guidance message and the standing frame inside the tail are
 * their own sections). Chars are exact; tokens are estimates.
 */
export function buildContextAttribution(
  a: ThinkAttribution,
  wireMessages: readonly LLMMessage[],
  family?: TokenizerFamily,
): ContextAttribution {
  const sized = (section: ContextSectionKind, chars: number, tokens: number, items?: number): ContextSectionSize => ({
    section,
    chars,
    tokens,
    tokenSource: "estimate",
    ...(items !== undefined ? { items } : {}),
  });
  const sections: ContextSectionSize[] = a.systemParts.map((p) =>
    sized(p.section, p.text.length, sectionTokens(p.text, family), p.items),
  );

  const groups = new Map<ContextSectionKind, { chars: number; tokens: number; items: number }>();
  const add = (kind: ContextSectionKind, text: string): void => {
    const g = groups.get(kind) ?? { chars: 0, tokens: 0, items: 0 };
    groups.set(kind, { chars: g.chars + text.length, tokens: g.tokens + sectionTokens(text, family), items: g.items + 1 });
  };
  const firstUser = wireMessages.findIndex((m) => m.role === "user" && !hasToolResultBlock(m));
  const last = wireMessages.length - 1;
  // Search from the end: the tail stage appends the frame to the last conversation message.
  let frameAt = -1;
  for (let i = last; i >= 0 && a.standingFrame.length > 0; i--) {
    if (messageContentToString(wireMessages[i]!.content).includes(a.standingFrame)) {
      frameAt = i;
      break;
    }
  }
  wireMessages.forEach((m, i) => {
    let text = messageContentToString(m.content);
    if (i === last && a.guidanceText !== null && m.role === "user" && text.endsWith(a.guidanceText)) {
      add("guidance", a.guidanceText);
      // Folded into the labelled request tail (guidance-channel.ts joinRequestTail): the rest is that message.
      if (text === a.guidanceText) return;
      text = text.slice(0, text.length - a.guidanceText.length);
    }
    if (i === frameAt) text = text.replace(a.standingFrame, "");
    if (m.role === "tool" || hasToolResultBlock(m)) add("tool-results", text);
    else if (i === firstUser) add("task", text);
    else add("history", text);
  });
  if (frameAt >= 0) add("standing-frame", a.standingFrame);
  for (const kind of ["task", "history", "tool-results", "standing-frame", "guidance"] as const) {
    const g = groups.get(kind);
    if (g) sections.push(sized(kind, g.chars, g.tokens, g.items));
  }
  return {
    sections,
    ...(a.changes.length > 0 ? { changes: a.changes } : {}),
    ...(a.standingFrame.length > 0 ? { harnessTail: a.standingFrame.slice(-HARNESS_TAIL_CAP) } : {}),
  };
}

/** Changes visible in this projection and in the steps since the last think. */
function observedChanges(trace: AssemblyTrace, newSteps: readonly ReasoningStep[]): ContextItemChange[] {
  const out: ContextItemChange[] = [];
  for (const ref of trace.compaction?.droppedRefs ?? []) {
    out.push({ change: "compacted", section: "tool-results", ref });
  }
  for (const m of trace.messages) {
    if (m.ref === undefined || (m.projection !== "preview+ref" && m.projection !== "cleared")) continue;
    out.push({
      change: m.projection === "preview+ref" ? "compressed" : "compacted",
      section: "tool-results",
      ref: m.ref,
      ...(m.tool !== undefined ? { tool: m.tool } : {}),
      ...(m.rawChars !== undefined ? { charsBefore: m.rawChars } : {}),
      charsAfter: m.chars,
    });
  }
  newSteps.forEach((s, i) => {
    const prev = newSteps[i - 1];
    const tool = prev?.type === "action" ? prev.metadata?.toolUsed : undefined;
    for (const sp of s.metadata?.spilled ?? []) {
      out.push({ change: "spilled", section: "tool-results", ref: sp.key, ...(tool !== undefined ? { tool } : {}), charsBefore: sp.chars });
    }
  });
  return out;
}

/**
 * The context changes to report on this think request: those not reported
 * earlier in the run. Advances the run's reported set and spill step mark.
 */
export function takeContextChanges(
  state: KernelState,
  trace: AssemblyTrace,
): { readonly state: KernelState; readonly changes: readonly ContextItemChange[] } {
  const mark = state.meta.contextChangeStepMark ?? 0;
  const reported = new Set(state.meta.contextChangesReported ?? []);
  const changes = observedChanges(trace, state.steps.slice(mark <= state.steps.length ? mark : 0)).filter((c) => {
    const key = `${c.change}:${c.ref ?? ""}`;
    if (reported.has(key)) return false;
    reported.add(key);
    return true;
  });
  const next = transitionState(state, {
    meta: { ...state.meta, contextChangesReported: [...reported], contextChangeStepMark: state.steps.length },
  });
  return { state: next, changes };
}
