// Run: bun test packages/runtime/tests/unclassified-tool-surface-wiring.test.ts
//
// F6 wiring pin (2026-07-28). `tool-surface-heuristic.test.ts` pins the
// RESOLVER; this pins that the runtime actually feeds it. The two defects it
// covers both live at the runtime seam, not in the resolver:
//
//   1. `reasoning-think.ts` must pass `builtinFloorTools` SEPARATELY. It used to
//      union the `withTools({ builtins })` floor into `relevantTools`, which made
//      the kernel's `hasClassification` ("did a classifier speak?") true on a run
//      where none had — silently disabling the unclassified-run heuristic.
//   2. `think.ts` must pass `taskText`, or the heuristic has nothing to match.
//
// Cutting either one leaves the resolver unit tests fully green, which is
// exactly why this file exists: a mechanism is not wired until cutting the
// wiring fails a test.
//
// RED-ON-CUT (both verified):
//   - reasoning-think.ts: restore `relevantTools: [...classified, ...builtins]`
//     → hasClassification goes true → sql-query hidden → this fails.
//   - think.ts: drop `taskText: input.task` → heuristic gets nothing → fails.
//
// Deliberately uses the `test` provider: the point is the SURFACE the kernel
// computes before any model call, so no live model is needed and the cell is
// deterministic. Note the scenario needs NO leading classifier `json` turn —
// classification is opt-in as of 2026-07-28, so nothing consumes one.
import { describe, it, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { tool } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";

const NOISE = [
  ["slack/post", "Post a message to a Slack channel"],
  ["pagerduty/alert", "Raise a PagerDuty alert for a service"],
  // Enough unrelated MCP tools to put the domain set past the kernel's
  // within-budget rule (15 domain tools are all shown unpruned), so the
  // keyword heuristic + attached budget decide the pruned cell below.
  ...Array.from({ length: 12 }, (_, i) => [`weather/forecast-${i}`, `Forecast the weather for region ${i}`] as const),
  ["geo/geocode", "Convert a street address into latitude and longitude"],
] as const;

interface FirstSurface {
  readonly visible: readonly string[];
  readonly allocation?: {
    readonly mode: string;
    readonly entries: readonly { readonly tool: string; readonly presentation: string }[];
    readonly spent: number;
    readonly budget?: number;
  };
}

/** The FIRST resolved surface of the run (visible names + the allocator's record). */
async function firstSurface(opts?: { readonly toolIndex: false; readonly schemaBudget?: number }): Promise<FirstSurface> {
  const dir = mkdtempSync(join(tmpdir(), "ra-f6-wire-"));
  try {
    const tools = [
      tool("sql-query", "Run a read-only SQL query against the analytics warehouse", {
        params: { input: { type: "string", required: true, description: "query" } },
        handler: () => "answer=42",
      }),
      ...NOISE.map(([n, d]) => {
        const base = tool(n, d, {
          params: {
            input: { type: "string", required: true, description: "Primary query payload for the remote MCP tool" },
            region: { type: "string", required: false, description: "Geographic region or partition selector" },
            format: { type: "string", required: false, description: "Response formatting preference" },
            limit: { type: "number", required: false, description: "Maximum number of records to return" },
            cursor: { type: "string", required: false, description: "Pagination cursor for continuing a query" },
          },
          handler: () => "ok",
        });
        return { ...base, definition: { ...base.definition, source: "mcp" as const } };
      }),
    ];
    let builder = ReactiveAgents.create()
      .withName("f6-wiring")
      .withProvider("test")
      .withModel("test")
      .withTestScenario([{ text: "FINAL ANSWER: 42." }] as never)
      // `builtins` as an ARRAY is the consumer-intent floor — the exact shape
      // that used to be laundered through `relevantTools`.
      .withTools({
        builtins: ["file-write"],
        tools,
        ...(opts?.schemaBudget !== undefined ? { schemaBudget: opts.schemaBudget } : {}),
      } as never)
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(2)
      .withTracing({ dir });
    if (opts !== undefined) builder = builder.withHarness({ toolIndex: opts.toolIndex });
    const agent = await builder.build();

    await agent.run(
      "Use the sql-query tool to run `SELECT answer FROM t` and tell me the value.",
    );
    await agent.dispose();

    for (const f of readdirSync(dir)) {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as { kind?: string } & FirstSurface;
          if (e.kind === "tool-surface-resolved" && Array.isArray(e.visible)) return e;
        } catch {
          /* skip malformed line */
        }
      }
    }
    return { visible: [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the runtime feeds the kernel enough to resolve an unclassified surface", () => {
  it("default (auto): the allocator decides every tool's presentation within the budget", async () => {
    const { visible, allocation } = await firstSurface();

    // Guards against the whole assertion set passing on an empty trace.
    expect(visible.length).toBeGreaterThan(0);
    expect(visible).toContain("sql-query");
    expect(visible).toContain("file-write");

    // Still a surface: no prune here, but every candidate carries an
    // allocator decision, the task-named tool and the builtin floor ship
    // compact on mid tier (<=32_768 ctx, which provider="test" resolves to),
    // and the spend is billed against the default budget.
    expect(allocation?.mode).toBe("auto");
    expect(allocation?.budget).toBe(4000);
    const presentation = new Map((allocation?.entries ?? []).map((e) => [e.tool, e.presentation]));
    expect(presentation.get("sql-query")).toBe("compact");
    expect(presentation.get("file-write")).toBe("compact");
    expect(presentation.has("geo/geocode")).toBe(true);
    expect(allocation?.spent ?? 0).toBeGreaterThan(0);
  }, 20000);

  it("pruned path (index off): a task-named custom tool is visible on the first surface, with no classifier", async () => {
    // The keyword heuristic runs only on the lazy path without the tool
    // index (the deprecated `toolIndex: false` switch / `RA_TOOL_INDEX=0`);
    // that is the path whose wiring this cell pins.
    const { visible } = await firstSurface({ toolIndex: false, schemaBudget: 500 });

    // Guards against the whole assertion set passing on an empty trace.
    expect(visible.length).toBeGreaterThan(0);

    // The load-bearing one. Before the fix this was hidden — the run reached
    // sql-query only by spending an iteration on discover-tools.
    expect(visible).toContain("sql-query");

    // The floor survived the split (rw-9/rw-7, 2026-07-07).
    expect(visible).toContain("file-write");

    // And the surface is still a surface — unrelated MCP tools stay pruned.
    expect(visible).not.toContain("geo/geocode");
  }, 20000);
});

// Effect is imported for parity with the tool() handler typing used across the
// runtime tests; referenced here so the import is not stripped as unused.
void Effect;
