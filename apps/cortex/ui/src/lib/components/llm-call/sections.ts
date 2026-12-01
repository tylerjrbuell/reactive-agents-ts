// apps/cortex/ui/src/lib/components/llm-call/sections.ts
import type { Component } from "svelte";
import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";
import type { SectionId } from "$lib/llm-call-sections.js";
import ResponseSection from "./ResponseSection.svelte";
import ToolsSection from "./ToolsSection.svelte";
import AllocationSection from "./AllocationSection.svelte";
import SignalsSection from "./SignalsSection.svelte";
import PromptSection from "./PromptSection.svelte";
import MessagesSection from "./MessagesSection.svelte";
import ExecutedSection from "./ExecutedSection.svelte";
import ContextSection from "./ContextSection.svelte";

/** Props every inspector section component takes. */
export interface SectionProps {
  readonly call: CallInspection;
  readonly diff: CallDiff | null;
  /** The model's context window in tokens, when the host knows it. */
  readonly window?: number | undefined;
}

/**
 * The component for each registry id (`lib/llm-call-sections.ts`). Exhaustive on
 * purpose: adding a `SectionId` without a component here fails the type check.
 */
export const SECTION_COMPONENTS: Record<SectionId, Component<SectionProps>> = {
  response: ResponseSection,
  tools: ToolsSection,
  allocation: AllocationSection,
  signals: SignalsSection,
  context: ContextSection,
  prompt: PromptSection,
  messages: MessagesSection,
  executed: ExecutedSection,
};
