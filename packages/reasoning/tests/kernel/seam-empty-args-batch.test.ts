// Run: bun test packages/reasoning/tests/kernel/seam-empty-args-batch.test.ts --timeout 20000
//
// A turn whose EVERY tool call has empty arguments although the tools require
// some is one model fault, not N failed calls. Owner trace
// 01M7MXP263N44MPM6B85D2H4JZ: shell-execute {} and todo {} at iter 0, then
// shell-execute {} again at iter 1, each burning a turn on a per-call "missing
// parameter" error. The gate (decide/empty-args-batch.ts, wired in
// gateTurnToolCalls) now refuses the whole batch: every call is answered in the
// thread and ONE corrective line (`errorRecovery`) names each tool, its required
// parameters and an example call.
//
// RED-ON-CUT: make `emptyArgsRefusals` return [] -> (a) and (b) fail (the empty
// calls reach the tool and nothing teaches the shape).
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Ref } from "effect";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import {
  MAX_CONSECUTIVE_EMPTY_ARGS_TURNS,
  emptyArgsAbort,
  emptyArgsGuidance,
  emptyArgsRefusals,
  exampleCallOf,
} from "../../src/kernel/capabilities/decide/empty-args-batch.js";
import { priorEmptyArgsTurns, refusalSteps } from "../../src/kernel/capabilities/decide/tool-call-refusals.js";
import { blockedCallSteps } from "../../src/kernel/utils/observation-helpers.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput, KernelMessage } from "../../src/kernel/state/kernel-state.js";

const SHELL: ToolSchema = {
  name: "shell-execute",
  description: "Run an allowed shell command",
  parameters: [{ name: "command", type: "string", required: true }],
};
const TODO: ToolSchema = {
  name: "todo",
  description: "Track a checklist",
  parameters: [{ name: "action", type: "string", required: true, enum: ["add", "start", "done", "list"] }, { name: "text", type: "string", required: false }],
};
const SEARCH: ToolSchema = {
  name: "web-search",
  description: "Search the web",
  parameters: [{ name: "query", type: "string", required: true }],
};
const CRYPTO_PRICE: ToolSchema = {
  name: "crypto-price",
  description: "Get crypto prices",
  parameters: [{ name: "coins", type: "array", required: true }],
};

type GuardEvent = Extract<AgentEvent, { _tag: "GuardFiredEmitted" }>;
type ExchangeEvent = Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;

async function run(input: KernelInput, turns: TestTurn[], maxIterations = 6) {
  const executed: string[] = [];
  const tools = mockToolServiceLayer({
    execute: (req) =>
      Effect.sync(() => {
        executed.push(req.toolName);
        return { success: true, result: { ok: true } };
      }),
  });
  const { pass, events } = await Effect.runPromise(
    Effect.gen(function* () {
      const log = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(log, (xs) => [...xs, ev]));
      const pass = yield* runPass(reactKernel, input, { maxIterations, strategy: "reactive", kernelType: "react", taskId: "empty-args" });
      return { pass, events: yield* Ref.get(log) };
    }).pipe(Effect.provide(Layer.mergeAll(makeObservableLLM().pipe(Layer.provide(TestLLMServiceLayer(turns))), tools, EventBusLive))),
  );
  const refusals = events.filter((e): e is GuardEvent => e._tag === "GuardFiredEmitted" && e.guard === "tool-gate");
  const exchanges = events.filter((e): e is ExchangeEvent => e._tag === "LLMExchangeEmitted");
  return { pass, executed, refusals, exchanges };
}

const resultFor = (messages: readonly KernelMessage[], id: string) =>
  messages.find((m): m is Extract<KernelMessage, { role: "tool_result" }> => m.role === "tool_result" && m.toolCallId === id);

describe("empty-argument batch is one model fault", () => {
  it("(a) trace 01M7MXP263N44MPM6B85D2H4JZ: {} calls are refused, answered, and one corrective line reaches the model", async () => {
    const { pass, executed, refusals } = await run(
      { task: "Check the repo", availableToolSchemas: [SHELL, TODO, SEARCH] },
      [
        { toolCalls: [{ id: "c1", name: "shell-execute", args: {} }, { id: "c2", name: "todo", args: {} }] },
        // Fires only when the corrective guidance reached the model's next request.
        { match: "Your last calls had no arguments", toolCall: { id: "c3", name: "shell-execute", args: { command: "ls" } } },
        { text: "FINAL ANSWER: listed the repo." },
      ],
    );
    // Neither empty call reached a tool; only the corrected call ran.
    expect(executed).toEqual(["shell-execute"]);
    expect(refusals.map((e) => (e.metadata as { kind: string }).kind)).toEqual(["empty-args", "empty-args"]);
    expect(resultFor(pass.messages, "c1")?.content).toContain("shell-execute was not run: it had no arguments (required: command)");
    expect(resultFor(pass.messages, "c1")?.content).toContain('shell-execute({"command":"<command>"})');
    expect(resultFor(pass.messages, "c2")?.content).toContain("todo was not run: it had no arguments (required: action)");
    expect(resultFor(pass.messages, "c2")?.content).toContain('todo({"action":"add"})');
    expect(resultFor(pass.messages, "c2")?.content).toContain("add | start | done | list");
    expect(pass.output).toContain("listed the repo");
  }, 20000);

  it("(b) a batch with one non-empty call is not this fault: it runs as usual", async () => {
    const { executed, refusals } = await run(
      { task: "Check the repo", availableToolSchemas: [SHELL, SEARCH] },
      [
        { toolCalls: [{ id: "c1", name: "shell-execute", args: {} }, { id: "c2", name: "web-search", args: { query: "x" } }] },
        { text: "FINAL ANSWER: done." },
      ],
    );
    expect(refusals).toEqual([]);
    expect(executed).toEqual(["shell-execute", "web-search"]);
  }, 20000);

  it("(c) trace 01MA3A10S64KCF5AV1G3X65RRH / repeated empty-args batches escalate guidance and show non-empty array example", async () => {
    const { pass, executed, refusals, exchanges } = await run(
      { task: "Get BTC price", availableToolSchemas: [CRYPTO_PRICE] },
      [
        { toolCalls: [{ id: "c1", name: "crypto-price", args: {} }] },
        // Turn 1 sees single-turn guidance with non-empty array placeholder, still sends empty args.
        { match: "Your last calls had no arguments", toolCalls: [{ id: "c2", name: "crypto-price", args: {} }] },
        // Turn 2 must receive escalated repeat-batch guidance before recovering.
        { match: "2 turns in a row", toolCall: { id: "c3", name: "crypto-price", args: { coins: ["BTC"] } } },
        { text: "FINAL ANSWER: BTC price fetched." },
      ],
    );
    expect(executed).toEqual(["crypto-price"]);
    expect(refusals.map((e) => (e.metadata as { kind: string }).kind)).toEqual(["empty-args", "empty-args"]);
    expect(resultFor(pass.messages, "c1")?.content).toContain('crypto-price({"coins":["<coins>"]})');
    expect(resultFor(pass.messages, "c1")?.content).not.toContain('{"coins":[]}');
    const turn1Text = exchanges[1]?.messages.map((m) => m.content).join("\n") ?? "";
    const turn2Text = exchanges[2]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(turn1Text).toContain('Your last calls had no arguments, so none ran: call crypto-price with coins, e.g. crypto-price({"coins":["<coins>"]}).');
    expect(turn2Text).toContain("You have sent empty tool arguments 2 turns in a row");
    expect(turn2Text).toContain('crypto-price({"coins":["<coins>"]})');
    expect(pass.output).toContain("BTC price fetched");
  }, 20000);

  it("(d) 3 consecutive empty-arg-only refusal turns fast-fail cleanly instead of burning maxIterations", async () => {
    const { pass, executed, refusals, exchanges } = await run(
      { task: "Get BTC price", availableToolSchemas: [CRYPTO_PRICE] },
      [
        { toolCalls: [{ id: "c1", name: "crypto-price", args: {} }] },
        { toolCalls: [{ id: "c2", name: "crypto-price", args: {} }] },
        { toolCalls: [{ id: "c3", name: "crypto-price", args: {} }] },
        { toolCalls: [{ id: "c4", name: "crypto-price", args: {} }] },
        { toolCalls: [{ id: "c5", name: "crypto-price", args: {} }] },
        { toolCalls: [{ id: "c6", name: "crypto-price", args: {} }] },
      ],
    );
    expect(executed).toEqual([]);
    expect(refusals).toHaveLength(3);
    expect(exchanges).toHaveLength(3);
    expect(pass.state.status).toBe("failed");
    expect(pass.state.error).toContain("crypto-price");
    expect(pass.state.error).toContain("3 consecutive turns");
    expect(resultFor(pass.messages, "c3")?.content).toContain("crypto-price was not run: it had no arguments");
  }, 20000);

  it("(e) progress (a real tool call) resets the empty-arg streak so later recovery still succeeds", async () => {
    const { pass, executed, refusals } = await run(
      { task: "Check repo then price", availableToolSchemas: [SHELL, CRYPTO_PRICE] },
      [
        { toolCalls: [{ id: "c1", name: "crypto-price", args: {} }] },
        { toolCalls: [{ id: "c2", name: "crypto-price", args: {} }] },
        // Progress: a valid tool call resets the consecutive empty-arg streak.
        { toolCall: { id: "c3", name: "shell-execute", args: { command: "ls" } } },
        // Must NOT abort here: streak restarted at 1 after shell-execute ran.
        { toolCalls: [{ id: "c4", name: "crypto-price", args: {} }] },
        { match: "Your last calls had no arguments", toolCall: { id: "c5", name: "crypto-price", args: { coins: ["BTC"] } } },
        { text: "FINAL ANSWER: done after reset." },
      ],
      8,
    );
    expect(executed).toEqual(["shell-execute", "crypto-price"]);
    expect(refusals).toHaveLength(3);
    expect(pass.state.status).toBe("done");
    expect(pass.output).toContain("done after reset");
  }, 20000);
});

describe("emptyArgsRefusals / emptyArgsGuidance (unit)", () => {
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });

  it("refuses only when every call is empty AND its tool requires arguments", () => {
    const schemas = [SHELL, TODO, { name: "pulse", description: "p", parameters: [{ name: "question", type: "string", required: false }] } satisfies ToolSchema];
    expect(emptyArgsRefusals(schemas, [call("a", "shell-execute", {}), call("b", "todo", {})]).map((r) => r.call.id)).toEqual(["a", "b"]);
    expect(emptyArgsRefusals(schemas, [call("a", "shell-execute", {}), call("b", "todo", { action: "list" })])).toEqual([]);
    expect(emptyArgsRefusals(schemas, [call("a", "pulse", {})])).toEqual([]); // nothing required
    expect(emptyArgsRefusals(schemas, [call("a", "ghost", {})])).toEqual([]); // tool not on the surface
    expect(emptyArgsRefusals(schemas, [])).toEqual([]);
  });

  it("a required parameter with a default is not missing", () => {
    const withDefault: ToolSchema = { name: "t", description: "t", parameters: [{ name: "mode", type: "string", required: true, default: "fast" }] };
    expect(emptyArgsRefusals([withDefault], [call("a", "t", {})])).toEqual([]);
  });

  it("the guidance names each distinct tool once, with its required params and an example", () => {
    const refused = emptyArgsRefusals([SHELL, TODO], [call("a", "shell-execute", {}), call("b", "todo", {}), call("c", "shell-execute", {})]);
    expect(emptyArgsGuidance(refused, [SHELL, TODO])).toBe(
      'Your last calls had no arguments, so none ran: call shell-execute with command, e.g. shell-execute({"command":"<command>"}); call todo with action, e.g. todo({"action":"add"}).',
    );
    expect(emptyArgsGuidance([], [SHELL])).toBeUndefined();
    expect(exampleCallOf(SEARCH)).toBe('web-search({"query":"<query>"})');
  });

  it("exampleCallOf emits a non-empty placeholder array for required array params and refusals include JSON example + enum hints", () => {
    expect(exampleCallOf(CRYPTO_PRICE)).toBe('crypto-price({"coins":["<coins>"]})');
    const [cryptoRefusal] = emptyArgsRefusals([CRYPTO_PRICE], [call("a", "crypto-price", {})]);
    expect(cryptoRefusal?.reason).toContain('crypto-price({"coins":["<coins>"]})');
    expect(cryptoRefusal?.reason).not.toContain("[]");

    const [todoRefusal] = emptyArgsRefusals([TODO], [call("b", "todo", {})]);
    expect(todoRefusal?.reason).toContain("it had no arguments (required: action)");
    expect(todoRefusal?.reason).toContain('todo({"action":"add"})');
    expect(todoRefusal?.reason).toContain("add | start | done | list");
  });

  it("emptyArgsGuidance escalates wording when consecutiveEmptyTurns >= 2", () => {
    const refused = emptyArgsRefusals([TODO], [call("a", "todo", {})]);
    const single = emptyArgsGuidance(refused, [TODO], { consecutiveEmptyTurns: 1 });
    const escalated = emptyArgsGuidance(refused, [TODO], { consecutiveEmptyTurns: 2 });
    expect(single).toBe('Your last calls had no arguments, so none ran: call todo with action, e.g. todo({"action":"add"}).');
    expect(escalated).toContain("2 turns in a row");
    expect(escalated).toContain('todo({"action":"add"})');
    expect(escalated).toContain("add | start | done | list");
    expect(escalated).toContain("answer directly");
  });

  it("priorEmptyArgsTurns groups multi-call turns by iteration and resets on any non-empty-args observation", () => {
    const turn0 = refusalSteps(emptyArgsRefusals([SHELL, TODO], [call("a", "shell-execute", {}), call("b", "todo", {})]), 0);
    const turn1 = refusalSteps(emptyArgsRefusals([SHELL], [call("c", "shell-execute", {})]), 1);
    const normalCall = blockedCallSteps(call("d", "shell-execute", { command: "ls" }), "ok", true);
    expect(priorEmptyArgsTurns([])).toBe(0);
    expect(priorEmptyArgsTurns(turn0)).toBe(1);
    expect(priorEmptyArgsTurns([...turn0, ...turn1])).toBe(2);
    expect(priorEmptyArgsTurns([...turn0, ...normalCall])).toBe(0);
    expect(priorEmptyArgsTurns([...turn0, ...normalCall, ...turn1])).toBe(1);
  });

  it("emptyArgsAbort triggers only at >= MAX_CONSECUTIVE_EMPTY_ARGS_TURNS and names distinct tools + streak", () => {
    const refused = emptyArgsRefusals([SHELL, TODO], [call("a", "shell-execute", {}), call("b", "todo", {}), call("c", "shell-execute", {})]);
    expect(MAX_CONSECUTIVE_EMPTY_ARGS_TURNS).toBe(3);
    expect(emptyArgsAbort(refused, 0)).toBeUndefined();
    expect(emptyArgsAbort(refused, 1)).toBeUndefined();
    expect(emptyArgsAbort(refused, 2)).toBeUndefined();
    expect(emptyArgsAbort([], 3)).toBeUndefined();
    const abort = emptyArgsAbort(refused, 3);
    expect(abort).toEqual({
      tools: ["shell-execute", "todo"],
      consecutiveEmptyTurns: 3,
      message: "Repeated empty tool arguments: shell-execute, todo received no arguments for 3 consecutive turns with no progress; aborting to avoid looping.",
    });
  });
});
