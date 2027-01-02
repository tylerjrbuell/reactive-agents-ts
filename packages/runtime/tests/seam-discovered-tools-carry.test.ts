// Run: bun test packages/runtime/tests/seam-discovered-tools-carry.test.ts --timeout 20000
//
// seam: tools discovered with `discover-tools` are carried across chat turns
// (chat/discovered-tools-carry.ts). Every chat turn is a new root run, and a
// root run starts with an empty discovered set, so before this carry the model
// had to rediscover, every turn, a tool it already found. The session now seeds
// turn N+1's run with turn N's discovered set (newest 20 kept); the engine drops
// carried names the run may not use (forbidden / outside allowedTools).
//
// RED-ON-CUT (verified):
//   - start-run.ts: drop `discoveredToolsBinding(...)` from stateBindings ->
//     turn 2 does not offer the tool (buffered + streamed pins fail).
//   - pre-loop-dispatch.ts: drop `pruneDiscoveredTools(...)` -> the name
//     outside allowedTools is reported back and carried (allowedTools pin fails).
//   - run-task-effect.ts / execute-stream.ts: report nothing at run end -> the
//     buffered / streamed pin fails (the session never learns the set).
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { LLMService, TestLLMService, type CompletionRequest, type TestTurn } from "@reactive-agents/llm-provider";
import { rootContext } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { currentDiscoveredToolsStore, tool } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import {
  DISCOVERED_TOOLS_CARRY_LIMIT,
  DiscoveredToolsCarry,
  discoveredToolsBinding,
  pruneDiscoveredTools,
} from "../src/chat/discovered-tools-carry.js";

const CATALOG_ONLY = "pager-alert";

const tools = [
  ["sql-query", "Run a read-only SQL query against the analytics warehouse"],
  ["slack-post", "Post a message to a Slack channel"],
  ["geocode", "Convert a street address into latitude and longitude"],
  [CATALOG_ONLY, "Raise a PagerDuty alert for a service"],
].map(([n, d]) =>
  tool(n!, d!, {
    params: { input: { type: "string", required: true, description: "in" } },
    handler: () => "ok",
  }),
);

function capturing(turns: readonly TestTurn[], captured: CompletionRequest[]): Layer.Layer<LLMService> {
  const base = TestLLMService([...turns]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (r) => (captured.push(r), base.complete(r)),
      stream: (r) => (captured.push(r), base.stream(r)),
    }),
  );
}

const names = (r: CompletionRequest | undefined): readonly string[] => (r?.tools ?? []).map((t) => t.name);

async function makeAgent(turns: readonly TestTurn[], captured: CompletionRequest[], extra: Record<string, unknown> = {}) {
  return ReactiveAgents.create()
    .withName("discovered-carry")
    .withProvider("test")
    .withModel("test-model")
    .withTools({
      builtins: ["file-write"],
      tools,
      adaptive: false,
      disclosure: "discover",
      focusedTools: ["file-write", "sql-query", "slack-post", "geocode"],
      ...extra,
    } as never)
    .withReasoning({ defaultStrategy: "reactive" })
    .withMaxIterations(4)
    .withReplayLLM(capturing(turns, captured))
    .build();
}

const DISCOVER: TestTurn = { text: "Finding a tool.", toolCall: { name: "discover-tools", args: { query: "pagerduty alert" } } } as TestTurn;
const DONE: TestTurn = { text: "FINAL ANSWER: done." } as TestTurn;

/** Run two session turns; return the tools offered on each turn's first request. */
async function twoTurns(
  turns: readonly TestTurn[],
  send: (session: ReturnType<Awaited<ReturnType<typeof makeAgent>>["session"]>, text: string) => Promise<void>,
): Promise<{ turn1: readonly string[]; turn2: readonly string[]; turn1All: readonly string[] }> {
  const captured: CompletionRequest[] = [];
  const agent = await makeAgent(turns, captured);
  try {
    const session = agent.session();
    await send(session, "Raise a PagerDuty alert for the billing service.");
    const turn1End = captured.length;
    await send(session, "Do it again for the search service.");
    return {
      turn1: names(captured[0]),
      turn1All: captured.slice(0, turn1End).flatMap((r) => names(r)),
      turn2: names(captured[turn1End]),
    };
  } finally {
    await agent.dispose();
  }
}

const buffered = async (session: { chat: (m: string, o: { useTools: boolean }) => Promise<unknown> }, text: string) => {
  await session.chat(text, { useTools: true });
};
const streamed = async (session: { runStream: (m: string) => AsyncIterable<unknown> }, text: string) => {
  for await (const _ of session.runStream(text)) {
    // drain
  }
};

describe("seam: discovered tools carry across chat turns", () => {
  it("buffered turns: a tool discovered in turn 1 is offered on turn 2's first request", async () => {
    const r = await twoTurns([DISCOVER, DONE, DONE], buffered as never);
    // Vacuity guards: hidden on a fresh turn, surfaced by discovery in turn 1.
    expect(r.turn1).not.toContain(CATALOG_ONLY);
    expect(r.turn1All).toContain(CATALOG_ONLY);
    expect(r.turn2).toContain(CATALOG_ONLY);
  }, 20000);

  it("streamed turns: a tool discovered in turn 1 is offered on turn 2's first request", async () => {
    const r = await twoTurns([DISCOVER, DONE, DONE], streamed as never);
    expect(r.turn1).not.toContain(CATALOG_ONLY);
    expect(r.turn1All).toContain(CATALOG_ONLY);
    expect(r.turn2).toContain(CATALOG_ONLY);
  }, 20000);

  it("no discovery in turn 1: turn 2's first request offers the same tools as turn 1's", async () => {
    for (const send of [buffered, streamed]) {
      const r = await twoTurns([DONE, DONE], send as never);
      expect(r.turn2).toEqual(r.turn1);
      expect(r.turn2).not.toContain(CATALOG_ONLY);
    }
  }, 20000);

  it("a carried tool outside the run's allowedTools is neither offered nor carried on", async () => {
    const captured: CompletionRequest[] = [];
    const agent = await makeAgent([DONE], captured, { allowedTools: ["sql-query", "slack-post"] });
    try {
      let reported: readonly string[] | undefined;
      await agent.run("Say hello.", {
        discoveredTools: [CATALOG_ONLY, "slack-post"],
        onDiscoveredTools: (n) => {
          reported = n;
        },
      });
      expect(names(captured[0])).not.toContain(CATALOG_ONLY);
      expect(reported).toEqual(["slack-post"]);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

// Tool-schema allocator spec rule 1 (2026-12-01): tools a turn USED, not only
// the ones it discovered, are carried, and a host that rebuilds the session
// (Cortex) restores them through `initialCarriedTools` / `carriedTools()`.
// RED-ON-CUT:
//   - discovered-tools-carry.ts: report the discovered set only (drop the used
//     names) -> the used-tool pins fail (turn 2 hides the tool again).
//   - reactive-agent.ts / chat/engine.ts: drop `initialCarriedTools` -> the
//     rebuilt-session pin fails (iteration 0 hides the restored tool).
const USE_HIDDEN: TestTurn = { text: "Raising it.", toolCall: { name: CATALOG_ONLY, args: { input: "billing" } } } as TestTurn;

describe("seam: used tools and restored names carry across chat turns", () => {
  for (const [label, send] of [["buffered", buffered], ["streamed", streamed]] as const) {
    it(`${label} turns: a tool used (not discovered) in turn 1 is offered on turn 2's first request`, async () => {
      const r = await twoTurns([USE_HIDDEN, DONE, DONE], send as never);
      // Vacuity guard: the tool is hidden on turn 1's first request and never discovered.
      expect(r.turn1).not.toContain(CATALOG_ONLY);
      expect(r.turn2).toContain(CATALOG_ONLY);
    }, 20000);
  }

  it("a rebuilt session restores carried tools: visible at iteration 0 of its first run, readable back", async () => {
    const captured: CompletionRequest[] = [];
    const agent = await makeAgent([DONE], captured);
    try {
      const session = agent.session({ initialCarriedTools: [CATALOG_ONLY] });
      expect(session.carriedTools()).toEqual([CATALOG_ONLY]);
      await session.chat("Raise it again.", { useTools: true });
      expect(names(captured[0])).toContain(CATALOG_ONLY);
      expect(session.carriedTools()).toEqual([CATALOG_ONLY]);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("a session without restored names offers no carried tool (vacuity guard for the rebuild pin)", async () => {
    const captured: CompletionRequest[] = [];
    const agent = await makeAgent([DONE], captured);
    try {
      const session = agent.session();
      expect(session.carriedTools()).toEqual([]);
      await session.chat("Raise it again.", { useTools: true });
      expect(names(captured[0])).not.toContain(CATALOG_ONLY);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("carriedTools() after a turn holds the used tool and no meta-tool", async () => {
    const captured: CompletionRequest[] = [];
    const agent = await makeAgent([USE_HIDDEN, DONE], captured);
    try {
      const session = agent.session();
      await session.chat("Raise a PagerDuty alert.", { useTools: true });
      expect(session.carriedTools()).toEqual([CATALOG_ONLY]);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("a restored name the run may not use is pruned: not offered, not carried on (permission unchanged)", async () => {
    const captured: CompletionRequest[] = [];
    const agent = await makeAgent([DONE], captured, { allowedTools: ["sql-query", "slack-post"] });
    try {
      const session = agent.session({ initialCarriedTools: [CATALOG_ONLY, "slack-post"] });
      await session.chat("Say hello.", { useTools: true });
      expect(names(captured[0])).not.toContain(CATALOG_ONLY);
      expect(session.carriedTools()).toEqual(["slack-post"]);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

describe("seam: discovered-tools carry primitives", () => {
  it("a forbidden carried name is pruned from the run's set; allowed ones stay", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        yield* pruneDiscoveredTools({ registered: new Set(["a", "b", "c"]), allowed: [], forbidden: ["b"] });
        return [...(yield* Ref.get(yield* currentDiscoveredToolsStore))];
      }).pipe(withRunScope(rootContext("prune-forbidden", "agent"), ...discoveredToolsBinding(["a", "b", "gone"]))),
    );
    expect(out).toEqual(["a"]);
  });

  it("the carry keeps the newest 20 names", () => {
    const all = Array.from({ length: 25 }, (_, i) => `t${i}`);
    const carry = new DiscoveredToolsCarry();
    carry.update(all);
    expect(carry.names).toEqual(all.slice(-DISCOVERED_TOOLS_CARRY_LIMIT));
    expect(carry.names).toHaveLength(20);
    expect(new DiscoveredToolsCarry(all).names).toEqual(all.slice(-20));
  });

  it("an empty carry seeds nothing; the report port is always present", () => {
    expect(new DiscoveredToolsCarry().ports().discoveredTools).toBeUndefined();
    expect(discoveredToolsBinding([])).toEqual([]);
    expect(discoveredToolsBinding(undefined)).toEqual([]);
  });
});
