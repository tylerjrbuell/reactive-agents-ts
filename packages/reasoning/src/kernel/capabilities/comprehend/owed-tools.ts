/**
 * Comprehend capability: the owed-tool set. The tools a requested change owes
 * the run: the write tool the request names and its server's lookup tools
 * (comprehend/requested-write.ts).
 *
 * One set, three readers (2026-12-02 small-model report, D1):
 *   - the exit gate's open work (`kernel/loop/open-work.ts`) keeps the change
 *     open until the named write succeeds;
 *   - the tool surface (`kernel/capabilities/reason/tool-surface.ts`) ships
 *     every owed tool, at least compact, in every disclosure mode;
 *   - `discover-tools` lists the owed tools first in its task-relevant list
 *     (`kernel/capabilities/act/tool-capabilities.ts`).
 * Before this, the gate demanded `notion/notion-create-pages` under strict
 * `discover` disclosure while the surface never shipped it (C1: gemma4:e4b
 * 4/6, gemini-3.1-flash-lite 3/3 refused runs). The gate and the surface now
 * agree because they read the same rule.
 *
 * Pure, deterministic, no LLM.
 */
import { isActionTool, requestedChange } from "@reactive-agents/core";
import type { KernelInput } from "../../state/kernel-state.js";
import { resolveCurrentTurn } from "../../contract/current-turn.js";
import { isStepScope } from "../../contract/delivery-scope.js";
import { lookupTools, requestedWriteTools } from "./requested-write.js";

type ToolSchemaOf = NonNullable<KernelInput["availableToolSchemas"]>[number];

/** The KernelInput fields the owed-tool rule reads. */
export type OwedToolsInput = Pick<KernelInput, "task" | "currentTurnText" | "allToolSchemas" | "availableToolSchemas" | "deliveryScope">;

/** What a requested change owes. */
export interface OwedTools {
  /** Core's `requestedChange` text for the current turn, when the turn asks for a change. */
  readonly change?: string;
  /** Names of the run's action tools not declared read-only (the tools a change could be made with). */
  readonly mutating: readonly string[];
  /** The write tools the request names (verb group + object word). */
  readonly writes: readonly ToolSchemaOf[];
  /** The general read tools of the writes' servers (`notion-search`, `notion-fetch`). */
  readonly lookups: readonly ToolSchemaOf[];
}

const declaredRead = (t: ToolSchemaOf): boolean => t.effect === "read" || t.mutatesExternalState === false;

/** The owed-tool rule over the run's whole tool catalog. Pure. */
export function owedTools(input: OwedToolsInput): OwedTools {
  if (isStepScope(input)) return { mutating: [], writes: [], lookups: [] };
  const schemas = input.allToolSchemas ?? input.availableToolSchemas ?? [];
  const mutating = schemas.filter((t) => isActionTool(t.name) && !declaredRead(t)).map((t) => t.name);
  const change = mutating.length > 0 ? requestedChange(resolveCurrentTurn(input.task, input.currentTurnText).text, mutating) : undefined;
  if (change === undefined) return { mutating, writes: [], lookups: [] };
  const writes = requestedWriteTools(change, schemas.filter((t) => mutating.includes(t.name)));
  return { change, mutating, writes, lookups: writes.length > 0 ? lookupTools(writes, schemas) : [] };
}

/** The owed tool names, writes first then lookups. */
export const owedToolNames = (owed: OwedTools): readonly string[] =>
  [...new Set([...owed.writes, ...owed.lookups].map((t) => t.name))];
