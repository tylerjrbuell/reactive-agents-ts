// Run: bun run repo test apps/cortex/server/tests/effective-policy-parity.test.ts
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { upsertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import {
  buildToolCatalogSummary,
  deskGateParams,
  resolveEffectiveToolDisclosure,
  resolveToolPostureBundle,
  type ToolPosture,
} from "../services/tool-posture.js";
import { effectiveApprovalPolicy } from "../services/approval-policy.js";
import { resolveEnableTools } from "../services/chat-tool-params.js";
import {
  ALL_POLICY_POSTURES,
  ALL_POLICY_SURFACES,
  noToolsChatOnlyPatch,
  resolveEffectivePolicyView,
  type PolicySurface,
} from "../../ui/src/lib/effective-policy.js";

function makeTestDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  upsertMcpServer(db, "docs-srv", {
    name: "reactive-agents-docs",
    transport: "streamable-http",
    endpoint: "https://docs.example.test/mcp",
  });
  replaceMcpCachedTools(db, "docs-srv", [
    { toolName: "reactive-agents-docs/search_docs", description: "Search docs", annotations: { readOnlyHint: true } },
    { toolName: "reactive-agents-docs/get_doc", description: "Get doc", annotations: { readOnlyHint: true } },
  ]);
  upsertMcpServer(db, "github-srv", {
    name: "github",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  });
  replaceMcpCachedTools(db, "github-srv", [
    { toolName: "github/list_issues", description: "List issues", annotations: { readOnlyHint: true } },
    { toolName: "github/create_issue", description: "Create issue", annotations: { readOnlyHint: false } },
  ]);
  return db;
}

describe("resolveEffectivePolicyView — server parity across 6 postures x 4 surfaces", () => {
  const db = makeTestDb();
  afterAll(() => db.close());

  const summary = buildToolCatalogSummary(db, 2);
  const uiSummary = {
    ...summary,
    mcpServersAvailable: summary.mcpServersAvailable ?? summary.mcpServers,
    mcpToolsCached: summary.mcpToolsCached ?? summary.mcpTools,
    mcpServersConnected: summary.mcpServersConnected ?? 0,
    mcpToolsActive: summary.mcpToolsActive ?? 0,
  };
  const mcpServers = [
    { serverId: "docs-srv", name: "reactive-agents-docs", enabled: true, toolCount: 2 },
    { serverId: "github-srv", name: "github", enabled: true, toolCount: 2 },
  ];

  for (const surface of ALL_POLICY_SURFACES) {
    describe(`surface=${surface}`, () => {
      for (const posture of ALL_POLICY_POSTURES) {
        it(`matches server resolvers for posture=${posture}`, () => {
          const cfg: Record<string, unknown> = {
            toolPosture: posture,
            tools: posture === "explicit" ? ["web-search", "file-read"] : [],
            mcpServerIds: [],
            terminalTools: false,
            askBeforeRiskyTools: true,
          };

          const view = resolveEffectivePolicyView({
            surface,
            config: cfg,
            catalogSummary: uiSummary,
            mcpServers,
          });

          expect(view.posture).toBe(posture);
          expect(view.surface).toBe(surface);

          if (surface === "desk") {
            const serverApproval = effectiveApprovalPolicy(cfg, { headless: false });
            const deskGate = deskGateParams(posture, serverApproval);
            expect(view.approval.policy).toEqual(deskGate.approvalPolicy);
            expect(view.hasToolPolicy).toBe(deskGate.toolPolicy !== undefined);
            expect(view.shell.readOnly).toBe(deskGate.terminalShellReadOnly === true);
            const serverDisclosure = resolveEffectiveToolDisclosure(undefined, undefined);
            expect<string | undefined>(view.disclosure.effective).toBe(serverDisclosure);
            expect(view.tools.managedByPosture).toBe(false);
            return;
          }

          const headless = surface === "bot";
          const serverEnableTools =
            surface === "chat"
              ? resolveEnableTools(cfg)
              : posture !== "explicit" || cfg.enableTools !== false;
          const bundle = resolveToolPostureBundle(cfg, db, {
            headless,
            includeLazyMcpLoader: !headless,
            enableTools: serverEnableTools,
          });
          const serverDisclosure = resolveEffectiveToolDisclosure(undefined, bundle.disclosure);

          expect(view.enableTools).toBe(serverEnableTools);
          expect<string | undefined>(view.disclosure.effective).toBe(serverDisclosure);
          expect(view.approval.policy).toEqual(bundle.approvalPolicy);
          expect(view.shell.readOnly).toBe(bundle.shellReadOnly === true);
          expect(view.hasToolPolicy).toBe(bundle.toolPolicy !== undefined);
          expect(view.approval.asksApproval).toBe(bundle.approvalPolicy !== undefined);
        }, 15000);
      }
    });
  }

  it("honors explicit rawConfig.tools.disclosure override identically to resolveEffectiveToolDisclosure", () => {
    for (const surface of ALL_POLICY_SURFACES) {
      for (const posture of ALL_POLICY_POSTURES) {
        const rawConfig = { tools: { disclosure: "all", schemaBudget: 6000 } };
        const cfg = { toolPosture: posture, rawConfig };
        const view = resolveEffectivePolicyView({ surface, config: cfg, catalogSummary: uiSummary, mcpServers });
        const headless = surface === "bot";
        const postureDisclosure =
          surface === "desk"
            ? undefined
            : resolveToolPostureBundle(cfg, db, { headless, includeLazyMcpLoader: !headless }).disclosure;
        const expected = resolveEffectiveToolDisclosure(rawConfig, postureDisclosure);
        expect<string | undefined>(view.disclosure.effective).toBe(expected);
        expect(view.disclosure.effective).toBe("all");
        expect(view.disclosure.schemaBudget).toBe(6000);
      }
    }
  }, 15000);

  it("drops shell-execute from explicit approvalPolicy.tools under auto and answer-for-me just like server", () => {
    for (const posture of ["auto", "answer-for-me"] as const satisfies readonly ToolPosture[]) {
      const cfg = {
        toolPosture: posture,
        approvalPolicy: { mode: "detach", tools: ["shell-execute", "file-write"] },
      };
      const bundle = resolveToolPostureBundle(cfg, db, { headless: false });
      const view = resolveEffectivePolicyView({ surface: "chat", config: cfg, catalogSummary: uiSummary, mcpServers });
      expect(view.approval.policy).toEqual(bundle.approvalPolicy);
      expect(view.approval.policy?.tools).toEqual(["file-write"]);
    }
  }, 15000);

  it("noToolsChatOnlyPatch truthfully disables tools even from Auto posture (fixes broken master toggle)", () => {
    const before = { toolPosture: "auto", tools: ["web-search"], terminalTools: true, mcpServerIds: ["docs-srv"] };
    expect(resolveEnableTools(before)).toBe(true);
    const after = { ...before, ...noToolsChatOnlyPatch() };
    expect(resolveEnableTools(after)).toBe(false);
    const view = resolveEffectivePolicyView({ surface: "chat", config: after, catalogSummary: uiSummary, mcpServers });
    expect(view.enableTools).toBe(false);
    expect(view.posture).toBe("explicit");
    expect(view.tools.activeCount).toBe(0);
    expect(view.tools.countsLabel).toBe("No tools (chat only)");
    expect(view.approval.policy).toBeUndefined();
  }, 15000);

  it("lists the same core tools as the server bundle for every lean chat and bot config", () => {
    for (const surface of ["chat", "bot"] as const) {
      for (const toolPosture of ["auto", "answer-for-me"]) {
        for (const extra of [{}, { botRole: "orchestrator" }]) {
          const cfg = { toolPosture, ...extra };
          const headless = surface === "bot";
          const bundle = resolveToolPostureBundle(cfg, db, { headless, includeLazyMcpLoader: !headless });
          const view = resolveEffectivePolicyView({ surface, config: cfg, catalogSummary: uiSummary, mcpServers });
          const server = bundle.mergedTools.filter((t) => !t.endsWith("/*") && t !== "spawn-agent");
          // The chat's Cortex tool joins through `extraTools`, not the bundle.
          expect([...view.tools.coreTools].filter((t) => t !== "cortex").sort()).toEqual([...server].sort());
        }
      }
    }
  }, 15000);

  it("reports truthful active vs lazy counts (e.g. 11 active · 146 lazy) instead of misleading reachable totals", () => {
    const largeSummary = {
      reachableTools: 155,
      readOnlyTools: 144,
      mutatingTools: 11,
      mcpServers: 8,
      mcpTools: 146,
      mcpServersAvailable: 8,
      mcpToolsCached: 146,
      mcpServersConnected: 0,
      mcpToolsActive: 0,
      skills: 4,
    };
    const view = resolveEffectivePolicyView({
      surface: "chat",
      config: { toolPosture: "auto", mcpServerIds: [] },
      catalogSummary: largeSummary,
    });
    expect(view.tools.activeCount).toBe(10);
    expect(view.tools.lazyCount).toBe(146);
    expect(view.tools.countsLabel).toBe("10 active · 146 lazy");
    expect(view.tools.countsLabel).not.toContain("reachable");
    expect(view.shell.label).toBe("Active (Classified)");
    expect(view.shell.mode).toBe("classified");
    expect(view.shell.runtimeOptionsAvailable).toBe(true);
  }, 15000);
});
