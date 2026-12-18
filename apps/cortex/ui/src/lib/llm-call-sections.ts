// apps/cortex/ui/src/lib/llm-call-sections.ts
/**
 * Section registry of the LLM call inspector. Each entry says WHEN a section
 * shows (`applies`) and what its collapsed header says (`summary`); the shell
 * renders the applicable ones in order. Adding a section (cost by purpose,
 * entropy) is one entry here plus one component mapped in
 * `components/llm-call/sections.ts`, whose exhaustive `Record<SectionId, …>`
 * makes the compiler demand the component. Pure: no Svelte.
 */
import type { CallDiff, CallInspection } from "./llm-call-inspection.js";
import { attributeContext } from "./context-attribution.js";
import { formatContextTokens as formatTokens, formatShare } from "@reactive-agents/ui-core";

/** Every section id the inspector knows. Extend this union and the registry together. */
export type SectionId = "response" | "tools" | "allocation" | "signals" | "context" | "prompt" | "messages" | "executed";

/** One inspector section. */
export interface InspectorSection {
  readonly id: SectionId;
  readonly title: string;
  /** Open when the inspector first shows the call. */
  readonly defaultOpen: boolean;
  /** `false` hides the section for this call. */
  readonly applies: (call: CallInspection) => boolean;
  /** One short line for the collapsed header. */
  readonly summary: (call: CallInspection, diff: CallDiff | null) => string;
}

const NOT_RECORDED = "not recorded";
const count = (n: number, one: string, many: string = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The registry, in display order: the highest-leverage evidence first. */
export const INSPECTOR_SECTIONS: readonly InspectorSection[] = [
  {
    id: "response",
    title: "Response",
    defaultOpen: true,
    applies: () => true,
    summary: (c) => {
      if (!c.response) return NOT_RECORDED;
      if (c.response.error) return `failed: ${c.response.error.class}`;
      const calls = c.response.toolCalls.length;
      return calls > 0 ? `asked for ${count(calls, "tool")}` : c.response.content ? "text answer" : "empty";
    },
  },
  {
    id: "tools",
    title: "Tools the model could call",
    defaultOpen: true,
    applies: () => true,
    summary: (c, d) => {
      if (!c.toolSchemaNames) return NOT_RECORDED;
      const delta = d && (d.toolsAdded.length > 0 || d.toolsRemoved.length > 0) ? `, +${d.toolsAdded.length} / -${d.toolsRemoved.length} since last call` : "";
      return `${count(c.toolSchemaNames.length, "tool")}${delta}`;
    },
  },
  {
    id: "allocation",
    title: "Tool schema allocation",
    defaultOpen: true,
    applies: (c) => c.toolSurface?.allocation !== undefined,
    summary: (c) => {
      const a = c.toolSurface?.allocation;
      if (!a) return NOT_RECORDED;
      const spend = a.budget === undefined ? `${formatTokens(a.spent)} tokens` : `${formatTokens(a.spent)} / ${formatTokens(a.budget)} tokens`;
      return `${spend}${a.overrun > 0 ? `, over by ${a.overrun.toLocaleString()}` : ""}: ${a.counts.full} full, ${a.counts.compact} compact, ${a.counts.index} index`;
    },
  },
  {
    id: "signals",
    title: "Harness signals",
    defaultOpen: true,
    applies: (c) => c.signals.length > 0,
    summary: (c) => count(c.signals.length, "signal"),
  },
  {
    id: "context",
    title: "Context window",
    defaultOpen: false,
    applies: () => true,
    summary: (c) => {
      const a = attributeContext(c);
      if (!a.top) return NOT_RECORDED;
      return `${formatTokens(a.total)} tokens${a.estimated ? " (estimated)" : ""}, mostly ${a.top.label.toLowerCase()} ${formatShare(a.top.share)}`;
    },
  },
  {
    id: "prompt",
    title: "System prompt",
    defaultOpen: false,
    applies: () => true,
    summary: (c, d) => {
      if (c.systemPrompt === undefined) return NOT_RECORDED;
      const state = d?.systemPrompt.status === "changed" ? "changed since last call" : d?.systemPrompt.status === "unchanged" ? "unchanged" : "";
      return `${c.systemPrompt.length.toLocaleString()} chars${state ? `, ${state}` : ""}`;
    },
  },
  {
    id: "messages",
    title: "Message thread",
    defaultOpen: false,
    applies: () => true,
    summary: (c) => (c.messages ? count(c.messages.length, "message") : NOT_RECORDED),
  },
  {
    id: "executed",
    title: "Tools it ran",
    defaultOpen: false,
    applies: (c) => c.toolRuns.length > 0,
    summary: (c) => {
      const failed = c.toolRuns.filter((r) => r.ok === false && r.replaced === undefined).length;
      const replaced = c.toolRuns.filter((r) => r.replaced !== undefined).length;
      return `${count(c.toolRuns.length, "call")}${failed > 0 ? `, ${failed} failed` : ""}${replaced > 0 ? `, ${replaced} replaced` : ""}`;
    },
  },
];

/** The registry entries (any shape with `applies`) that show for this call, order kept. */
export function applicableSections<S extends { readonly applies: (call: CallInspection) => boolean }>(registry: readonly S[], call: CallInspection): S[] {
  return registry.filter((s) => s.applies(call));
}

/** A section's collapsed-header line; never throws on a partial call. */
export function sectionSummary(section: InspectorSection, call: CallInspection, diff: CallDiff | null): string {
  try {
    return section.summary(call, diff);
  } catch {
    return NOT_RECORDED;
  }
}
