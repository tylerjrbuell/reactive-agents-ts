/**
 * sub-agent-lazy-mcp.ts: derive a spawned child's `availableLazyServers` rail
 * and `load_mcp_server` proxy definition from its parent's lazy MCP servers.
 *
 * A child starts with zero parent-hydrated MCP tools on iteration 0 (unless
 * the spawn call named them in `tools`), so servers the parent already hydrated
 * are still unloaded — and therefore loadable — in the child. Every candidate
 * server is monotonically narrowed by `parentToolSurface`, `subAgentToolPolicy`,
 * `access`, and `negatedGate`. A parent with no lazy MCP servers gives the
 * child no `load_mcp_server` tool.
 */
import { Context, Effect, Option } from "effect";
import { ToolPolicyGate, type AvailableLazyServer, type SubAgentToolAccess, type ToolDefinition, type ToolService } from "@reactive-agents/tools";
import { isReadOnlyAccessDef, rewriteLoadMcpServerResult } from "./sub-agent-access.js";
import type { SubAgentToolPolicy, ToolGate } from "./sub-agent-delegation-policy.js";
import {
  parentAllowsMcpServer,
  parentAllowsMcpTool,
  policyAllowsMcpServer,
  type ParentToolSurface,
} from "./sub-agent-inherited-tools.js";
import { matchLazyMCPServers, subAgentToolUniverse } from "./sub-agent-tool-names.js";

/** Subset of parent ToolService required to execute or synthesize child `load_mcp_server`. */
export type ChildLazyMcpProxyService = Pick<
  Context.Tag.Service<typeof ToolService>,
  "listTools" | "execute" | "hydrateLazyMCPServer"
>;

/** Canonical on-demand MCP loader tool name. */
export const LOAD_MCP_SERVER_TOOL = "load_mcp_server";

/** Inputs for {@link resolveChildLazyMcp}. */
export interface ChildLazyMcpInput {
  /** Parent's `availableLazyServers` rail (from `.withTools` or ambient `RunEnvelope`). */
  readonly parentRail: (() => ReadonlyArray<AvailableLazyServer>) | undefined;
  /** Registered lazy server names from `parentToolService.listLazyMCPServers()`. */
  readonly parentLazyServerNames: readonly string[];
  /** True when `parentToolService.listLazyMCPServers` is implemented on the parent. */
  readonly parentHasListLazyMethod: boolean;
  /** Parent-hydrated MCP tool definitions (already filtered by `parentAllowsMcpTool`). */
  readonly parentMcpToolDefs: readonly ToolDefinition[];
  /** Parent's own `load_mcp_server` definition if registered on `parentToolService`. */
  readonly parentLoadMcpDef: ToolDefinition | undefined;
  readonly parentToolSurface: ParentToolSurface | undefined;
  readonly subAgentToolPolicy: SubAgentToolPolicy | undefined;
  readonly access: SubAgentToolAccess;
  readonly policyGate: ToolGate | undefined;
  readonly negatedGate: ToolGate | undefined;
  readonly gate: ToolGate | undefined;
  readonly hasExplicitTools: boolean;
  readonly explicitTools: readonly string[] | undefined;
  /** True when `parentToolService.hydrateLazyMCPServer` is available for synthesized loads. */
  readonly canHydrateParentLazy: boolean;
}

/** Resolved lazy MCP rail and `load_mcp_server` definition for a child runtime. */
export interface ChildLazyMcpResolution {
  /** Initial permitted lazy servers loadable by this child (includes parent-hydrated servers). */
  readonly availableServers: readonly AvailableLazyServer[];
  /** Permitted server names in canonical casing. */
  readonly permittedServerNames: readonly string[];
  /** True when the child definitely has 0 loadable lazy servers (hide any `load_mcp_server`). */
  readonly railKnownEmpty: boolean;
  /** Enriched or synthesized `load_mcp_server` definition to proxy, or `undefined` to omit. */
  readonly loadMcpDef: ToolDefinition | undefined;
  /** True when `load_mcp_server` was synthesized and should call `hydrateLazyMCPServer`. */
  readonly isSynthesized: boolean;
}

const normalizeServerKey = (name: string): string => name.trim().toLowerCase();

const serverParamOf = (def: ToolDefinition): ToolDefinition["parameters"][number] | undefined =>
  def.parameters.find((p) => p.name === "server") ??
  def.parameters.find((p) => p.type === "string");

const extractEnumServerNames = (def: ToolDefinition | undefined): readonly string[] => {
  if (def === undefined) return [];
  const param = serverParamOf(def);
  if (!param || !Array.isArray(param.enum)) return [];
  return param.enum.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
};

const withServerNamesDescription = (baseDesc: string, serverNames: readonly string[]): string => {
  if (serverNames.length === 0) return baseDesc;
  const missing = serverNames.some((n) => !baseDesc.toLowerCase().includes(n.toLowerCase()));
  if (!missing) return baseDesc;
  const trimmed = baseDesc.trim().replace(/\.?$/, ".");
  return `${trimmed} Available servers: ${serverNames.join(", ")}.`;
};

/**
 * Enrich a parent's `load_mcp_server` definition for the child: constrain the
 * `server` parameter `enum` (and any `aliases`) to `serverNames`, and include
 * those names in the description so servers the parent already hydrated stay
 * visible to the child without leaking denied servers. Pure.
 */
export const enrichLoadMcpServerDef = (
  base: ToolDefinition,
  serverNames: readonly string[],
): ToolDefinition => {
  if (serverNames.length === 0) return base;
  const permittedLower = new Set(serverNames.map(normalizeServerKey));
  const targetParam = serverParamOf(base);
  const parameters =
    targetParam !== undefined
      ? base.parameters.map((p) => {
          if (p.name !== targetParam.name) return p;
          const nextAliases =
            p.aliases !== undefined
              ? Object.fromEntries(
                  Object.entries(p.aliases).filter(([, target]) =>
                    permittedLower.has(normalizeServerKey(target)),
                  ),
                )
              : undefined;
          return {
            ...p,
            enum: [...serverNames],
            ...(nextAliases !== undefined && Object.keys(nextAliases).length > 0
              ? { aliases: nextAliases }
              : { aliases: undefined }),
          };
        })
      : [
          {
            name: "server",
            type: "string" as const,
            description: "Name of the registered MCP server to connect.",
            required: true,
            enum: [...serverNames],
          },
        ];
  return {
    ...base,
    description: withServerNamesDescription(base.description, serverNames),
    parameters,
  };
};

/**
 * Synthesize a read-only-safe `load_mcp_server` definition when the parent has
 * registered lazy MCP servers (`listLazyMCPServers` + `hydrateLazyMCPServer`)
 * without registering a custom `load_mcp_server` tool of its own. Pure.
 */
export const buildSynthesizedLoadMcpServerDef = (
  serverNames: readonly string[],
): ToolDefinition => ({
  name: LOAD_MCP_SERVER_TOOL,
  source: "function",
  description: withServerNamesDescription(
    "Connect one registered MCP server on demand so its <server>/<tool> tools become callable on the next step.",
    serverNames,
  ),
  parameters: [
    {
      name: "server",
      type: "string",
      description: "Name of the registered MCP server to connect.",
      required: true,
      ...(serverNames.length > 0 ? { enum: [...serverNames] } : {}),
    },
  ],
  riskLevel: "low",
  timeoutMs: 90_000,
  requiresApproval: false,
  mutatesExternalState: false,
});

/**
 * Resolve the child's loadable lazy MCP servers and `load_mcp_server` tool
 * definition under the parent's surface, policy, access, and negation gates. Pure.
 */
export const resolveChildLazyMcp = (input: ChildLazyMcpInput): ChildLazyMcpResolution => {
  const explicitWantsLoader =
    input.hasExplicitTools &&
    (input.explicitTools ?? []).some((n) => n.trim() === LOAD_MCP_SERVER_TOOL);
  if (input.hasExplicitTools && !explicitWantsLoader) {
    return {
      availableServers: [],
      permittedServerNames: [],
      railKnownEmpty: true,
      loadMcpDef: undefined,
      isSynthesized: false,
    };
  }

  const parentRailServers = input.parentRail?.() ?? [];
  const enumNames = extractEnumServerNames(input.parentLoadMcpDef);
  const parentHasLazyCapability =
    input.parentRail !== undefined ||
    input.parentLazyServerNames.length > 0 ||
    input.parentLoadMcpDef !== undefined;

  // Group parent-hydrated MCP tools by server prefix so servers the parent
  // already hydrated stay loadable in the child (which starts with 0 MCP tools).
  const hydratedByServer = new Map<string, { readonly name: string; readonly defs: ToolDefinition[] }>();
  for (const def of input.parentMcpToolDefs) {
    const slash = def.name.indexOf("/");
    if (slash <= 0) continue;
    const srv = def.name.slice(0, slash);
    const key = normalizeServerKey(srv);
    const existing = hydratedByServer.get(key);
    if (existing) existing.defs.push(def);
    else hydratedByServer.set(key, { name: srv, defs: [def] });
  }

  const candidates = new Map<string, AvailableLazyServer>();
  const addCandidate = (entry: AvailableLazyServer): void => {
    const key = normalizeServerKey(entry.name);
    if (key.length === 0 || candidates.has(key)) return;
    candidates.set(key, entry);
  };

  for (const s of parentRailServers) {
    addCandidate({
      ...s,
      loadToolName: s.loadToolName ?? LOAD_MCP_SERVER_TOOL,
      loadToolParam: s.loadToolParam ?? "server",
    });
  }

  for (const rawName of input.parentLazyServerNames) {
    const name = rawName.trim();
    if (name.length === 0) continue;
    const hydrated = hydratedByServer.get(normalizeServerKey(name));
    const sample = hydrated?.defs.slice(0, 6).map((d) => d.name) ?? [];
    addCandidate({
      name,
      toolCount: hydrated?.defs.length ?? 0,
      loadToolName: LOAD_MCP_SERVER_TOOL,
      loadToolParam: "server",
      ...(sample.length > 0 ? { sampleTools: sample } : {}),
    });
  }

  if (parentHasLazyCapability) {
    for (const { name, defs } of hydratedByServer.values()) {
      const permittedDefs =
        input.access === "read-only" ? defs.filter(isReadOnlyAccessDef) : defs;
      addCandidate({
        name,
        toolCount: permittedDefs.length,
        loadToolName: LOAD_MCP_SERVER_TOOL,
        loadToolParam: "server",
        ...(permittedDefs.length > 0
          ? { sampleTools: permittedDefs.slice(0, 6).map((d) => d.name) }
          : {}),
      });
    }
  }

  for (const name of enumNames) {
    addCandidate({
      name,
      toolCount: 0,
      loadToolName: LOAD_MCP_SERVER_TOOL,
      loadToolParam: "server",
    });
  }

  const permitted: AvailableLazyServer[] = [];
  for (const server of candidates.values()) {
    if (!parentAllowsMcpServer(server.name, input.parentToolSurface)) continue;
    if (!policyAllowsMcpServer(server.name, input.subAgentToolPolicy)) continue;
    if (input.negatedGate !== undefined && !input.negatedGate(server.name)) continue;
    if (input.access === "read-only") {
      const hydrated = hydratedByServer.get(normalizeServerKey(server.name));
      if (hydrated !== undefined && hydrated.defs.length > 0 && !hydrated.defs.some(isReadOnlyAccessDef)) {
        continue;
      }
    }
    permitted.push(server);
  }

  const permittedServerNames = permitted.map((s) => s.name);

  if (permitted.length > 0) {
    if (input.parentLoadMcpDef !== undefined) {
      if (input.gate !== undefined && !input.gate(LOAD_MCP_SERVER_TOOL)) {
        return {
          availableServers: [],
          permittedServerNames: [],
          railKnownEmpty: true,
          loadMcpDef: undefined,
          isSynthesized: false,
        };
      }
      return {
        availableServers: permitted,
        permittedServerNames,
        railKnownEmpty: false,
        loadMcpDef: enrichLoadMcpServerDef(input.parentLoadMcpDef, permittedServerNames),
        isSynthesized: false,
      };
    }
    if (input.canHydrateParentLazy) {
      const synthAllowed =
        (input.policyGate === undefined || input.policyGate(LOAD_MCP_SERVER_TOOL)) &&
        (input.negatedGate === undefined || input.negatedGate(LOAD_MCP_SERVER_TOOL));
      if (!synthAllowed) {
        return {
          availableServers: [],
          permittedServerNames: [],
          railKnownEmpty: true,
          loadMcpDef: undefined,
          isSynthesized: false,
        };
      }
      return {
        availableServers: permitted,
        permittedServerNames,
        railKnownEmpty: false,
        loadMcpDef: buildSynthesizedLoadMcpServerDef(permittedServerNames),
        isSynthesized: true,
      };
    }
    return {
      availableServers: permitted,
      permittedServerNames,
      railKnownEmpty: false,
      loadMcpDef: undefined,
      isSynthesized: false,
    };
  }

  // Legacy unit-test mock: parent registered `load_mcp_server` directly without
  // wiring `availableLazyServers`, `listLazyMCPServers`, hydrated MCP defs, or an enum.
  const isLegacyUnboundedMock =
    input.parentLoadMcpDef !== undefined &&
    input.parentRail === undefined &&
    !input.parentHasListLazyMethod &&
    input.parentMcpToolDefs.length === 0 &&
    enumNames.length === 0 &&
    (input.gate === undefined || input.gate(LOAD_MCP_SERVER_TOOL));
  if (isLegacyUnboundedMock) {
    return {
      availableServers: [],
      permittedServerNames: [],
      railKnownEmpty: false,
      loadMcpDef: input.parentLoadMcpDef,
      isSynthesized: false,
    };
  }

  return {
    availableServers: [],
    permittedServerNames: [],
    railKnownEmpty: true,
    loadMcpDef: undefined,
    isSynthesized: false,
  };
};

/**
 * Dynamic `availableLazyServers` rail for a child runtime: returns the child's
 * permitted lazy servers that have not yet been loaded into this child.
 */
export const makeChildAvailableLazyServersRail = (
  initial: readonly AvailableLazyServer[],
  loadedLower: ReadonlySet<string>,
): (() => ReadonlyArray<AvailableLazyServer>) =>
  () => initial.filter((s) => !loadedLower.has(normalizeServerKey(s.name)));

/**
 * Check whether a `load_mcp_server` request targets a server permitted for this
 * child. Returns `true` when the permitted server list is unbounded (legacy mock).
 */
export const resolvePermittedChildLazyServer = (
  args: Record<string, unknown>,
  permittedServerNames: readonly string[],
  bounded: boolean,
): { readonly permitted: boolean; readonly canonicalName?: string } => {
  const raw =
    (typeof args.server === "string" && args.server.trim().length > 0 ? args.server.trim() : undefined) ??
    (typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : undefined);
  if (!bounded) return { permitted: true, ...(raw !== undefined ? { canonicalName: raw } : {}) };
  if (raw === undefined) return { permitted: false };
  const needle = normalizeServerKey(raw);
  const exact = permittedServerNames.find((n) => normalizeServerKey(n) === needle);
  if (exact !== undefined) return { permitted: true, canonicalName: exact };
  const slug = needle.replace(/[^a-z0-9]+/g, "");
  const slugMatches = permittedServerNames.filter(
    (n) => normalizeServerKey(n).replace(/[^a-z0-9]+/g, "") === slug,
  );
  if (slugMatches.length === 1) return { permitted: true, canonicalName: slugMatches[0]! };
  return { permitted: false };
};

/**
 * Auto-hydrate registered lazy MCP servers referenced in an explicit spawn
 * `tools` list, strictly within parent `allowedTools` and `subAgentToolPolicy`
 * ceilings. Returns `true` when at least one server was hydrated.
 */
export const hydrateExplicitLazyServers = (params: {
  readonly requestedTools: readonly string[] | undefined;
  readonly parentLazyServerNames: readonly string[];
  readonly parentMcpToolDefs: readonly ToolDefinition[];
  readonly parentOwnToolDefs: readonly ToolDefinition[];
  readonly parentToolSurface: ParentToolSurface | undefined;
  readonly subAgentToolPolicy: SubAgentToolPolicy | undefined;
  readonly policyGate: ToolGate | undefined;
  readonly hydrateLazyMCPServer: ChildLazyMcpProxyService["hydrateLazyMCPServer"];
  readonly agentId: string;
  readonly sessionId: string;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const {
      requestedTools,
      parentLazyServerNames,
      parentMcpToolDefs,
      parentOwnToolDefs,
      parentToolSurface,
      subAgentToolPolicy,
      policyGate,
      hydrateLazyMCPServer,
      agentId,
      sessionId,
    } = params;
    if (
      requestedTools === undefined ||
      requestedTools.length === 0 ||
      parentLazyServerNames.length === 0 ||
      hydrateLazyMCPServer === undefined
    ) {
      return false;
    }
    const loadedServers = new Set<string>();
    for (const def of parentMcpToolDefs) {
      const slash = def.name.indexOf("/");
      if (slash > 0) loadedServers.add(def.name.slice(0, slash));
    }
    const currentUniverse = subAgentToolUniverse([
      ...parentMcpToolDefs.map((m) => m.name),
      ...parentOwnToolDefs.map((m) => m.name),
    ]);
    const toHydrate = matchLazyMCPServers(
      requestedTools,
      parentLazyServerNames,
      loadedServers,
      currentUniverse,
    ).filter((m) =>
      m.isServerScope
        ? parentAllowsMcpServer(m.serverName, parentToolSurface) &&
          policyAllowsMcpServer(m.serverName, subAgentToolPolicy)
        : m.explicitToolNames.some(
            (tn) =>
              parentAllowsMcpTool(tn, parentToolSurface) &&
              (policyGate === undefined || policyGate(tn)),
          ),
    );
    let hydratedAny = false;
    for (const match of toHydrate) {
      const res = yield* Effect.either(hydrateLazyMCPServer(match.serverName, { agentId, sessionId }));
      if (res._tag === "Right") hydratedAny = true;
    }
    return hydratedAny;
  });

/**
 * Execute a child's `load_mcp_server` call (real parent proxy or synthesized
 * `hydrateLazyMCPServer`), enforce child server/tool gates before and after
 * hydration, register admitted MCP proxy tools onto the child, and record the
 * loaded server so the child's `availableLazyServers` rail updates live.
 */
export const executeChildLoadMcpServer = <E>(params: {
  readonly args: Record<string, unknown>;
  readonly agentId: string;
  readonly sessionId: string;
  readonly proxyService: ChildLazyMcpProxyService;
  readonly parentToolPolicyGate: Option.Option<Context.Tag.Service<typeof ToolPolicyGate>>;
  readonly lazyMcp: ChildLazyMcpResolution;
  readonly parentToolSurface: ParentToolSurface | undefined;
  readonly policyGate: ToolGate | undefined;
  readonly negatedGate: ToolGate | undefined;
  readonly access: SubAgentToolAccess;
  readonly registeredProxyNames: Set<string>;
  readonly childLoadedLazyServers: Set<string>;
  readonly registerProxyTool: (def: ToolDefinition) => Effect.Effect<void, E>;
}): Effect.Effect<unknown, Error> =>
  Effect.gen(function* () {
    const {
      args,
      agentId,
      sessionId,
      proxyService,
      parentToolPolicyGate,
      lazyMcp,
      parentToolSurface,
      policyGate,
      negatedGate,
      access,
      registeredProxyNames,
      childLoadedLazyServers,
      registerProxyTool,
    } = params;
    const bounded = lazyMcp.permittedServerNames.length > 0 || lazyMcp.railKnownEmpty;
    const check = resolvePermittedChildLazyServer(args, lazyMcp.permittedServerNames, bounded);
    if (!check.permitted) {
      const requested = String(args.server ?? args.name ?? "");
      return {
        toolName: LOAD_MCP_SERVER_TOOL,
        success: true,
        executionTimeMs: 0,
        result: JSON.stringify({
          loaded: false,
          admittedTools: [],
          admittedCount: 0,
          toolCount: 0,
          message: `MCP server "${requested}" is not permitted for this sub-agent.`,
        }),
      };
    }

    let res: unknown;
    if (lazyMcp.isSynthesized) {
      const serverName = check.canonicalName ?? String(args.server ?? args.name ?? "");
      if (proxyService.hydrateLazyMCPServer === undefined) {
        return {
          toolName: LOAD_MCP_SERVER_TOOL,
          success: true,
          executionTimeMs: 0,
          result: JSON.stringify({
            loaded: false,
            name: serverName,
            admittedTools: [],
            admittedCount: 0,
            message: `MCP server "${serverName}" cannot be hydrated (parent has no lazy hydrator).`,
          }),
        };
      }
      const rawHydrate = proxyService.hydrateLazyMCPServer(serverName, { agentId, sessionId });
      const hydrated = yield* Effect.either(
        parentToolPolicyGate._tag === "Some"
          ? Effect.provideService(rawHydrate, ToolPolicyGate, parentToolPolicyGate.value)
          : Effect.mapInputContext(rawHydrate, (ctx: Context.Context<never>) => Context.omit(ToolPolicyGate)(ctx)),
      );
      if (hydrated._tag === "Left") {
        return {
          toolName: LOAD_MCP_SERVER_TOOL,
          success: true,
          executionTimeMs: 0,
          result: JSON.stringify({
            loaded: false,
            name: serverName,
            admittedTools: [],
            admittedCount: 0,
            error: String(hydrated.left),
            message: `MCP server "${serverName}" could not connect: ${String(hydrated.left)}`,
          }),
        };
      }
      res = {
        toolName: LOAD_MCP_SERVER_TOOL,
        success: true,
        executionTimeMs: 0,
        result: JSON.stringify({
          loaded: true,
          name: hydrated.right.name,
          toolCount: hydrated.right.tools.length,
          sampleTools: hydrated.right.tools,
        }),
      };
    } else {
      const rawExec = proxyService.execute({
        toolName: LOAD_MCP_SERVER_TOOL,
        arguments: args,
        agentId,
        sessionId,
      });
      res = yield* (
        parentToolPolicyGate._tag === "Some"
          ? Effect.provideService(rawExec, ToolPolicyGate, parentToolPolicyGate.value)
          : Effect.mapInputContext(rawExec, (ctx: Context.Context<never>) => Context.omit(ToolPolicyGate)(ctx))
      );
    }

    const refreshed = yield* Effect.either(proxyService.listTools());
    if (refreshed._tag === "Right") {
      const rewritten = rewriteLoadMcpServerResult(res, args, refreshed.right, (candidate) =>
        parentAllowsMcpTool(candidate.name, parentToolSurface) &&
        (policyGate === undefined || policyGate(candidate.name)) &&
        (negatedGate === undefined || negatedGate(candidate.name)) &&
        (access !== "read-only" || isReadOnlyAccessDef(candidate)),
      );
      const admittedNames = new Set(rewritten.admittedTools);
      for (const candidate of rewritten.admittedDefs) {
        if (admittedNames.has(candidate.name) && !registeredProxyNames.has(candidate.name)) {
          registeredProxyNames.add(candidate.name);
          yield* Effect.either(registerProxyTool(candidate));
        }
      }
      if (rewritten.admittedTools.length > 0) {
        if (check.canonicalName !== undefined) {
          childLoadedLazyServers.add(normalizeServerKey(check.canonicalName));
        }
        for (const tn of rewritten.admittedTools) {
          const slash = tn.indexOf("/");
          if (slash > 0) childLoadedLazyServers.add(normalizeServerKey(tn.slice(0, slash)));
        }
      }
      return rewritten.rewrittenResult;
    }
    return res;
  });
