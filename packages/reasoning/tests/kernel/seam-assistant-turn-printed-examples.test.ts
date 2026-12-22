// Run: bun test packages/reasoning/tests/kernel/seam-assistant-turn-printed-examples.test.ts --timeout 15000
//
// QA 2026-12-22, trace 01MAFV5KG6R7Q2JZGNEXKNC3QE: claude-sonnet-4-6 called
// `list_autonomics` natively on iteration 0, then answered a "do not create it
// yet" task in prose with BARE fenced examples (`simulate_trigger({...})`,
// `update_autonomic({...})`) and a clean end_turn. The text tiers read both
// examples as calls and ran them, then spiralled in the unresolved-tool-call
// guard. Once a run has proved native function calling, a clean end of turn
// with zero native calls is the model's answer.
//
// The control is the cogito:8b replay in seam-assistant-turn.test.ts: its first
// printed call comes BEFORE any native call, so the text route still runs.
//
// RED-ON-CUT: drop the `provedNative` bypass in `resolveAssistantTurn` -> the
// "prose" cells fail (disposition `mixed`, dialect `pseudo-code`).
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { NativeFCStrategy } from "@reactive-agents/tools";
import {
  provedNativeCalling,
  resolveAssistantTurn,
} from "../../src/kernel/capabilities/reason/assistant-turn.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import type { AssistantTurnMeta } from "../../src/kernel/capabilities/reason/assistant-turn.js";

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
const TS_FENCE = BARE.replaceAll("```\n", "```ts\n").replace(/```ts\n(?=\n|$)/g, "```\n");

const turn = (content: string, provedNative: boolean, stopReason = "end_turn") =>
  Effect.runPromise(
    resolveAssistantTurn({
      resolver: new NativeFCStrategy(),
      nativeCalls: [],
      content,
      stopReason,
      surface: [SIMULATE, UPDATE],
      thought: content,
      provedNative,
    }),
  );

describe("a run that proved native calling never executes printed examples", () => {
  for (const [label, text] of [["bare fences (the live trace)", BARE], ["ts fences", TS_FENCE]] as const) {
    test(`${label}: clean end_turn, zero native calls => prose, no calls`, async () => {
      const t = await turn(text, true);
      expect(t.meta.disposition).toBe("prose");
      expect(t.meta.callIds).toEqual([]);
      expect(t.meta.consumedSpans).toEqual([]);
      expect(t.meta.deliverableText).toBe(text);
      expect(t.resolution?.result).toEqual({ _tag: "final_answer", content: text });
    });

    test(`${label}: before native calling is proved, the text route still resolves it`, async () => {
      const t = await turn(text, false);
      expect(t.resolution?.result._tag).toBe("tool_calls");
      expect(t.meta.source).toBe("text");
    });
  }

  test("a non-clean stop (max_tokens) still goes through the resolver", async () => {
    const t = await turn(BARE, true, "max_tokens");
    expect(t.resolution?.result._tag).not.toBe("final_answer");
  });

  test("native calls on the turn are unaffected by the flag", async () => {
    const t = await Effect.runPromise(
      resolveAssistantTurn({
        resolver: new NativeFCStrategy(),
        nativeCalls: [{ id: "c1", name: "simulate_trigger", input: "{\"autonomicId\":\"a\"}" }],
        content: BARE,
        stopReason: "tool_use",
        surface: [SIMULATE, UPDATE],
        thought: BARE,
        provedNative: true,
      }),
    );
    expect(t.meta.source).toBe("native");
    expect(t.meta.callIds).toEqual(["c1"]);
  });
});

describe("provedNativeCalling reads the run's steps, not the last dialect", () => {
  const stepWith = (assistantTurn: AssistantTurnMeta) => makeStep("thought", "t", { assistantTurn });
  const nativeCalls: AssistantTurnMeta = {
    disposition: "calls", consumedSpans: [], callIds: ["c"], deliverableText: "", source: "native", dialect: "native-fc",
  };
  const textCalls: AssistantTurnMeta = {
    disposition: "mixed", consumedSpans: [{ start: 0, end: 1 }], callIds: ["pseudo_1"], deliverableText: "x", source: "text", dialect: "pseudo-code",
  };

  test("an earlier native-call thought proves it, even after a text turn", () => {
    expect(provedNativeCalling([stepWith(nativeCalls), stepWith(textCalls)], "native-fc")).toBe(true);
  });
  test("only text-extracted calls (cogito order) prove nothing", () => {
    expect(provedNativeCalling([stepWith(textCalls)], "native-fc")).toBe(false);
  });
  test("the text-parse driver never qualifies", () => {
    expect(provedNativeCalling([stepWith(nativeCalls)], "text-parse")).toBe(false);
  });
  test("no steps", () => {
    expect(provedNativeCalling([], "native-fc")).toBe(false);
  });
});
