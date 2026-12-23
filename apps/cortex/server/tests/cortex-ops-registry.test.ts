// Run: bun run repo test apps/cortex/server/tests/cortex-ops-registry.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { openDatabase } from "../db/schema.js";
import { upsertMcpServer } from "../db/mcp-queries.js";
import {
  CORTEX_OP_NOUNS,
  CORTEX_OPS,
  filterOpsByScope,
  getCortexOp,
  getCortexOpByMcpName,
  listCortexOps,
  projectOpToJsonSchema,
  projectOpsToMcpTools,
  type CortexOpDeps,
  type CortexOpEffect,
} from "../ops/registry.js";
import {
  CORTEX_MCP_READ_TOOLS,
  CORTEX_MCP_WRITE_TOOLS,
} from "../services/external-mcp-server.js";
import {
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";
import { ProviderKeyStore } from "../services/provider-key-store.js";
import type { OllamaEndpointStore } from "../services/ollama-cloud.js";
import { CortexStoreService } from "../services/store-service.js";
import { CortexRunnerService } from "../services/runner-service.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

const VALID_EFFECTS: ReadonlySet<CortexOpEffect> = new Set([
  "read",
  "write",
  "destructive",
]);

const OP_ID_RE = /^[a-z]+\.[a-z][a-zA-Z0-9]*$/;

function makeTestDeps(overrides?: Partial<CortexOpDeps>): {
  readonly deps: CortexOpDeps;
  readonly close: () => void;
} {
  const db = openDatabase(":memory:");
  const keysDir = tmpDir("ops-keys");
  const providerKeys = new ProviderKeyStore({ dir: keysDir });
  const ollamaEndpoint: OllamaEndpointStore = {
    get: () => undefined,
    set: () => true,
  } as unknown as OllamaEndpointStore;
  const gateway: AutonomicsGateway = {
    listProcesses: () => [],
    startProcess: () => undefined,
    stopProcess: () => undefined,
    agentRemoved: () => undefined,
    triggerNow: async () => ({ error: "disabled-in-test" }),
  };
  const storeLayer = Layer.succeed(CortexStoreService, {
    getRecentRuns: () => Effect.succeed([]),
    getRunDetail: () => Effect.succeed(Option.none()),
    getRunEvents: () => Effect.succeed([]),
  } as unknown as CortexStoreService["Type"]);
  const runnerLayer = Layer.succeed(CortexRunnerService, {
    getActive: () => Effect.succeed(new Map()),
    stop: () => Effect.succeed({ ok: true, stopped: false }),
    start: () => Effect.succeed({ runId: "test-run", agentId: "test-agent" }),
  } as unknown as CortexRunnerService["Type"]);

  const deps: CortexOpDeps = {
    db,
    gateway,
    storeLayer,
    runnerLayer,
    runCauseReader: {
      causeOf: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
      traceFileOf: () => Effect.succeed(null),
      causeOfTrace: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
      analyzeTrace: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
    } as unknown as CortexOpDeps["runCauseReader"],
    inboxOpts: {},
    providerKeys,
    ollamaEndpoint,
    ...overrides,
  };

  return {
    deps,
    close: () => {
      db.close();
    },
  };
}

afterEach(() => {
  installResourceEventEmitter(null);
  rmTmpDirs();
});

describe("CortexOp registry contract", () => {
  it("registers >= 40 deduplicated ops covering every canonical noun", () => {
    const ops = listCortexOps();
    expect(ops.length).toBeGreaterThanOrEqual(40);
    expect(ops.length).toBe(CORTEX_OPS.length);

    const nounsPresent = new Set(ops.map((op) => op.id.split(".")[0]));
    for (const noun of CORTEX_OP_NOUNS) {
      expect(nounsPresent.has(noun)).toBe(true);
    }
  }, 15000);

  it("enforces unique ${noun}.${verb} ids, valid effects, brace-free plain-prose summaries, and clean JSON Schema projections", () => {
    const ops = listCortexOps();
    const seenIds = new Set<string>();
    const seenMcpNames = new Set<string>();

    for (const op of ops) {
      // Unique ${noun}.${verb} id
      expect(OP_ID_RE.test(op.id)).toBe(true);
      expect(seenIds.has(op.id)).toBe(false);
      seenIds.add(op.id);

      const noun = op.id.split(".")[0];
      expect((CORTEX_OP_NOUNS as readonly string[]).includes(noun!)).toBe(true);

      // Valid ToolEffect-aligned effect
      expect(VALID_EFFECTS.has(op.effect)).toBe(true);

      // Non-empty single-line plain-prose summary with NO { } braces (Item 267 qwen3 template safety)
      expect(op.summary.trim().length).toBeGreaterThan(0);
      expect(op.summary).not.toContain("{");
      expect(op.summary).not.toContain("}");
      expect(op.summary).not.toContain("\n");

      // Lookup by id
      expect(getCortexOp(op.id)).toBe(op);

      // MCP name uniqueness and lookup
      if (op.mcpName !== undefined) {
        expect(op.mcpName.startsWith("cortex_")).toBe(true);
        expect(seenMcpNames.has(op.mcpName)).toBe(false);
        seenMcpNames.add(op.mcpName);
        expect(getCortexOpByMcpName(op.mcpName)).toBe(op);
      }

      // Effect Schema -> JSON Schema projection
      const jsonSchema = projectOpToJsonSchema(op);
      expect(jsonSchema.type).toBe("object");
      expect(typeof jsonSchema.properties).toBe("object");
      expect(jsonSchema.properties).not.toBeNull();
      if (jsonSchema.required !== undefined) {
        expect(Array.isArray(jsonSchema.required)).toBe(true);
      }

      // Property descriptions must also avoid { } braces (Item 267)
      for (const propSchema of Object.values(jsonSchema.properties ?? {})) {
        if (
          typeof propSchema === "object" &&
          propSchema !== null &&
          "description" in propSchema &&
          typeof (propSchema as { readonly description?: unknown }).description === "string"
        ) {
          const desc = (propSchema as { readonly description: string }).description;
          expect(desc).not.toContain("{");
          expect(desc).not.toContain("}");
        }
      }

      // Output schema defined
      expect(op.output.ast).toBeDefined();
    }

    expect(getCortexOp("nonexistent.op")).toBeUndefined();
    expect(getCortexOpByMcpName("cortex_does_not_exist")).toBeUndefined();
  }, 15000);

  it("filters ops cleanly by MCP scope (read vs read,write)", () => {
    const allOps = listCortexOps();
    const readOnly = filterOpsByScope(allOps, ["read"]);
    const readWrite = filterOpsByScope(allOps, ["read", "write"]);
    const writeOnly = filterOpsByScope(allOps, ["write"]);

    expect(readOnly.length).toBeGreaterThan(0);
    expect(readOnly.every((op) => op.effect === "read")).toBe(true);

    expect(readWrite.length).toBe(allOps.length);
    expect(writeOnly.length).toBe(allOps.length);
    expect(readWrite.some((op) => op.effect === "write")).toBe(true);
    expect(readWrite.some((op) => op.effect === "destructive")).toBe(true);
  }, 15000);

  it("projects exact legacy cortex_* MCP tool names and scope gating from the registry", () => {
    const readTools = projectOpsToMcpTools(["read"]);
    const readNames = readTools.map((t) => t.name);
    expect(readNames).toEqual([...CORTEX_MCP_READ_TOOLS]);

    const allTools = projectOpsToMcpTools(["read", "write"]);
    const allNames = allTools.map((t) => t.name);
    expect(allNames).toEqual([...CORTEX_MCP_READ_TOOLS, ...CORTEX_MCP_WRITE_TOOLS]);

    for (const name of CORTEX_MCP_READ_TOOLS) {
      const op = getCortexOpByMcpName(name);
      expect(op).toBeDefined();
      expect(op?.effect).toBe("read");
    }

    for (const name of CORTEX_MCP_WRITE_TOOLS) {
      const op = getCortexOpByMcpName(name);
      expect(op).toBeDefined();
      expect(op?.effect === "write" || op?.effect === "destructive").toBe(true);
    }
  }, 15000);

  it("executes status.get, error paths (Effect.flip), and invokes onMutated + resource-changed callbacks on mutations", async () => {
    const mutatedCalls: Array<{
      readonly resource: CortexResourceName;
      readonly action: string | undefined;
      readonly id: string | undefined;
    }> = [];
    const globalResourceEvents: Array<{
      readonly resource: CortexResourceName;
      readonly action: string | undefined;
      readonly id: string | undefined;
    }> = [];

    installResourceEventEmitter((resource, action, id) => {
      globalResourceEvents.push({ resource, action, id });
    });

    const { deps, close } = makeTestDeps({
      onMutated: (resource, action, id) => {
        mutatedCalls.push({ resource, action, id });
      },
    });

    try {
      // 1. status.get succeeds
      const statusOp = getCortexOp("status.get")!;
      const status = (await Effect.runPromise(statusOp.run(deps, {}))) as Record<string, unknown>;
      expect(status.ok).toBe(true);
      expect(typeof status.counts).toBe("object");

      // 2. Missing autonomic fails with CortexOpError (Effect.flip)
      const getBotOp = getCortexOp("autonomic.get")!;
      const notFoundErr = await Effect.runPromise(
        Effect.flip(getBotOp.run(deps, { botId: "missing-bot-id" })),
      );
      expect(notFoundErr._tag).toBe("CortexOpError");
      expect(notFoundErr.code).toBe("not-found");

      // 3. Mutating op: autonomic.create triggers onMutated + global resource event
      const createBotOp = getCortexOp("autonomic.create")!;
      await Effect.runPromise(
        createBotOp.run(deps, { id: "ops-test-bot", name: "Ops Test Bot", enabled: false }),
      );
      expect(
        mutatedCalls.some((e) => e.resource === "autonomics" && e.action === "create" && e.id === "ops-test-bot"),
      ).toBe(true);
      expect(
        globalResourceEvents.some(
          (e) => e.resource === "autonomics" && e.action === "create" && e.id === "ops-test-bot",
        ),
      ).toBe(true);

      // 4. Mutating op: settings.update triggers onMutated
      const updateSettingsOp = getCortexOp("settings.update")!;
      await Effect.runPromise(
        updateSettingsOp.run(deps, { patch: { theme: "light" } }),
      );
      expect(
        mutatedCalls.some((e) => e.resource === "settings" && e.action === "preference"),
      ).toBe(true);

      // 5. Mutating op: mcp.toggle + mcp.delete trigger onMutated
      upsertMcpServer(deps.db, "mcp-test-1", {
        name: "demo-mcp",
        transport: "stdio",
        command: "echo",
        args: ["ok"],
      });
      const toggleMcpOp = getCortexOp("mcp.toggle")!;
      await Effect.runPromise(toggleMcpOp.run(deps, { name: "demo-mcp", enabled: false }));
      expect(
        mutatedCalls.some((e) => e.resource === "mcp" && e.action === "toggle"),
      ).toBe(true);

      const deleteMcpOp = getCortexOp("mcp.delete")!;
      await Effect.runPromise(deleteMcpOp.run(deps, { name: "demo-mcp" }));
      expect(
        mutatedCalls.some((e) => e.resource === "mcp" && e.action === "delete"),
      ).toBe(true);
    } finally {
      close();
    }
  }, 15000);
});
