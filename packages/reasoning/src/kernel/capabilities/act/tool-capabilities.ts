import { Effect, Option, Ref } from "effect";
import type { TaskContract } from "@reactive-agents/core";
import {
  ToolService,
  briefTool,
  pulseTool,
  todoTool,
  activateSkillTool,
  recallTool,
  makeRecallHandler,
  type RecallConfig,
  relateTool,
  makeRelateHandler,
  findTool,
  makeFindHandler,
  checkpointTool,
  makeCheckpointHandler,
  discoverToolsTool,
  makeDiscoverToolsHandler,
  currentDiscoveredToolsStore,
  webSearchHandler,
} from "@reactive-agents/tools";
import type { KernelMetaToolsConfig } from "../../../types/kernel-meta-tools.js";
import { filterToolsByRelevance, type ToolSchema } from "../attend/tool-formatting.js";
import { connectedMcpServerPatterns, liveToolCatalog } from "./live-tool-catalog.js";
import { META_TOOLS } from "../../state/kernel-constants.js";
import { hasActivatableSkills, type SkillsContext } from "../../state/skills-context.js";
import { emitErrorSwallowed, errorTag, AgentMemory } from "@reactive-agents/core";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import { resolveHarnessConfig, resolveToolSchemaBudget, type ResolvedHarness } from "../../../harness-config.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import { toolsNamedInTask } from "../reason/named-tools.js";
import { isMcpTool } from "../reason/tool-schema-allocator.js";

type ToolCapabilitySnapshot = {
  readonly availableToolSchemas: readonly ToolSchema[];
  readonly allToolSchemas: readonly ToolSchema[];
};

function toToolSchema(definition: Pick<ToolSchema, "name" | "description" | "parameters">): ToolSchema {
  return {
    name: definition.name,
    description: definition.description,
    // Parameters pass through whole (no field picks), so `enum`, `items`,
    // `semantic`, ... reach the wire and the healing pipeline.
    parameters: definition.parameters,
    // Every caller of this helper appends a schema ONLY when the caller
    // explicitly opted in (`input.metaTools?.brief` etc.) — these are
    // genuinely user-configured, model-callable tools, not harness-internal
    // protocol tools. Without this, P2's native-FC wire filter
    // (think.ts:746, `ts.scope !== "harness" && !META_TOOL_SET.has(ts.name)`)
    // strips them unconditionally because `META_TOOLS` (kernel-constants.ts)
    // lists brief/pulse/todo/find/recall/checkpoint alongside the TRUE
    // protocol-only tools (final-answer, discover-tools) it was meant to
    // catch — silently dropping an explicitly-configured tool from the wire
    // regardless of `.withMetaTools()`.
    scope: "domain",
  };
}

function dedupeToolSchemas(schemas: readonly ToolSchema[]): readonly ToolSchema[] {
  const deduped = new Map<string, ToolSchema>();
  for (const schema of schemas) {
    deduped.set(schema.name, schema);
  }
  return [...deduped.values()];
}

/**
 * Task-relevant tool names for `discover-tools`, from the kernel's one
 * relevance scorer (`filterToolsByRelevance`) over the permitted catalog
 * minus META tools. Computed once, on the first discover-tools call.
 */
export function taskRelevantToolNames(
  task: string | undefined,
  catalog: readonly ToolSchema[],
): () => readonly string[] {
  let memo: readonly string[] | undefined;
  return () => {
    if (memo === undefined) {
      if (!task || task.trim() === "") memo = [];
      else {
        const domain = catalog.filter((ts) => !META_TOOLS.has(ts.name));
        const ranked = filterToolsByRelevance(task, domain).primary.map((ts) => ts.name);
        memo = [...new Set([...toolsNamedInTask(task, domain), ...ranked])];
      }
    }
    return memo;
  };
}

export const resolveExecutableToolCapabilities = (input: {
  readonly availableToolSchemas?: readonly ToolSchema[];
  readonly allToolSchemas?: readonly ToolSchema[];
  readonly metaTools?: KernelMetaToolsConfig;
  /** Resolved harness config for this pass (`KernelInput.harness`, Task 3). */
  readonly harness?: ResolvedHarness;
  /** The run's task text; seeds discover-tools' task-relevant appendix. */
  readonly task?: string;
  /** The run's skills; `activate-skill` is offered when it holds any. */
  readonly skillsContext?: SkillsContext;
  /** Optional allow-list policy for live MCP catalog admission in discover-tools. */
  readonly allowedTools?: readonly string[];
  /** Optional task contract carrying forbidden tools. */
  readonly taskContract?: TaskContract;
}): Effect.Effect<ToolCapabilitySnapshot, never> =>
  Effect.gen(function* () {
    const h = input.harness ?? resolveHarnessConfig();
    const available = [...(input.availableToolSchemas ?? [])];
    const all = [...(input.allToolSchemas ?? input.availableToolSchemas ?? [])];

    // Meta tools offered this run, in append order (discover-tools' catalog).
    const offeredMeta: ToolSchema[] = [];
    const append = (schema: ToolSchema): void => {
      available.push(schema);
      all.push(schema);
      offeredMeta.push(schema);
    };

    if (input.metaTools?.brief) append(toToolSchema(briefTool));
    if (input.metaTools?.pulse) append(toToolSchema(pulseTool));
    if (input.metaTools?.todo) append(toToolSchema(todoTool));
    // Skills spec step 4: offered only when the run has skills to load, so a
    // run without skills keeps a byte-identical tool array. Appended once at
    // run start with a static schema: activation never changes the array.
    if (hasActivatableSkills(input.skillsContext)) append(toToolSchema(activateSkillTool));

    const toolServiceOpt = yield* Effect.serviceOption(ToolService);
    if (toolServiceOpt._tag === "Some") {
      const toolService = toolServiceOpt.value;

      // Reset the discovered set ONLY outside a run scope. Inside a run the
      // set is already run-scoped (tools `runToolStoresSlot`: fresh per root
      // run, reset for sub-agents), and this resolver runs on every strategy
      // entry: clearing it there erased tools discovered earlier in the same
      // run on hook follow-up passes, reflexion sub-passes and strategy
      // re-entry, and dropped a set seeded at run start (2026-12-01).
      // Outside any run scope (direct kernel use, tests) readers share the
      // slot's process fallback, so the reset still keeps a PRIOR un-scoped
      // run's discoveries from widening tool-surface.ts's visibility floor.
      // It stays independent of `h.toolDiscovery` (fixed 2026-08-19):
      // `discovered` is consumed by tool-surface.ts and the tool-index
      // whether or not discover-tools is registered.
      if ((yield* currentRunContext) === null) {
        yield* Ref.set(yield* currentDiscoveredToolsStore, new Set<string>());
      }

      // Stateful meta-tool handlers below are registered WITHOUT a captured
      // store: each invocation resolves the current run's store from the
      // `runToolStoresSlot` run slot, so isolation comes from the run scope.
      if (input.metaTools?.recall) {
        const recallConfig: RecallConfig = {
          ...input.metaTools.recallConfig,
          knownToolNames: () => [...new Set(all.map((s) => s.name))],
        };
        yield* toolService
          .register(recallTool, makeRecallHandler(undefined, recallConfig))
          .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/act/tool-capabilities.ts:79", tag: errorTag(err) })));
        append(toToolSchema(recallTool));
      }

      // Resolved once, shared by `relate` (getRelated/link) and `find`
      // (search) below — all are optional AgentMemory port methods, only
      // present when a graph/search-capable memory adapter (e.g.
      // `.withMemory()`'s Zettelkasten-backed one) is actually wired.
      const agentMemoryOpt = yield* Effect.serviceOption(AgentMemory);

      // `relate` — only registered when BOTH the caller opted in AND a
      // memory adapter implementing `getRelated` is actually present.
      // Requesting it with no such adapter is silently a no-op (matches
      // find's webFallback precedent) — not an error, since the caller may
      // share a builder config across agents where memory is optional.
      // `link` (mode "link", writing a relationship) is independently
      // optional — passed through when present, undefined otherwise, so
      // `relate`'s own handler decides how to respond to a link request
      // an adapter doesn't support.
      if (input.metaTools?.relate) {
        if (agentMemoryOpt._tag === "Some" && agentMemoryOpt.value.getRelated) {
          const getRelated = agentMemoryOpt.value.getRelated;
          const link = agentMemoryOpt.value.link;
          yield* toolService
            .register(relateTool, makeRelateHandler({ getRelated, link }))
            .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/act/tool-capabilities.ts:relate", tag: errorTag(err) })));
          append(toToolSchema(relateTool));
        }
      }

      if (input.metaTools?.find) {
        const searchMemory =
          agentMemoryOpt._tag === "Some" && agentMemoryOpt.value.search
            ? agentMemoryOpt.value.search
            : undefined;
        // No `ragStore` passed: find resolves the run's document store from
        // `documentStoreSlot` run slot at call time (bound per agent by the
        // run scope), so documents stay per agent by default. An
        // explicit store here would win and pin every agent to one store.
        yield* toolService
          .register(
            findTool,
            makeFindHandler({
              webSearchHandler,
              searchMemory,
              config: { ...input.metaTools.findConfig },
            }),
          )
          .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/act/tool-capabilities.ts:94", tag: errorTag(err) })));
        append(toToolSchema(findTool));
      }

      if (input.metaTools?.checkpoint) {
        yield* toolService
          .register(checkpointTool, makeCheckpointHandler())
          .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/act/tool-capabilities.ts:101", tag: errorTag(err) })));
        append(toToolSchema(checkpointTool));
      }

      // Lazy-tool-disclosure escape hatch. When MCP tools are pruned from the
      // visible schema (only MCP tools ever are), `discover-tools` lets the
      // model surface one it needs at runtime. Schemas already carry
      // name/description/parameters — pass them straight through.
      // Default-on as of 2026-04-26 (curator empirical validation —
      // wiki/Research/Harness-Reports/bare-vs-harness-curation-2026-04-26.md). Opt out via
      // RA_LAZY_TOOLS=0 for backward compatibility while downstream agents
      // adapt.
      const envelope = Option.getOrUndefined(yield* Effect.serviceOption(RunEnvelope));
      // Registered when a tool could be hidden at some point of the run: an MCP
      // tool is present or can load mid-run, or the caller narrowed the offered
      // set (`focusedTools`). Each turn's surface decides whether it is offered
      // (tool-surface.ts `META_OFFER_PRECONDITIONS`).
      const canHideTools =
        (envelope?.rails.availableLazyServers?.().length ?? 0) > 0 ||
        (input.allToolSchemas?.length ?? 0) > (input.availableToolSchemas?.length ?? 0) ||
        (input.allToolSchemas ?? []).some(isMcpTool) ||
        (yield* connectedMcpServerPatterns(toolService)).size > 0;
      if (h.toolDiscovery && (!h.toolIndex || canHideTools)) {
        // The catalog is the run's permitted tools PLUS the meta tools offered
        // above (recall, find, ...), so a query naming one ranks it instead of
        // scoring no match and dumping the catalog (Cortex run
        // 01M8SV7GWQ4QESSHQEZNEFJ3TN: `{query:"recall"}`). Snapshot taken
        // before discover-tools appends itself. Meta tools stay visible as the
        // meta floor (tool-surface.ts) whether or not they are marked
        // discovered; the task-relevance scorer still excludes them.
        const catalog = dedupeToolSchemas([...(input.allToolSchemas ?? []), ...offeredMeta]);
        const forbidden = (input.taskContract?.tools ?? [])
          .filter((t) => t.kind === "forbidden")
          .map((t) => t.name);
        const getDynamicToolDefinitions = () =>
          Effect.gen(function* () {
            const connectedPatterns = yield* connectedMcpServerPatterns(toolService);
            return yield* liveToolCatalog(catalog, toolService, {
              ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
              ...(forbidden.length > 0 ? { forbiddenTools: forbidden } : {}),
              connectedPatterns,
            });
          });
        const visibleNames = new Set(available.map((t) => t.name));
        const catalogNames = new Set(catalog.map((t) => t.name));
        const registeredTools = yield* toolService
          .listTools()
          .pipe(Effect.catchAllDefect(() => Effect.succeed([])));
        const unlistedAll = registeredTools.filter(
          (t) =>
            !catalogNames.has(t.name) &&
            !META_TOOLS.has(t.name) &&
            t.name !== discoverToolsTool.name,
        );
        const unlistedBuiltins = unlistedAll
          .filter((t) => t.source === "builtin")
          .map((t) => ({
            name: t.name,
            description: t.description ?? "",
            parameters: t.parameters ?? [],
          }));
        // The allocator's budget (`resolveToolSchemaBudget`, shared with
        // resolve-think-surface.ts): one discover-tools call marks discovered
        // only what fits it. A discovered tool is pinned with its full schema
        // outside the allocator, so without this one call grew the visible
        // tools 3 -> 83 in that run. The profile is the run's model facet on
        // the ambient RunEnvelope (the source runKernel merges onto each pass).
        const schemaBudget = resolveToolSchemaBudget(h, envelope?.rails.contextProfile);
        yield* toolService
          .register(
            discoverToolsTool,
            makeDiscoverToolsHandler({
              getAllToolDefinitions: () => catalog,
              getDynamicToolDefinitions,
              getTaskRelevantTools: taskRelevantToolNames(input.task, catalog),
              schemaBudget,
              alreadyVisible: () => visibleNames,
              unlistedTools: () => unlistedBuiltins,
              getUnlistedToolCount: () => unlistedAll.length,
              ...(envelope?.rails.availableLazyServers !== undefined
                ? { availableLazyServers: envelope.rails.availableLazyServers }
                : {}),
            }),
          )
          .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/act/tool-capabilities.ts:discover-tools", tag: errorTag(err) })));
        append(toToolSchema(discoverToolsTool));
      }
    }

    return {
      availableToolSchemas: dedupeToolSchemas(available),
      allToolSchemas: dedupeToolSchemas(all),
    };
  });