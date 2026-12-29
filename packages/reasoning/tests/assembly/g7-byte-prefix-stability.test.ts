// Run: bun run repo test packages/reasoning/tests/assembly/g7-byte-prefix-stability.test.ts
//
// G7 gate: `tools` + `system` + every persisted message of request N is a byte
// prefix of request N+1. Per-turn content (the goal, the standing frame, the
// plan, the resource meter) rides only in the trailing request-only message.
// Any changed prefix byte forces a full KV-cache prefill on a local model.
// Driven through the real fromKernelState -> project() path, no mocks.
//
// RED-ON-CUT: merge the tail back into the trailing user message, or put the
// `Goal:` line back in the system prompt, and the clean/session cells fail.
import { describe, expect, it } from "bun:test";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project, type AssemblyInput } from "../../src/assembly/project.js";
import type { ProviderRequest } from "../../src/assembly/types.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";
import { makeKernelState } from "../../src/testing/kernel-fixtures.js";
import {
  assertByteStablePrefix,
  checkByteStablePrefix,
  isRequestTail,
  persistedMessages,
} from "./g7-prefix-checker.js";

type Msg = KernelState["messages"][number];

const SYSTEM = "You are a careful assistant.";
const TOOLS = { schemas: [{ name: "file-read", description: "Read a file", parameters: [] }] };

const user = (content: string): Msg => ({ role: "user", content });
const call = (id: string): Msg => ({
  role: "assistant",
  content: "",
  toolCalls: [{ id, name: "file-read", arguments: { path: `${id}.txt` } }],
});
const result = (id: string): Msg => ({ role: "tool_result", toolCallId: id, toolName: "file-read", content: `contents of ${id}` });

/** One request: the kernel's own state-to-assembly path, then project(). */
function requestFor(
  messages: readonly Msg[],
  iteration: number,
  task: string,
  tweak: (input: AssemblyInput) => AssemblyInput = (i) => i,
  currentTurnText?: string,
): ProviderRequest {
  const state = makeKernelState({ messages: [...messages], iteration });
  const input = fromKernelState(
    state, CONTEXT_PROFILES.mid, { system: SYSTEM }, TOOLS, task,
    undefined, "native-fc", undefined, undefined, undefined, currentTurnText,
  );
  return project(tweak(input)).request;
}

/** Thread of `n` tool round-trips after the opening user turn. */
const thread = (task: string, n: number): Msg[] => [
  user(task),
  ...Array.from({ length: n }, (_, i) => [call(`c${i}`), result(`c${i}`)]).flat(),
];

describe("G7: request N is a byte prefix of request N+1", () => {
  it("clean multi-turn: every iteration extends the previous request", () => {
    const task = "Read a.txt and report.";
    const reqs = [0, 1, 2, 3].map((n) => requestFor(thread(task, n), n, task));
    for (let i = 1; i < reqs.length; i++) assertByteStablePrefix(reqs[i - 1]!, reqs[i]!);
    // Turn 0 is a real case: the sole user message is never rewritten.
    expect(persistedMessages(reqs[0]!)).toHaveLength(1);
    expect(reqs[0]!.messages.at(-1)).toBeDefined();
    expect(isRequestTail(reqs[3]!.messages.at(-1)!)).toBe(true);
  });

  it("the goal never enters the system prompt", () => {
    const task = "Summarise the quarterly report in UNIQUE-GOAL-TOKEN terms.";
    const r = requestFor(thread(task, 1), 1, task);
    expect(r.systemPrompt).not.toContain("UNIQUE-GOAL-TOKEN");
    expect(r.systemPrompt).not.toContain("Goal:");
    expect(JSON.stringify(r.messages.at(-1)!.content)).toContain("Goal: Summarise");
  });

  it("goal_state, prior context and meter updates change only the tail", () => {
    const task = "Count the lines in ./input.txt and write the count.";
    const volatile = (n: number) => (i: AssemblyInput): AssemblyInput => ({
      ...i,
      log: i.log.append({ kind: "goal_state", remaining: n === 0 ? ["read the file", "write the count"] : ["write the count"] }),
      priorContext: `Earlier pass ${n} selected the two-step approach.`,
      resourceMeter: `Meter: ctx ${n}%, ${9 - n}/10 iters left`,
    });
    const reqs = [0, 1, 2].map((n) => requestFor(thread(task, n), n, task, volatile(n)));
    for (let i = 1; i < reqs.length; i++) {
      assertByteStablePrefix(reqs[i - 1]!, reqs[i]!);
      expect(JSON.stringify(reqs[i]!.messages.at(-1)!.content)).toContain("Remaining steps:");
    }
    // The tail itself does differ, which is exactly why it must stay out of the prefix.
    expect(JSON.stringify(reqs[0]!.messages.at(-1))).not.toBe(JSON.stringify(reqs[1]!.messages.at(-1)));
  });

  it("session chat: a new turn goal and context extend the previous request", () => {
    const turn1 = "check the config";
    const turn2 = "now check health";
    const t1 = [user(turn1), call("c1"), result("c1")];
    // Next chat turn: the carried turns are flagged `sessionTurn`, the live turn is the goal.
    const carried: Msg[] = [
      { role: "user", content: turn1, sessionTurn: true },
      call("c1"),
      result("c1"),
      { role: "assistant", content: "The port is 3000.", sessionTurn: true },
    ];
    const t2 = [...carried, user(turn2)];
    const t3 = [...t2, call("c2"), result("c2")];
    const r1 = requestFor(t1, 1, turn1);
    const r2 = requestFor(t2, 0, turn2, (i) => ({ ...i, priorContext: "Carried: the port is 3000." }));
    const r3 = requestFor(t3, 1, turn2, (i) => ({ ...i, priorContext: "Carried: the port is 3000." }));
    assertByteStablePrefix(r1, r2);
    assertByteStablePrefix(r2, r3);
    // The per-turn goal differs between r1 and r2, in the tail only.
    expect(JSON.stringify(r1.messages.at(-1)!.content)).toContain(`Goal: ${turn1}`);
    expect(JSON.stringify(r2.messages.at(-1)!.content)).toContain(`Goal: ${turn2}`);
    expect(r1.systemPrompt).toBe(r2.systemPrompt);
  });

  it("session chat with history inlined in the task: the turn text varies, system and prefix hold", () => {
    const hist = (turn: string) => `User: earlier question\nAssistant: earlier answer\n--- Current message ---\n${turn}`;
    const a = requestFor([user(hist("first"))], 0, hist("first"), (i) => i, "first");
    const b = requestFor([user(hist("first")), call("c1"), result("c1")], 1, hist("first"), (i) => i, "first");
    assertByteStablePrefix(a, b);
    expect(a.systemPrompt).not.toContain("first");
  });

  it("a compaction or config-change boundary is exempt for the thread, not for tools or system", () => {
    const task = "Read a.txt and report.";
    const prev = requestFor(thread(task, 2), 2, task);
    const rewritten = requestFor([user("Summary of earlier work."), ...thread(task, 3).slice(1)], 3, task);
    expect(checkByteStablePrefix(prev, rewritten)).not.toEqual([]);
    expect(checkByteStablePrefix(prev, rewritten, { boundary: true })).toEqual([]);
    expect(checkByteStablePrefix(prev, { ...rewritten, systemPrompt: `${rewritten.systemPrompt}!` }, { boundary: true }))
      .toEqual(["system prompt changed"]);
  });
});

describe("G7 negative control: the checker fails on a changed prefix byte", () => {
  const task = "Read a.txt and report.";
  const prev = requestFor(thread(task, 1), 1, task);
  const next = requestFor(thread(task, 2), 2, task);

  it("baseline pair passes", () => {
    expect(checkByteStablePrefix(prev, next)).toEqual([]);
  });

  it("fails when one byte of an earlier message changes", () => {
    const first = next.messages[0]!;
    const mutated: ProviderRequest = {
      ...next,
      messages: [{ ...first, content: `${String(first.content)}.` } as typeof first, ...next.messages.slice(1)],
    };
    expect(checkByteStablePrefix(prev, mutated)).toEqual(["persisted message 0 changed"]);
    expect(() => assertByteStablePrefix(prev, mutated)).toThrow("persisted message 0 changed");
  });

  it("fails when one byte of the system prompt changes", () => {
    const mutated: ProviderRequest = { ...next, systemPrompt: `${next.systemPrompt}.` };
    expect(checkByteStablePrefix(prev, mutated)).toEqual(["system prompt changed"]);
    expect(() => assertByteStablePrefix(prev, mutated)).toThrow("system prompt changed");
  });

  it("fails when the tail is merged into the opening user message (the pre-G7 shape)", () => {
    const tail = prev.messages.at(-1)!;
    const merged: ProviderRequest = {
      ...next,
      messages: [
        { ...next.messages[0]!, content: `${String(next.messages[0]!.content)}\n\n${String(tail.content)}` } as (typeof next.messages)[number],
        ...next.messages.slice(1),
      ],
    };
    expect(checkByteStablePrefix(prev, merged)).toContain("persisted message 0 changed");
  });
});
