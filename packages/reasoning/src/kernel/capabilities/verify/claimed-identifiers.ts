/**
 * Verify capability: an answer that states an identifier no source of the run holds.
 *
 * QA R4 lane B: qwen3 reported success with a fabricated `messageId`
 * (`peer_1a2b3c4d5e6f7890`) and no tool call, then repeated it on the next chat
 * turn although the real call had returned `peer_8ce637ab97314e61`. An id is a
 * datum only a source can give: a tool result, the user's text, the system
 * prompt or the carried conversation. One the model typed out of nothing is an
 * unbacked claim, a sibling of claimed-actions.ts and claimed-tool-results.ts.
 *
 * Only generic identifier SHAPES count (never a product's id format): a
 * `prefix_hex` token (12+ hex), a UUID, a 16+ hex run with a digit and a letter
 * (a hash, a git sha), a 26-char ULID. A value is grounded when its text appears
 * in the grounding text (case-insensitive). Never counts: placeholders (few
 * distinct characters, or a digit/hex sequence), a sentence that negates or
 * offers an example, and a task that asks for generated or sample values.
 * Spike 2026-12-24 over 4,708 recorded runs: see seam-claimed-identifiers.test.ts.
 *
 * Pure, deterministic, no LLM.
 */
import { contentText, NOT_A_CLAIM, sentenceAt } from "@reactive-agents/core";
import type { ReasoningStep } from "../../../types/index.js";
import { extractCurrentTurn } from "../../contract/current-turn.js";
import type { KernelMessage } from "../../state/kernel-message.js";
import type { KernelInput, KernelState } from "../../state/kernel-state.js";
import { buildEvidenceCorpusFromSteps } from "./evidence-grounding.js";

/** Generic identifier shapes; the hex part of each is the evidence it is not a word. */
const SHAPES: readonly RegExp[] = [
  /\b[a-z][a-z0-9]{1,11}_([0-9a-f]{12,})\b/gi,
  /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi,
  /\b((?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{16,})\b/gi,
  /\b((?=[0-9A-Z]*\d)(?=[0-9A-Z]*[A-Z])[0-9A-HJKMNP-TV-Z]{26})\b/g,
];

/** A sentence prefix that offers the value as an example or a format, not as a fact. */
export const EXAMPLE_WORDING = /\b(?:e\.?g\.?|for (?:example|instance)|such as|looks? like|format|placeholder|sample|example|resembles?|something like)\b/i;

/** A task that asks the model to make values up ("generate a UUID", "mock data"): its ids are authored, not claimed. */
const GENERATIVE_ASK = /\b(?:generat\w*|make up|made[- ]up|invent\w*|random\w*|exampl\w*|sample\w*|mock\w*|dummy|placeholder\w*|fake|fixtures?|template|boilerplate|scaffold\w*|snippet)\b/i;

const SEQUENCE = "0123456789abcdef".repeat(3);
const REVERSED = [...SEQUENCE].reverse().join("");

/** True for a value that reads as a placeholder: few distinct characters, or a plain hex-digit sequence. */
function isPlaceholder(hex: string): boolean {
  const h = hex.replace(/-/g, "").toLowerCase();
  return new Set(h).size < 5 || SEQUENCE.includes(h) || REVERSED.includes(h);
}

/**
 * Extract all non-placeholder identifier-shaped values from `text` using the
 * canonical identifier shapes, deduplicated case-insensitively while preserving
 * first-seen casing and discovery order (GH #611).
 */
export function extractIdentifiers(text: string): readonly string[] {
  if (text.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const shape of SHAPES) {
    for (const m of text.matchAll(shape)) {
      const value = m[0];
      const key = value.toLowerCase();
      if (seen.has(key) || isPlaceholder(m[1] ?? value)) continue;
      seen.add(key);
      out.push(value);
    }
  }
  return out;
}

/**
 * Identifier-shaped values `answer` states as facts that `grounding` does not
 * contain. `task`: the run's task text; a task that asks for generated values
 * returns none.
 */
export function ungroundedIdentifiers(answer: string, grounding: string, task = ""): readonly string[] {
  if (answer.length === 0 || GENERATIVE_ASK.test(extractCurrentTurn(typeof task === "string" ? task : "").text)) return [];
  const haystack = grounding.toLowerCase();
  const out: string[] = [];
  for (const shape of SHAPES) {
    for (const m of answer.matchAll(shape)) {
      const value = m[0];
      const key = value.toLowerCase();
      if (out.includes(value) || haystack.includes(key) || isPlaceholder(m[1] ?? value)) continue;
      const { sentence, before } = sentenceAt(answer, m.index ?? 0);
      const end = (m.index ?? 0) - before.length + sentence.length;
      if (NOT_A_CLAIM.test(before) || EXAMPLE_WORDING.test(sentence) || answer[end] === "?") continue;
      out.push(value);
    }
  }
  return out;
}

/** What the run's sources hold, as text: the one corpus {@link ungroundedIdentifiers} reads. */
export interface IdentifierSources {
  readonly steps: readonly ReasoningStep[];
  readonly scratchpad?: ReadonlyMap<string, string>;
  readonly task: string;
  readonly systemPrompt?: string;
  readonly priorContext?: string;
  /**
   * Carried conversation (chat history): user and tool_result roles ground
   * directly; assistant turns with `groundedIds` ground only those ids (GH #611),
   * while legacy assistant turns without `groundedIds` keep existing behavior.
   */
  readonly initialMessages?: readonly KernelMessage[];
  /** The run's thread: only user and tool results ground, never the model's own earlier words. */
  readonly messages?: readonly KernelMessage[];
}

/** The grounding text of a run: its state and input read through {@link identifierGroundingText}. */
export const identifierGroundingOfRun = (
  state: Pick<KernelState, "steps" | "scratchpad" | "messages">,
  input: Pick<KernelInput, "task" | "systemPrompt" | "priorContext" | "initialMessages">,
): string =>
  identifierGroundingText({
    steps: state.steps,
    scratchpad: state.scratchpad,
    messages: state.messages,
    task: input.task,
    systemPrompt: input.systemPrompt,
    priorContext: input.priorContext,
    initialMessages: input.initialMessages,
  });

/** Tool observations (full stored results, never model-written scratchpad notes), the task, system prompt, carried context and conversation. */
export function identifierGroundingText(src: IdentifierSources): string {
  const carried = (src.initialMessages ?? []).map((m) =>
    m.role === "assistant" && m.groundedIds !== undefined
      ? m.groundedIds.join("\n")
      : contentText(m.content),
  );
  const thread = (src.messages ?? []).filter((m) => m.role !== "assistant").map((m) => contentText(m.content));
  return [
    buildEvidenceCorpusFromSteps(src.steps, src.scratchpad),
    src.task,
    src.systemPrompt ?? "",
    src.priorContext ?? "",
    ...carried,
    ...thread,
  ].join("\n");
}
