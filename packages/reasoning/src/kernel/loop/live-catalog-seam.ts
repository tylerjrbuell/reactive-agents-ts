/**
 * live-catalog-seam.ts — one pass-start refresh of the run's tool catalog.
 *
 * A pass input's `allToolSchemas` is frozen when the pass starts, but an MCP
 * server can hydrate mid-run (`load_mcp_server`). Every reader that asks "is
 * this a real tool?" off that snapshot — resolving the model's call, the
 * refusal and abstention checks, the exit gate's claim check — then treats a
 * just-loaded tool as unknown (QA R4 lane C: `Tool call used unavailable
 * name(s): qaecho/echo_stamp` right after a successful load).
 *
 * The seam appends the live MCP tools the snapshot lacks, through the one
 * accessor ({@link liveToolCatalog}), to both `t.currentInput` and
 * `t.currentContext.input`, so every reader sees one catalog. It only ADDS
 * names; permission stays with the allow-list, deny-list and approval gate. A
 * run with no catalog snapshot (direct kernel use) and a run whose tools did
 * not change return at the first line: the input is untouched.
 */
import { Effect, Option } from "effect";
import { loadedMcpPatterns, matchesAllowedTool } from "../capabilities/act/allowed-tools-match.js";
import type { ReasoningStep } from "../../types/index.js";
import { liveToolCatalog, type LiveToolSource } from "../capabilities/act/live-tool-catalog.js";
import type { KernelContext, KernelInput } from "../state/kernel-state.js";

/** What the seam reads and rewrites: the pass scope's two input copies. */
interface CatalogScope {
  readonly state: { readonly steps: readonly ReasoningStep[] };
  currentInput: KernelInput;
  currentContext: KernelContext;
}

/** Append the live MCP tools the pass input's catalog snapshot lacks. */
export const refreshLiveCatalog = (
  t: CatalogScope,
  cfg: { readonly services: { readonly toolService: Option.Option<LiveToolSource> } },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const base = t.currentInput.allToolSchemas;
    if (base === undefined) return;
    const live = yield* liveToolCatalog(base, Option.getOrUndefined(cfg.services.toolService));
    const known = new Set(base.map((s) => s.name));
    // Only servers this run loaded: a registered-but-unexposed tool must not join the catalog.
    const loaded = [...loadedMcpPatterns(t.state.steps)];
    const added = live.filter((s) => !known.has(s.name) && matchesAllowedTool(s.name, loaded));
    if (added.length === 0) return;
    const allToolSchemas = [...base, ...added];
    t.currentInput = { ...t.currentInput, allToolSchemas };
    t.currentContext = { ...t.currentContext, input: { ...t.currentContext.input, allToolSchemas } };
  });
