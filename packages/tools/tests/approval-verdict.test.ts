import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  ToolPolicyGate,
  inspectToolPolicyGate,
  makeToolPolicyGate,
  type ToolPolicyConfig,
  type ToolPolicyDecision,
  type ToolPolicyRequest,
} from "../src/governance/tool-policy-gate.js";
import { combineApprovalVerdict } from "../src/governance/approval-verdict.js";

const req = (toolName: string, effect?: ToolPolicyRequest["effect"]): ToolPolicyRequest => ({
  toolName,
  riskLevel: "low",
  requiresApproval: false,
  arguments: {},
  agentId: "a",
  sessionId: "s",
  ...(effect !== undefined ? { effect } : {}),
});

const inspectWith = (config: ToolPolicyConfig, r: ToolPolicyRequest) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* makeToolPolicyGate(config);
      const inspect = gate.inspect;
      if (inspect === undefined) throw new Error("inspect missing");
      return yield* inspect(r);
    }),
  );

type GateService = typeof ToolPolicyGate.Service;
const stub = (over: Partial<GateService> & { inspect?: unknown }): GateService => ({
  evaluate: () => Effect.succeed({ decision: "allow" }),
  ...over,
}) as GateService;

describe("ToolPolicyGate.inspect", () => {
  test("exact rule", async () => {
    const d = await inspectWith({ rules: { foo: { action: "deny", reason: "no" } } }, req("foo"));
    expect(d).toEqual({ decision: "deny", kind: "policy-denied", reason: "no" });
  });
  test("glob rule", async () => {
    const d = await inspectWith({ rules: { "fs-*": { action: "require-approval" } } }, req("fs-write"));
    expect(d.decision).toBe("require-approval");
  });
  test("effects rule echoes effect", async () => {
    const d = await inspectWith({ effects: { destructive: { action: "require-approval" } } }, req("x", "destructive"));
    expect(d).toEqual({ decision: "require-approval", effect: "destructive" });
  });
  test("default deny", async () => {
    const d = await inspectWith({ defaultAction: "deny", defaultReason: "closed" }, req("x"));
    expect(d.decision).toBe("deny");
    expect(d.reason).toBe("closed");
  });
  test("precedence exact > glob > effect > default", async () => {
    const config: ToolPolicyConfig = {
      defaultAction: "deny",
      effects: { write: { action: "require-approval" } },
      rules: { "f*": { action: "allow" }, foo: { action: "deny" } },
    };
    expect((await inspectWith(config, req("foo", "write"))).decision).toBe("deny");
    expect((await inspectWith(config, req("fab", "write"))).decision).toBe("allow");
    expect((await inspectWith(config, req("zzz", "write"))).decision).toBe("require-approval");
    expect((await inspectWith(config, req("zzz", "read"))).decision).toBe("deny");
  });
  test("budget rule with allow action inspects as allow, even when exhausted", async () => {
    const d = await inspectWith({ rules: { foo: { action: "allow", maxCalls: 0 } } }, req("foo"));
    expect(d.decision).toBe("allow");
  });
  test("invalid budget limit still denies (matches evaluate)", async () => {
    const d = await inspectWith({ rules: { foo: { maxCalls: -1 } } }, req("foo"));
    expect(d.decision).toBe("deny");
  });
  test("never consumes budget: getUsage unchanged, evaluate keeps full budget", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({ rules: { foo: { maxCalls: 2 } } });
        const inspect = gate.inspect;
        if (inspect === undefined) return undefined;
        for (let i = 0; i < 10; i++) yield* inspect(req("foo"));
        const usage = yield* gate.getUsage({ toolName: "foo", agentId: "a", sessionId: "s" });
        const e1 = yield* gate.evaluate(req("foo"));
        const e2 = yield* gate.evaluate(req("foo"));
        const e3 = yield* gate.evaluate(req("foo"));
        return { usage, e1, e2, e3 };
      }),
    );
    expect(result?.usage).toEqual({ calls: 0, cost: 0 });
    expect(result?.e1.decision).toBe("allow");
    expect(result?.e2.decision).toBe("allow");
    expect(result?.e3.decision).toBe("deny");
  });
});

describe("inspectToolPolicyGate", () => {
  test("undefined when gate has no inspect", async () => {
    expect(await Effect.runPromise(inspectToolPolicyGate(stub({}), req("x")))).toBeUndefined();
  });
  test("passes through a valid decision", async () => {
    const d = await Effect.runPromise(
      inspectToolPolicyGate(stub({ inspect: () => Effect.succeed({ decision: "require-approval" }) }), req("x")),
    );
    expect(d?.decision).toBe("require-approval");
  });
  test("throw => deny policy-denied", async () => {
    const d = await Effect.runPromise(
      inspectToolPolicyGate(stub({ inspect: () => { throw new Error("boom"); } }), req("x")),
    );
    expect(d).toMatchObject({ decision: "deny", kind: "policy-denied" });
  });
  test("defect => deny", async () => {
    const d = await Effect.runPromise(
      inspectToolPolicyGate(stub({ inspect: () => Effect.die("bad") }), req("x")),
    );
    expect(d?.decision).toBe("deny");
  });
  test("malformed => deny", async () => {
    const d = await Effect.runPromise(
      inspectToolPolicyGate(stub({ inspect: () => Effect.succeed({ decision: "maybe" }) }), req("x")),
    );
    expect(d).toMatchObject({ decision: "deny", kind: "policy-denied" });
  });
  test("timeout => deny", async () => {
    const d = await Effect.runPromise(
      inspectToolPolicyGate(
        stub({ timeoutMs: 10, inspect: () => Effect.never }),
        req("x"),
      ),
    );
    expect(d?.decision).toBe("deny");
    expect(d?.reason).toContain("timed out");
  });
  test("interruption is preserved", async () => {
    const exit = await Effect.runPromiseExit(
      inspectToolPolicyGate(stub({ inspect: () => Effect.interrupt }), req("x")),
    );
    expect(exit._tag).toBe("Failure");
  });
});

describe("combineApprovalVerdict", () => {
  const p = (decision: ToolPolicyDecision["decision"], extra: Partial<ToolPolicyDecision> = {}): ToolPolicyDecision => ({
    decision,
    ...extra,
  });
  test("no policy, no inputs => allow/none", () => {
    expect(combineApprovalVerdict({ inputsRequireApproval: false })).toEqual({ action: "allow", source: "none" });
  });
  test("no policy, inputs => require-approval/tool-inputs", () => {
    expect(combineApprovalVerdict({ inputsRequireApproval: true })).toEqual({
      action: "require-approval",
      source: "tool-inputs",
    });
  });
  test("policy allow, no inputs => allow/policy-gate with effect", () => {
    expect(combineApprovalVerdict({ inputsRequireApproval: false, policy: p("allow", { effect: "read" }) })).toEqual({
      action: "allow",
      source: "policy-gate",
      effect: "read",
    });
  });
  test("policy allow never lifts input approval", () => {
    const v = combineApprovalVerdict({ inputsRequireApproval: true, policy: p("allow", { effect: "write" }) });
    expect(v).toEqual({ action: "require-approval", source: "tool-inputs", effect: "write" });
  });
  test("policy deny wins over inputs", () => {
    const v = combineApprovalVerdict({
      inputsRequireApproval: true,
      policy: p("deny", { kind: "policy-denied", reason: "no", effect: "destructive" }),
    });
    expect(v).toEqual({
      action: "deny",
      source: "policy-gate",
      kind: "policy-denied",
      reason: "no",
      effect: "destructive",
    });
  });
  test("policy require-approval => policy-gate source regardless of inputs", () => {
    expect(combineApprovalVerdict({ inputsRequireApproval: false, policy: p("require-approval") })).toEqual({
      action: "require-approval",
      source: "policy-gate",
    });
    expect(combineApprovalVerdict({ inputsRequireApproval: true, policy: p("require-approval") }).source).toBe(
      "policy-gate",
    );
  });
});

describe("explicit policy allow lifts definition requiresApproval", () => {
  const allowExplicit: ToolPolicyDecision = { decision: "allow", explicit: true };
  test("explicit allow lifts definitionRequiresApproval", () => {
    expect(
      combineApprovalVerdict({ inputsRequireApproval: false, definitionRequiresApproval: true, policy: allowExplicit })
        .action,
    ).toBe("allow");
  });
  test("allow without explicit does not lift", () => {
    const v = combineApprovalVerdict({
      inputsRequireApproval: false,
      definitionRequiresApproval: true,
      policy: { decision: "allow" },
    });
    expect(v.action).toBe("require-approval");
    expect(v.source).toBe("tool-inputs");
  });
  test("no policy: definition flag requires approval", () => {
    expect(combineApprovalVerdict({ inputsRequireApproval: false, definitionRequiresApproval: true }).action).toBe(
      "require-approval",
    );
  });
  test("explicit allow never lifts inputsRequireApproval", () => {
    expect(
      combineApprovalVerdict({ inputsRequireApproval: true, definitionRequiresApproval: true, policy: allowExplicit })
        .action,
    ).toBe("require-approval");
  });
  test("deny and require-approval still win over explicit flag", () => {
    expect(
      combineApprovalVerdict({
        inputsRequireApproval: false,
        definitionRequiresApproval: true,
        policy: { decision: "deny", explicit: true },
      }).action,
    ).toBe("deny");
    expect(
      combineApprovalVerdict({
        inputsRequireApproval: false,
        definitionRequiresApproval: false,
        policy: { decision: "require-approval", explicit: true },
      }).action,
    ).toBe("require-approval");
  });
});

describe("ToolPolicyDecision.explicit", () => {
  test("exact, glob and effect rules mark allow explicit; defaultAction does not", async () => {
    expect((await inspectWith({ rules: { foo: {} } }, req("foo"))).explicit).toBe(true);
    expect((await inspectWith({ rules: { "f*": { action: "allow" } } }, req("foo"))).explicit).toBe(true);
    expect((await inspectWith({ effects: { write: { action: "allow" } } }, req("x", "write"))).explicit).toBe(true);
    expect((await inspectWith({ defaultAction: "allow" }, req("x"))).explicit).toBeUndefined();
    expect((await inspectWith({}, req("x"))).explicit).toBeUndefined();
  });
  test("non-allow decisions never carry explicit", async () => {
    expect((await inspectWith({ rules: { foo: { action: "deny" } } }, req("foo"))).explicit).toBeUndefined();
    expect(
      (await inspectWith({ rules: { foo: { action: "require-approval" } } }, req("foo"))).explicit,
    ).toBeUndefined();
  });
  test("evaluate carries explicit on allow, not on budget deny or fallthrough", async () => {
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const gate = yield* makeToolPolicyGate({ rules: { foo: { maxCalls: 1 } } });
        const ok = yield* gate.evaluate(req("foo"));
        const over = yield* gate.evaluate(req("foo"));
        const fall = yield* gate.evaluate(req("bar"));
        return { ok, over, fall };
      }),
    );
    expect(r.ok.explicit).toBe(true);
    expect(r.over.decision).toBe("deny");
    expect(r.over.explicit).toBeUndefined();
    expect(r.fall.explicit).toBeUndefined();
  });
  test("normalization keeps explicit only on allow === true", async () => {
    const d = await Effect.runPromise(
      inspectToolPolicyGate(stub({ inspect: () => Effect.succeed({ decision: "allow", explicit: true }) }), req("x")),
    );
    expect(d?.explicit).toBe(true);
    const e = await Effect.runPromise(
      inspectToolPolicyGate(
        stub({ inspect: () => Effect.succeed({ decision: "require-approval", explicit: true }) }),
        req("x"),
      ),
    );
    expect(e?.explicit).toBeUndefined();
    const f = await Effect.runPromise(
      inspectToolPolicyGate(stub({ inspect: () => Effect.succeed({ decision: "allow", explicit: "yes" }) }), req("x")),
    );
    expect(f?.explicit).toBeUndefined();
  });
});
