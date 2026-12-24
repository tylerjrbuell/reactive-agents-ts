// Run: bun run repo test packages/reasoning/tests/kernel/live-catalog-seam.test.ts
//
// The pass-start refresh of the run's tool catalog (loop/live-catalog-seam.ts):
// an MCP tool that hydrated mid-run joins `allToolSchemas` on BOTH input copies
// the pass reads, so one catalog backs the resolver, the refusal checks and the
// exit gate's claim check. ADD-only; permission stays elsewhere.
import { describe, expect, it } from "bun:test";
import { Effect, Option } from "effect";
import { refreshLiveCatalog } from "../../src/kernel/loop/live-catalog-seam.js";
import type { LiveToolSource } from "../../src/kernel/capabilities/act/live-tool-catalog.js";
import type { KernelContext, KernelInput } from "../../src/kernel/state/kernel-state.js";
import { makeKernelInput } from "../../src/testing/kernel-fixtures.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import type { ReasoningStep } from "../../src/types/index.js";

const BASE = [{ name: "file-read", description: "read", parameters: [] }];
const MCP = { name: "qaecho/echo_stamp", description: "stamp", parameters: [] };

type Listing = ReadonlyArray<{ name: string; description?: string }>;
const cfgWith = (listTools: (() => Effect.Effect<Listing, never>) | undefined) => ({
  services: { toolService: listTools === undefined ? Option.none<LiveToolSource>() : Option.some<LiveToolSource>({ listTools }) },
});

const LOADED_QAECHO: readonly ReasoningStep[] = [
  makeStep("observation", JSON.stringify({ loaded: true, name: "qaecho", sampleTools: ["qaecho/echo_stamp"] }), {
    observationResult: { success: true, toolName: "load_mcp_server", displayText: "", category: "data", resultKind: "data", preserveOnCompaction: false },
  }),
];
const scopeOf = (input: KernelInput, steps: readonly ReasoningStep[] = LOADED_QAECHO) => ({
  state: { steps },
  currentInput: input,
  currentContext: { input } as KernelContext,
});
type Scope = ReturnType<typeof scopeOf>;

const run = (t: Scope, cfg: ReturnType<typeof cfgWith>) => Effect.runPromise(refreshLiveCatalog(t, cfg));

describe("refreshLiveCatalog", () => {
  it("happy: a hydrated MCP tool is appended to both input copies", async () => {
    const t = scopeOf(makeKernelInput({ allToolSchemas: BASE }));
    await run(t, cfgWith(() => Effect.succeed([MCP])));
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

  it("boundary: a live MCP tool of a server this run did not load stays out of the catalog", async () => {
    const t = scopeOf(makeKernelInput({ allToolSchemas: BASE }), []);
    await run(t, cfgWith(() => Effect.succeed([MCP])));
    expect(t.currentInput.allToolSchemas).toBe(BASE);
  });
});
