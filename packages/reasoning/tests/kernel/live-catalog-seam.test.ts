// Run: bun run repo test packages/reasoning/tests/kernel/live-catalog-seam.test.ts
//
// The pass-start refresh of the run's tool catalog (loop/live-catalog-seam.ts):
// an MCP tool that hydrated mid-run joins `allToolSchemas` on BOTH input copies
// the pass reads, so one catalog backs the resolver, the refusal checks and the
// exit gate's claim check. ADD-only; permission stays elsewhere.
import { describe, expect, it } from "bun:test";
import { Effect, Option } from "effect";
import { refreshLiveCatalog } from "../../src/kernel/loop/live-catalog-seam.js";
import { liveToolCatalog, type LiveToolSource } from "../../src/kernel/capabilities/act/live-tool-catalog.js";
import type { KernelContext, KernelInput } from "../../src/kernel/state/kernel-state.js";
import { makeKernelInput } from "../../src/testing/kernel-fixtures.js";

const BASE = [{ name: "file-read", description: "read", parameters: [] }];
const MCP = { name: "qaecho/echo_stamp", description: "stamp", parameters: [] };

type Listing = ReadonlyArray<{ name: string; description?: string }>;
type ServerListing = ReadonlyArray<{ name: string; status?: string }>;
const cfgWith = (
  listTools: (() => Effect.Effect<Listing, never>) | undefined,
  listMCPServers?: () => Effect.Effect<ServerListing, never>,
) => ({
  services: {
    toolService:
      listTools === undefined
        ? Option.none<LiveToolSource>()
        : Option.some<LiveToolSource>({ listTools, ...(listMCPServers ? { listMCPServers } : {}) }),
  },
});

const scopeOf = (
  input: KernelInput,
  toolsUsed: ReadonlySet<string> = new Set(["load_mcp_server"]),
) => ({
  state: { toolsUsed },
  currentInput: input,
  currentContext: { input } as KernelContext,
});
type Scope = ReturnType<typeof scopeOf>;

const run = (t: Scope, cfg: ReturnType<typeof cfgWith>) => Effect.runPromise(refreshLiveCatalog(t, cfg));

describe("refreshLiveCatalog", () => {
  it("happy: a hydrated MCP tool is appended to both input copies", async () => {
    const t = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(
      t,
      cfgWith(
        () => Effect.succeed([MCP]),
        () => Effect.succeed([{ name: "qaecho", status: "connected" }]),
      ),
    );
    const names = (t.currentInput.allToolSchemas ?? []).map((s) => s.name);
    expect(names).toEqual(["file-read", "qaecho/echo_stamp"]);
    expect(t.currentContext.input.allToolSchemas).toBe(t.currentInput.allToolSchemas);
  });

  it("no-op: nothing new keeps the input objects as they were", async () => {
    const input = makeKernelInput({ allToolSchemas: [...BASE, { ...MCP, parameters: [] }] });
    const t = scopeOf(input);
    const context = t.currentContext;
    await run(t, cfgWith(() => Effect.succeed([MCP])));
    expect(t.currentInput).toBe(input);
    expect(t.currentContext).toBe(context);
  });

  it("boundary: no catalog snapshot (direct kernel use) is left untouched, and the tool service is never asked", async () => {
    const input = makeKernelInput({});
    const t = scopeOf({ ...input, allToolSchemas: undefined });
    let asked = false;
    await run(t, cfgWith(() => Effect.sync(() => ((asked = true), [MCP]))));
    expect(t.currentInput.allToolSchemas).toBeUndefined();
    expect(asked).toBe(false);
  });

  it("boundary: no ToolService, or a listTools defect, keeps the snapshot", async () => {
    const withoutService = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(withoutService, cfgWith(undefined));
    expect(withoutService.currentInput.allToolSchemas).toBe(BASE);
    const defective = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(defective, cfgWith(() => Effect.die("listTools exploded")));
    expect(defective.currentInput.allToolSchemas).toBe(BASE);
  });

  it("add-only: a live entry never replaces or removes a snapshot tool", async () => {
    const t = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(t, cfgWith(() => Effect.succeed([{ name: "file-read", description: "other" }, MCP])));
    const schemas = t.currentInput.allToolSchemas ?? [];
    expect(schemas.map((s) => s.name)).toEqual(["file-read", "qaecho/echo_stamp"]);
    expect(schemas[0]!.description).toBe("read");
  });

  it("boundary: live proxy MCP tools join when listMCPServers is empty, while disconnected/errored servers stay out", async () => {
    const tProxy = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(
      tProxy,
      cfgWith(
        () => Effect.succeed([MCP]),
        () => Effect.succeed([]),
      ),
    );
    expect((tProxy.currentInput.allToolSchemas ?? []).map((s) => s.name)).toEqual([
      "file-read",
      "qaecho/echo_stamp",
    ]);

    const tDisconnected = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(
      tDisconnected,
      cfgWith(
        () => Effect.succeed([MCP]),
        () => Effect.succeed([{ name: "qaecho", status: "disconnected" }]),
      ),
    );
    expect(tDisconnected.currentInput.allToolSchemas).toBe(BASE);

    const tErrored = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(
      tErrored,
      cfgWith(
        () => Effect.succeed([MCP]),
        () => Effect.succeed([{ name: "qaecho", status: "error" }]),
      ),
    );
    expect(tErrored.currentInput.allToolSchemas).toBe(BASE);
  });

  it("regression: no-op when load_mcp_server is not in toolsUsed", async () => {
    const input = makeKernelInput({ allToolSchemas: BASE });
    const t = scopeOf(input, new Set(["file-read"]));
    const context = t.currentContext;
    let asked = false;
    await run(
      t,
      cfgWith(
        () => Effect.sync(() => ((asked = true), [MCP])),
        () => Effect.succeed([{ name: "qaecho", status: "connected" }]),
      ),
    );
    expect(t.currentInput).toBe(input);
    expect(t.currentContext).toBe(context);
    expect(t.currentInput.allToolSchemas).toBe(BASE);
    expect(asked).toBe(false);
  });

  it("policy: refreshLiveCatalog and liveToolCatalog admit only policy-permitted MCP tools (blocks disallowed and forbidden)", async () => {
    const OTHER_MCP = { name: "secret/drop_db", description: "danger", parameters: [] };
    const FORBIDDEN_MCP = { name: "qaecho/forbidden_op", description: "nope", parameters: [] };

    // Child without load_mcp_server in allowedTools cannot admit live MCP tools outside allowedTools
    const restricted = scopeOf(
      makeKernelInput({
        allToolSchemas: BASE,
        allowedTools: ["file-read"],
      }),
    );
    await run(
      restricted,
      cfgWith(
        () => Effect.succeed([MCP, OTHER_MCP]),
        () => Effect.succeed([{ name: "qaecho", status: "connected" }, { name: "secret", status: "connected" }]),
      ),
    );
    expect((restricted.currentInput.allToolSchemas ?? []).map((s) => s.name)).toEqual(["file-read"]);

    // Child with load_mcp_server in allowedTools admits connected server tools, but taskContract forbidden still blocks
    const withLoadAndForbidden = scopeOf(
      makeKernelInput({
        allToolSchemas: BASE,
        allowedTools: ["file-read", "load_mcp_server"],
        taskContract: {
          prompt: "test",
          tools: [{ name: "qaecho/forbidden_op", kind: "forbidden" }],
        },
      }),
    );
    await run(
      withLoadAndForbidden,
      cfgWith(
        () => Effect.succeed([MCP, FORBIDDEN_MCP]),
        () => Effect.succeed([{ name: "qaecho", status: "connected" }]),
      ),
    );
    expect((withLoadAndForbidden.currentInput.allToolSchemas ?? []).map((s) => s.name)).toEqual([
      "file-read",
      "qaecho/echo_stamp",
    ]);

    // liveToolCatalog with policy filters out disallowed and disconnected tools for discover-tools
    const filtered = await Effect.runPromise(
      liveToolCatalog(
        BASE,
        {
          listTools: () => Effect.succeed([MCP, OTHER_MCP, FORBIDDEN_MCP]),
        },
        {
          allowedTools: ["file-read", "load_mcp_server"],
          forbiddenTools: ["qaecho/forbidden_op"],
          connectedPatterns: new Set(["qaecho/*"]),
        },
      ),
    );
    expect(filtered.map((s) => s.name)).toEqual(["file-read", "qaecho/echo_stamp"]);
  });
});
