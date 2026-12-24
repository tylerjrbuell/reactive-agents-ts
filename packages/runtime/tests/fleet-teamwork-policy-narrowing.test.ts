/**
 * A leg's requestedPolicy may only narrow its peer contract, never widen it.
 * Observed through the plan runner: the issued brief carries the effective policy.
 */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  executeGovernedDelegationPlan,
  type FleetDelegationLegInput,
  type FleetPeerContract,
} from "../src/builder/build-effect/fleet-teamwork";
import type { DelegationBrief, DelegationToolPolicy } from "../src/builder/build-effect/governed-delegation";

const briefFor = async (
  contract: Partial<FleetPeerContract>,
  requestedPolicy: DelegationToolPolicy | undefined,
  parentPolicy: DelegationToolPolicy = {},
): Promise<DelegationBrief> => {
  let captured: DelegationBrief | undefined;
  const leg: FleetDelegationLegInput = {
    delegationId: "d1", peerBotId: "peer", verb: "ask_bot", objective: "o",
    requestedBudget: { maxTokens: 100 },
    ...(requestedPolicy !== undefined ? { requestedPolicy } : {}),
  };
  await Effect.runPromise(
    Effect.either(
      executeGovernedDelegationPlan({
        parentTaskId: "t",
        parentBudget: { maxTokens: 1000 },
        parentPolicy,
        teamConfig: { pattern: "router", peers: [{ peerBotId: "peer", allowedVerbs: ["ask_bot"], ...contract }] },
        legs: [leg],
        executeLeg: (brief) => {
          captured = brief;
          return Effect.die("stop after capture");
        },
      }),
    ).pipe(Effect.catchAllDefect(() => Effect.void)),
  );
  if (captured === undefined) throw new Error("leg was not prepared");
  return captured;
};

describe("fleet leg policy merge is narrow-only", () => {
  test("happy: leg narrows allow, adds deny, tightens egress", async () => {
    const b = await briefFor(
      {
        toolPolicy: { allow: ["a", "b", "c"], deny: ["x"] },
        egressPolicy: { allowNetwork: true, allowFileWrite: true, allowShell: false },
      },
      { allow: ["b", "c", "z"], deny: ["y"], egress: { allowNetwork: false, allowFileWrite: true, allowShell: false } },
    );
    expect([...(b.policy.allow ?? [])].sort()).toEqual(["b", "c"]);
    expect([...(b.policy.deny ?? [])].sort()).toEqual(["x", "y"]);
    expect(b.policy.egress).toEqual({ allowNetwork: false, allowFileWrite: true, allowShell: false });
  });

  test("regression: contract read-only stays read-only when leg says inherit", async () => {
    const b = await briefFor({ toolPolicy: { access: "read-only" } }, { access: "inherit" });
    expect(b.policy.access).toBe("read-only");
  });

  test("regression: leg egress true cannot beat contract false", async () => {
    const b = await briefFor(
      { egressPolicy: { allowNetwork: false, allowFileWrite: false, allowShell: false } },
      { egress: { allowNetwork: true, allowFileWrite: true, allowShell: true } },
    );
    expect(b.policy.egress).toEqual({ allowNetwork: false, allowFileWrite: false, allowShell: false });
  });

  test("regression: leg allow cannot add tools outside the contract allow", async () => {
    const b = await briefFor({ toolPolicy: { allow: ["a"] } }, { allow: ["a", "evil"] });
    expect(b.policy.allow).toEqual(["a"]);
  });

  test("regression: leg allow cannot revive a contract-denied tool", async () => {
    const b = await briefFor({ toolPolicy: { deny: ["x"] } }, { allow: ["x", "y"] });
    expect(b.policy.deny).toContain("x");
  });

  test("boundary: no contract policy keeps the leg request as given", async () => {
    const b = await briefFor({}, {
      allow: ["a"], deny: ["d"], access: "read-only",
      egress: { allowNetwork: true, allowFileWrite: false, allowShell: false },
    });
    expect(b.policy.allow).toEqual(["a"]);
    expect(b.policy.deny).toEqual(["d"]);
    expect(b.policy.access).toBe("read-only");
    expect(b.policy.egress).toEqual({ allowNetwork: true, allowFileWrite: false, allowShell: false });
  });

  test("boundary: no leg request keeps the contract policy", async () => {
    const b = await briefFor(
      { toolPolicy: { allow: ["a"], access: "read-only" }, egressPolicy: { allowNetwork: false, allowFileWrite: false, allowShell: false } },
      undefined,
    );
    expect(b.policy.allow).toEqual(["a"]);
    expect(b.policy.access).toBe("read-only");
    expect(b.policy.egress?.allowNetwork).toBe(false);
  });

  test("boundary: empty allow intersection => empty allow (no tools)", async () => {
    const b = await briefFor({ toolPolicy: { allow: ["a"] } }, { allow: ["b"] });
    expect(b.policy.allow).toEqual([]);
  });
});
