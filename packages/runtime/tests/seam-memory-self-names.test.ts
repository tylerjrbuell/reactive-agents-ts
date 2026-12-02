// Run: bun test packages/runtime/tests/seam-memory-self-names.test.ts --timeout 20000
//
// Seam pins: every memory layer the runtime builds gets `selfNames` (the
// agent's own names: the `.withName()` display name and `persona.name`), so
// the capability-claim filter reads "Jarvis has no file access" as the agent
// speaking about itself and withholds it at recall. `agentId` is never a name
// (it is `<name>-<epoch>`).
//
//   S1 memorySelfNames: trimmed, blanks dropped, case-insensitive duplicates dropped.
//   S2 builder `.withName("Jarvis")`: the seeded claim is filtered at recall and
//      MemoryCapabilityClaimsFiltered fires with its id.
//   S3 builder `persona.name = "Jarvis"` (display name differs): same.
//   S4 control: an agent named "Friday" keeps "Jarvis has no file access"
//      (no event, the claim reaches MemoryRecalled).
//   S5 `.withAgentTool` child: localAgentRuntimeOptions carries persona.name,
//      and the light runtime's memory withholds the persona's claim at recall.
//
// RED-ON-CUT (verified): drop `...selfNamesOverride(options)` from
// buildMemoryLayer (runtime-memory-layer.ts) and S2/S3 fail; drop the
// personaName spread in build-effect.ts and S3 fails; drop it from
// createLightRuntime's createMemoryLayer call (runtime.ts) and S5 fails.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import { MemoryIdSchema, MemoryService, createMemoryLayer, type SemanticEntry } from "@reactive-agents/memory";
import { ReactiveAgents } from "../src/builder.js";
import { createLightRuntime } from "../src/runtime.js";
import { memorySelfNames } from "../src/runtime-memory-layer.js";
import { localAgentRuntimeOptions } from "../src/builder/build-effect/local-agent-tools.js";

const BASE = mkdtempSync(join(tmpdir(), "ra-memory-self-names-"));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const CLAIM = "Jarvis has no file access.";
const CLAIM_ID = "sem-jarvis-claim";

const claimEntry = (agentId: string): SemanticEntry => {
  const now = new Date();
  return {
    id: Schema.decodeSync(MemoryIdSchema)(CLAIM_ID),
    agentId,
    content: CLAIM,
    summary: CLAIM,
    importance: 0.9,
    verified: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
    accessCount: 0,
    lastAccessedAt: now,
  };
};

/** Store the claim in the agent's memory db with no selfNames (a plain write). */
const seedClaim = (dbPath: string, agentId: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const memory = yield* MemoryService;
      yield* memory.storeSemantic(claimEntry(agentId));
    }).pipe(Effect.provide(createMemoryLayer("1", { agentId, dbPath })), Effect.scoped),
  );

interface RecallOutcome {
  readonly filteredSemanticIds: readonly string[];
  readonly recalledSummaries: readonly string[];
}

/** Build the agent over a seeded db, run once, collect the recall events. */
const runSeeded = async (
  slug: string,
  configure: (b: ReturnType<typeof ReactiveAgents.create>) => ReturnType<typeof ReactiveAgents.create>,
): Promise<RecallOutcome> => {
  const dbPath = join(BASE, `${slug}.db`);
  const agentId = `${slug}-agent`;
  await seedClaim(dbPath, agentId);
  const agent = await configure(ReactiveAgents.create())
    .withAgentId(agentId)
    .withProvider("test")
    .withTestScenario([{ text: "Done." }])
    .withMemory({ dbPath })
    .build();
  const filteredSemanticIds: string[] = [];
  const recalledSummaries: string[] = [];
  await agent.subscribe((event: AgentEvent) => {
    if (event._tag === "Custom" && event.type === "MemoryCapabilityClaimsFiltered") {
      const payload = event.payload as { semanticIds?: readonly string[] };
      filteredSemanticIds.push(...(payload.semanticIds ?? []));
    }
    if (event._tag === "MemoryRecalled") {
      for (const item of event.items) recalledSummaries.push(item.summary);
    }
  });
  try {
    await agent.run("Say done.");
  } finally {
    await agent.dispose();
  }
  return { filteredSemanticIds, recalledSummaries };
};

describe("memorySelfNames", () => {
  it("S1 trims, drops blanks and case-insensitive duplicates, keeps order", () => {
    expect(memorySelfNames({ agentDisplayName: " Jarvis ", personaName: "jarvis" })).toEqual(["Jarvis"]);
    expect(memorySelfNames({ agentDisplayName: "Assistant", personaName: "Jarvis" })).toEqual(["Assistant", "Jarvis"]);
    expect(memorySelfNames({ agentDisplayName: "  ", personaName: undefined })).toEqual([]);
    expect(memorySelfNames({})).toEqual([]);
  });
});

describe("builder agents pass their own names to memory", () => {
  it("S2 .withName('Jarvis'): the claim is filtered at recall and the event fires", async () => {
    const out = await runSeeded("named", (b) => b.withName("Jarvis"));
    expect(out.filteredSemanticIds).toEqual([CLAIM_ID]);
    expect(out.recalledSummaries.some((s) => s.includes("Jarvis has no file access"))).toBe(false);
  }, 20000);

  it("S3 persona.name 'Jarvis' with another display name: same", async () => {
    const out = await runSeeded("persona", (b) => b.withName("assistant-bot").withPersona({ name: "Jarvis", role: "Helper" }));
    expect(out.filteredSemanticIds).toEqual([CLAIM_ID]);
    expect(out.recalledSummaries.some((s) => s.includes("Jarvis has no file access"))).toBe(false);
  }, 20000);

  it("S4 control: an agent named 'Friday' keeps another name's claim", async () => {
    const out = await runSeeded("control", (b) => b.withName("Friday"));
    expect(out.filteredSemanticIds).toEqual([]);
    expect(out.recalledSummaries.some((s) => s.includes("Jarvis has no file access"))).toBe(true);
  }, 20000);
});

describe(".withAgentTool children pass their own names to memory", () => {
  it("S5 persona.name reaches the light runtime's memory and filters recall", async () => {
    const options = localAgentRuntimeOptions(
      { name: "helper", persona: { name: "Jarvis", role: "Helper" } },
      {},
      { childAgentId: "sub-helper-1", memoryAgentId: "sub-parent-helper" },
    );
    expect(options.agentDisplayName).toBe("helper");
    expect(options.personaName).toBe("Jarvis");

    // Memory is off here, so the store is an in-process db: seed and recall
    // inside one scope of the child's own runtime layer.
    const runtime = createLightRuntime(options);
    const context = await Effect.runPromise(
      Effect.gen(function* () {
        const memory = yield* MemoryService;
        yield* memory.storeSemantic(claimEntry("sub-parent-helper"));
        const recall = yield* memory.bootstrap("sub-parent-helper");
        return recall.semanticContext;
      }).pipe(Effect.provide(runtime), Effect.scoped),
    );
    expect(context).not.toContain("Jarvis has no file access");
  }, 20000);
});
