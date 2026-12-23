// Run: bun test packages/reasoning/tests/kernel/seam-assistant-turn-first-turn-examples.test.ts --timeout 15000
//
// QA cycle 2 (PR #531 follow-up): #531 bypassed the text tiers only once a run
// had proved native function calling. On iteration 0 nothing is proved yet, so
// a native-FC model that answers a "plan, do not run it yet" task in prose with
// fenced example calls (`simulate_trigger({...})`) and a clean end_turn still had
// those examples executed. On a native-FC run's first iteration, a clean end of
// turn with zero native calls whose text calls are fenced examples inside prose
// is the model's answer. Taught-grammar protocol blocks (`<tool_use>`), dialect
// markers, and a reply that is nothing but one printed call still extract.
//
// RED-ON-CUT: drop the `firstTurnExamples` branch in `resolveAssistantTurn` ->
// the "prose" cells fail (disposition `mixed`, dialect `pseudo-code`).
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { NativeFCStrategy } from "@reactive-agents/tools";
import { resolveAssistantTurn } from "../../src/kernel/capabilities/reason/assistant-turn.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const SIMULATE: ToolSchema = {
  name: "simulate_trigger",
  description: "Dry-run a trigger",
  parameters: [
    { name: "autonomicId", type: "string", description: "id", required: true },
    { name: "kind", type: "string", description: "kind", required: false },
  ],
};
const UPDATE: ToolSchema = {
  name: "update_autonomic",
  description: "Update an autonomic",
  parameters: [
    { name: "id", type: "string", description: "id", required: true },
    { name: "enabled", type: "boolean", description: "on/off", required: false },
  ],
};

const BARE =
  "Here's the plan, nothing is created yet.\n\n### Step 3 - Dry-Run\n\n```\nsimulate_trigger({\n  autonomicId: \"github-pr-monitor\",\n  kind: \"delta_poll\"\n})\n```\n\n" +
  "### Step 5 - Enable\n\n```\nupdate_autonomic({ id: \"github-pr-monitor\", enabled: true })\n```\n\n**Ready to create it?**";
const JSON_FENCE =
  "Here is what the call would look like:\n\n```json\n{\"name\": \"simulate_trigger\", \"arguments\": {\"autonomicId\": \"a\"}}\n```\n\nShall I run it?";
const TAUGHT = "I will run it now.\n\n<tool_use>\ntool: simulate_trigger\nautonomicId: a\n</tool_use>\n";
const LONE_CALL = "```\nsimulate_trigger({ autonomicId: \"a\" })\n```";

const turn = (content: string, firstTurnExamples: boolean, stopReason = "end_turn") =>
  Effect.runPromise(
    resolveAssistantTurn({
      resolver: new NativeFCStrategy(),
      nativeCalls: [],
      content,
      stopReason,
      surface: [SIMULATE, UPDATE],
      thought: content,
      firstTurnExamples,
    }),
  );

describe("a native-FC first turn never executes fenced examples in a prose answer", () => {
  for (const [label, text] of [["bare fences", BARE], ["json fence", JSON_FENCE]] as const) {
    test(`${label}: iteration 0, clean end_turn, zero native calls => prose, no calls`, async () => {
      const t = await turn(text, true);
      expect(t.meta.disposition).toBe("prose");
      expect(t.meta.callIds).toEqual([]);
      expect(t.meta.consumedSpans).toEqual([]);
      expect(t.meta.deliverableText).toBe(text);
      expect(t.resolution?.result).toEqual({ _tag: "final_answer", content: text });
    });

    test(`${label}: past iteration 0 the text route still resolves it`, async () => {
      const t = await turn(text, false);
      expect(t.resolution?.result._tag).toBe("tool_calls");
      expect(t.meta.source).toBe("text");
    });
  }

  test("genuine text-FC protocol block (taught grammar) still extracts on iteration 0", async () => {
    const t = await turn(TAUGHT, true);
    expect(t.resolution?.result._tag).toBe("tool_calls");
    expect(t.meta.source).toBe("text");
  });

  test("a reply that is only one printed call still extracts on iteration 0", async () => {
    const t = await turn(LONE_CALL, true);
    expect(t.resolution?.result._tag).toBe("tool_calls");
  });

  test("a non-clean stop (max_tokens) still goes through the resolver", async () => {
    const t = await turn(BARE, true, "max_tokens");
    expect(t.resolution?.result._tag).not.toBe("final_answer");
  });
});
