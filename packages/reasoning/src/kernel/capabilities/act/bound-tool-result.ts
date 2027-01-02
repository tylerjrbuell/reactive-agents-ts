// File: src/kernel/capabilities/act/bound-tool-result.ts
//
// The one place a tool result is sized for the conversation. A result within
// the budget passes unchanged. A larger one is saved exactly in the run's obs
// directory and replaced by a notice. Nothing later rewrites either form.
import { Effect } from "effect";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import {
  RUN_SPILL_ROOT_DIR,
  RUN_SPILL_RUNS_DIR,
  isSafeSpillSegment,
  runSpillRelativePath,
  setScratchpadBounded,
  writeRunSpillFile,
} from "@reactive-agents/tools";
import { toolResultBudget } from "../../../assembly/capability.js";
import { resolveEffectiveNumCtx } from "../../../context/context-profile.js";
import type { KernelContext } from "../../state/kernel-state.js";
import { compressToolResult, oversizeNotice } from "../attend/tool-formatting.js";
import { isAlreadySizedRecallResponse } from "../attend/recall-read.js";
import { renderRecallHint } from "../../../assembly/ref-grammar.js";
import { delegationResultBudget, delegationResultForDisplay } from "./delegation-result.js";
import { oversizeStandIn } from "./shell-observation.js";

/** Scratchpad entries moved to disk (`setScratchpadBounded`); rides the observation step as a `spilled` context change. */
export type ScratchpadSpills = ReturnType<typeof setScratchpadBounded>["spilled"];

export interface BoundToolResult {
  /** What the conversation shows. */
  readonly content: string;
  /** Scratchpad key of the whole text; absent when `content` is all there is. */
  readonly storedKey?: string;
  readonly spilled: ScratchpadSpills;
}

/**
 * The kernel's sizing config for a call. `context.compression` carries a tier
 * default when the user set nothing, so the budget is resolved here from the
 * user's own setting. `recall` counts as callable when the run has it: the turn
 * after a result is saved offers it, which is when the notice is first read.
 */
export const resultSizingOf = ({ input, profile, compression }: Pick<KernelContext, "input" | "profile" | "compression">) => ({
  compression: {
    ...compression,
    budget: toolResultBudget(resolveEffectiveNumCtx(profile), input.resultCompression?.budget, input.harness),
  },
  readerToolNames: new Set([
    ...(input.availableToolSchemas ?? []).map((s) => s.name),
    ...((input.allToolSchemas ?? []).some((s) => s.name === "recall") ? ["recall"] : []),
  ]),
});

/**
 * The directory name a run's obs files go under: the run id, because keys
 * restart at 1 in each run while the turns of a chat share one session id.
 */
export const obsNamespace = (sessionId: string): Effect.Effect<string> =>
  Effect.map(currentRunContext, (run) => (run !== null && isSafeSpillSegment(run.runId) ? run.runId : sessionId));

/**
 * One section of an oversize read of already saved text, cut at a line end,
 * with the way to the next section. Saving it again would only mint another
 * notice, and the model would never see the text.
 */
function savedTextSection(raw: unknown, content: string, toolArgs: unknown, budget: number): string {
  const field = (from: unknown, name: string): unknown =>
    typeof from === "object" && from !== null ? Reflect.get(from, name) : undefined;
  const body = field(raw, "content");
  const text = typeof body === "string" ? body : content;
  const head = text.slice(0, budget);
  const key = field(toolArgs, "key");
  const end = head.lastIndexOf("\n");
  if (end > 0 && key === undefined) {
    const startLine = field(raw, "startLine");
    const first = typeof startLine === "number" ? startLine : 1;
    const next = first + head.slice(0, end).split("\n").length;
    return `${head.slice(0, end)}\n[Lines ${first}-${next - 1} shown, the most that fits. Continue at line ${next} (offset ${next}).]`;
  }
  const start = field(toolArgs, "start");
  const next = (typeof start === "number" ? start : 0) + head.length;
  const more = typeof key === "string" ? ` Continue with ${renderRecallHint(key, "segment", next)}.` : "";
  return `${head}\n[${head.length} of ${text.length} chars shown, the most that fits.${more}]`;
}

/** Size one tool result for the conversation (see the file header). Writes the scratchpad and the obs file, nothing else. */
export function boundToolResult(args: {
  /** The tool's raw return value; `content` is its text. */
  readonly raw: unknown;
  readonly content: string;
  readonly toolName: string;
  readonly toolArgs?: unknown;
  readonly budget: number;
  readonly windowTokens?: number;
  /** Absent (or `autoStore: false`) ⇒ nothing is saved, so an oversize result is cut in the middle. */
  readonly scratchpad?: Map<string, string>;
  readonly autoStore?: boolean;
  /** Run id the obs file is saved under. */
  readonly namespace: string;
  readonly fileRoot?: string;
  /** Tools the model can call; a notice names no other reader. */
  readonly tools?: ReadonlySet<string>;
}): BoundToolResult {
  const { raw, content, toolName, budget, scratchpad, namespace } = args;
  const shown = (text: string): BoundToolResult => ({ content: text, spilled: [] });

  const delegated = delegationResultForDisplay(raw, delegationResultBudget(budget, args.windowTokens));
  if (delegated !== undefined) return shown(delegated);
  if (toolName === "recall" && isAlreadySizedRecallResponse(content)) return shown(content);
  // Blank text stays as it is: a notice over it would hide that the tool returned nothing.
  const { stored } = compressToolResult(content, toolName, budget, undefined, scratchpad);
  if (stored === undefined || content.trim() === "") return shown(content);
  const readsSavedText =
    toolName === "recall" ||
    (JSON.stringify(args.toolArgs) ?? "").includes(`${RUN_SPILL_ROOT_DIR}/${RUN_SPILL_RUNS_DIR}/`);
  if (readsSavedText && (toolName === "recall" || toolName === "file-read")) {
    return shown(savedTextSection(raw, content, args.toolArgs, budget));
  }
  if (readsSavedText || scratchpad === undefined || args.autoStore === false) {
    return shown(oversizeStandIn(raw, content, undefined, budget));
  }

  const { key } = stored;
  // The scratchpad keeps the text itself while it is small, and moves a large one to the same file.
  const { spilled } = setScratchpadBounded(scratchpad, key, content, namespace, undefined, args.fileRoot);
  const path =
    spilled.length > 0
      ? runSpillRelativePath(namespace, key)
      : writeRunSpillFile(namespace, key, content, { baseDir: args.fileRoot })?.relPath;
  const notice = oversizeNotice({ text: content, toolName, key, path, tools: args.tools ?? new Set() });
  return { content: oversizeStandIn(raw, content, notice, budget), storedKey: key, spilled };
}
