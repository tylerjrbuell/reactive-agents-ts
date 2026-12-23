// Run: bun run repo test packages/reasoning/src/kernel/capabilities/act/approval-policy-gate.test.ts
//
// Convergence Wave 1.3: the kernel approval gate decides through ONE path —
// tool inputs + the budget-neutral ToolPolicyGate `inspect`, combined by
// `combineApprovalVerdict`. These pins run the real makeToolPolicyGate.
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import {
  ToolPolicyGate,
  makeToolPolicyGateLayer,
  type ToolPolicyConfig,
} from "@reactive-agents/tools";
import {
  decideCallApproval,
  firstDetachGatedCall,
  resolveBlockApproval,
  type PendingApproval,
  type ResolvedApprovalPolicy,
} from "./approval-gate.js";
import { resolveBatchBlockApprovals } from "./batch-approval.js";
import type { ToolServiceInstance } from "../../state/kernel-state.js";

const toolDef = (over: Record<string, unknown>) => ({
  parameters: [] as Array<{ name: string; type: string }>,
  riskLevel: "low",
  requiresApproval: false,
  ...over,
});

/** Tool service whose definitions are looked up by name (unknown ⇒ failure). */
const serviceOf = (defs: Record<string, Record<string, unknown>>): Option.Option<ToolServiceInstance> =>
  Option.some({
    execute: () => Effect.succeed({ success: true, result: "ok" }),
    getTool: (name: string) => {
      const def = defs[name];
      return def === undefined ? Effect.fail(new Error("unknown")) : Effect.succeed(toolDef(def));
    },
    listTools: () => Effect.succeed([]),
  });

const tools = serviceOf({
  plain: {},
  writer: { mutatesExternalState: true },
  reader: { mutatesExternalState: false },
  wiper: { destructive: true, mutatesExternalState: true },
});

/** Decider spy: records every pending approval it is asked about. */
const spyPolicy = (
  asked: string[],
  over: Partial<ResolvedApprovalPolicy> = {},
  approve = true,
): ResolvedApprovalPolicy => ({
  mode: "block",
  tools: new Set<string>(),
  decide: (p: PendingApproval) =>
    Effect.sync(() => {
      asked.push(p.toolName);
      return { approve };
    }),
  ...over,
});

const withGate = <A>(config: ToolPolicyConfig, eff: Effect.Effect<A, never, ToolPolicyGate>): Promise<A> =>
  Effect.runPromise(eff.pipe(Effect.provide(makeToolPolicyGateLayer(config))));

const ask = (name: string, policy: ResolvedApprovalPolicy, args: Record<string, unknown> = {}) =>
  resolveBlockApproval(name, args, policy, { iteration: 0, toolService: tools });

describe("kernel approval gate consumes ToolPolicyGate", () => {
  it("(a) exact-name require-approval asks the decider on an otherwise ungated tool", async () => {
    const asked: string[] = [];
    const out = await withGate({ rules: { plain: { action: "require-approval" } } }, ask("plain", spyPolicy(asked)));
    expect(asked).toEqual(["plain"]);
    expect(out).toMatchObject({ gated: true, approved: true, verdict: { source: "policy-gate", action: "require-approval" } });
  });

  it("(b) glob require-approval asks the decider", async () => {
    const asked: string[] = [];
    await withGate({ rules: { "pl*": { action: "require-approval" } } }, ask("plain", spyPolicy(asked)));
    expect(asked).toEqual(["plain"]);
  });

  it("(c) effects rule require-approval asks for a write-effect tool only", async () => {
    const asked: string[] = [];
    const config: ToolPolicyConfig = { effects: { write: { action: "require-approval" } } };
    await withGate(config, ask("writer", spyPolicy(asked)));
    const readOut = await withGate(config, ask("reader", spyPolicy(asked)));
    expect(asked).toEqual(["writer"]);
    expect(readOut).toEqual({ gated: false });
  });

  it("(d) deny refuses before the decider is called, with the policy reason", async () => {
    const asked: string[] = [];
    const out = await withGate(
      { rules: { plain: { action: "deny", reason: "no plain today" } } },
      ask("plain", spyPolicy(asked)),
    );
    expect(asked).toEqual([]);
    expect(out).toMatchObject({ gated: true, approved: false, verdict: { action: "deny", kind: "policy-denied" } });
    expect(out.gated && !out.approved && out.message).toContain("no plain today");
  });

  it("(d) effects deny refuses a destructive call before the decider", async () => {
    const asked: string[] = [];
    const out = await withGate({ effects: { destructive: { action: "deny" } } }, ask("wiper", spyPolicy(asked)));
    expect(asked).toEqual([]);
    expect(out).toMatchObject({ gated: true, approved: false, verdict: { effect: "destructive" } });
  });

  it("(d) detach mode: a policy deny does not pause the run; require-approval does", async () => {
    const calls = [
      { name: "plain", arguments: {} },
      { name: "writer", arguments: {} },
    ];
    const policy: ResolvedApprovalPolicy = { mode: "detach", tools: new Set<string>() };
    const denied = await withGate(
      { rules: { plain: { action: "deny" } } },
      firstDetachGatedCall(calls.slice(0, 1), policy, 0, tools),
    );
    expect(denied).toBeUndefined();
    const paused = await withGate(
      { rules: { plain: { action: "deny" }, writer: { action: "require-approval" } } },
      firstDetachGatedCall(calls, policy, 0, tools),
    );
    expect(paused?.name).toBe("writer");
  });

  it("(e) allow never lifts input-driven gating; allow on an ungated tool stays ungated", async () => {
    const asked: string[] = [];
    const policy = spyPolicy(asked, { tools: new Set(["plain"]) });
    const config: ToolPolicyConfig = { rules: { plain: { action: "allow" }, reader: { action: "allow" } } };
    const gated = await withGate(config, ask("plain", policy));
    expect(asked).toEqual(["plain"]);
    expect(gated).toEqual({ gated: true, approved: true });
    expect(await withGate(config, ask("reader", policy))).toEqual({ gated: false });
  });

  it("(e) precedence exact > glob > effect > default through the kernel path", async () => {
    const config: ToolPolicyConfig = {
      rules: { "wr*": { action: "deny" }, writer: { action: "allow" } },
      effects: { write: { action: "require-approval" } },
    };
    // exact allow beats glob deny and the write-effect rule
    expect(await withGate(config, ask("writer", spyPolicy([])))).toEqual({ gated: false });
    // glob deny beats the effect rule
    const globbed = await withGate({ ...config, rules: { "wr*": { action: "deny" } } }, ask("writer", spyPolicy([])));
    expect(globbed).toMatchObject({ gated: true, approved: false, verdict: { action: "deny" } });
    // effect beats default deny
    const eff = await withGate(
      { effects: { write: { action: "require-approval" } }, defaultAction: "deny" },
      ask("writer", spyPolicy([])),
    );
    expect(eff).toMatchObject({ gated: true, approved: true, verdict: { action: "require-approval" } });
    // default deny when nothing else matches
    const dflt = await withGate({ defaultAction: "deny" }, ask("plain", spyPolicy([])));
    expect(dflt).toMatchObject({ gated: true, approved: false, verdict: { action: "deny" } });
  });

  it("(f) with no ToolPolicyGate the verdict is the old shouldGate boolean", async () => {
    const asked: string[] = [];
    const policy = spyPolicy(asked, { tools: new Set(["plain"]) });
    const gated = await Effect.runPromise(ask("plain", policy));
    const free = await Effect.runPromise(ask("reader", policy));
    expect(gated).toEqual({ gated: true, approved: true });
    expect(free).toEqual({ gated: false });
    const v = await Effect.runPromise(decideCallApproval("plain", {}, policy, { iteration: 0 }));
    expect(v).toEqual({ action: "require-approval", source: "tool-inputs" });
  });

  it("(g) inspect is budget-neutral: asking twice does not consume maxCalls", async () => {
    const config: ToolPolicyConfig = { rules: { plain: { action: "allow", maxCalls: 1 } } };
    const decisions = await withGate(
      config,
      Effect.gen(function* () {
        const gate = yield* ToolPolicyGate;
        const policy = spyPolicy([]);
        yield* ask("plain", policy);
        yield* ask("plain", policy);
        const req = {
          toolName: "plain",
          riskLevel: "low",
          requiresApproval: false,
          arguments: {},
          agentId: "a",
          sessionId: "s",
        };
        const first = yield* gate.evaluate(req);
        const second = yield* gate.evaluate(req);
        return [first.decision, second.decision];
      }),
    );
    expect(decisions).toEqual(["allow", "deny"]);
  });

  it("batch: a policy-denied member aborts the whole batch atomically", async () => {
    const asked: string[] = [];
    const calls = [
      { callId: "1", toolName: "plain", args: {} },
      { callId: "2", toolName: "reader", args: {} },
    ];
    const out = await withGate(
      { rules: { plain: { action: "deny" } } },
      resolveBatchBlockApprovals(calls, spyPolicy(asked), { iteration: 0 }, tools),
    );
    expect(asked).toEqual([]);
    expect(out?.get("1")).toMatchObject({ gated: true, approved: false, verdict: { action: "deny" } });
    expect(out?.get("2")).toMatchObject({ gated: true, approved: false });
  });
});
