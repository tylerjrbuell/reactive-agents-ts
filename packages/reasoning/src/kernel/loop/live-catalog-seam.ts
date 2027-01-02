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
import { matchesAllowedTool } from "@reactive-agents/tools";
import {
  connectedMcpServerPatterns,
  expandAllowedWithConnectedMcp,
  liveToolCatalog,
  type LiveToolSource,
} from "../capabilities/act/live-tool-catalog.js";
import type { KernelContext, KernelInput } from "../state/kernel-state.js";

/** What the seam reads and rewrites: the pass scope's state and two input copies. */
interface CatalogScope {
  readonly state: { readonly toolsUsed: ReadonlySet<string> };
  currentInput: KernelInput;
  currentContext: KernelContext;
}

/** Append the policy-permitted live MCP tools the pass input's catalog snapshot lacks. */
export const refreshLiveCatalog = (
  t: CatalogScope,
  cfg: { readonly services: { readonly toolService: Option.Option<LiveToolSource> } },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const base = t.currentInput.allToolSchemas;
    if (base === undefined) return;
    if (!t.state.toolsUsed.has("load_mcp_server")) return;
    const toolService = Option.getOrUndefined(cfg.services.toolService);
    const connected = yield* connectedMcpServerPatterns(toolService);
    const forbidden = (t.currentInput.taskContract?.tools ?? [])
      .filter((x) => x.kind === "forbidden")
      .map((x) => x.name);
    const forbiddenSet = new Set(forbidden);
    const allowedNow = expandAllowedWithConnectedMcp(t.currentInput.allowedTools, connected);
    const live = yield* liveToolCatalog(base, toolService, {
      ...(t.currentInput.allowedTools !== undefined ? { allowedTools: t.currentInput.allowedTools } : {}),
      ...(forbidden.length > 0 ? { forbiddenTools: forbidden } : {}),
      connectedPatterns: connected,
    });
    const known = new Set(base.map((s) => s.name));
    const loaded = [...connected];
    const added = live.filter(
      (s) =>
        !known.has(s.name) &&
        !forbiddenSet.has(s.name) &&
        matchesAllowedTool(s.name, loaded) &&
        (allowedNow === undefined || allowedNow.length === 0 || matchesAllowedTool(s.name, allowedNow)),
    );
    if (added.length === 0) return;
    const allToolSchemas = [...base, ...added];
    t.currentInput = { ...t.currentInput, allToolSchemas };
    t.currentContext = { ...t.currentContext, input: { ...t.currentContext.input, allToolSchemas } };
  });
