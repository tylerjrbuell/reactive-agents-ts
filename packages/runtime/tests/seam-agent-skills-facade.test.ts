// Quality program Task 5 (seam seeds, GH #260): direct-import behavioral pin
// for the agent facade family (#217). Proves `makeSkillsFacade` is a real,
// standalone seam: constructed with a MINIMAL deps object (agentId + a tiny
// ManagedRuntime), it wires the documented `skills()` contract WITHOUT
// instantiating ReactiveAgent — service absent => [] (None path), service
// present => store.listAll called with deps.agentId and its exact array
// returned (identity, so the pass-through arm is distinguishable from the
// fresh-[] fallback arms), failing store => [] (documented resilience catch).
// The store tag is the same key the facade resolves through (GenericTag
// interning by key). Zero casts.
//
// Task 6 (D1 bridge) call-shape update: `skills()` now returns
// `Effect<A, never, R>` (precise E — the resilience catch folded the failure
// and defect channels into the [] fallback), so the pin runs it through the
// SAME runtime the facade was constructed with — the identical resolution
// path the pre-bridge internal `deps.runtime.runPromise` took. Assertions
// are semantically unchanged.

import { describe, it, expect } from "bun:test";
import { Effect, Context, Layer, ManagedRuntime, Runtime } from "effect";
import { EventBus, type SkillRecord } from "@reactive-agents/core";
import { SkillDistillerService } from "@reactive-agents/reactive-intelligence";
import { makeSkillsFacade } from "../src/agent/skills-facade.js";
import { runFacadeEffect } from "../src/agent/run-facade-effect.js";
import { CapabilityRegistry } from "../src/capabilities/registry.js";
import { ReactiveAgent, type ReactiveAgentRuntimeR, ReactiveAgents } from "../src/index.js";

type SkillStoreLike = {
    readonly listAll: (
        agentId: string,
    ) => Effect.Effect<readonly SkillRecord[], unknown>;
};

const SkillStoreTag = Context.GenericTag<SkillStoreLike>("SkillStoreService");

// The helpers return the runtime widened to `ManagedRuntime<any, never>` —
// exactly the `SkillsFacadeDeps.runtime` type the facade accepts — so the
// pin can call `runtime.runPromise(facade.skills())` for an effect whose R
// is the facade's (module-local) store-tag type, with zero casts.
type FacadeAndRuntime = {
    readonly facade: ReturnType<typeof makeSkillsFacade>;
    readonly runtime: ManagedRuntime.ManagedRuntime<any, never>;
};

function facadeWithStore(
    listAll: (agentId: string) => Effect.Effect<readonly SkillRecord[], unknown>,
    calls: string[],
    agentId: string,
): FacadeAndRuntime {
    const spy: SkillStoreLike = {
        listAll: (id: string) =>
            Effect.sync(() => {
                calls.push(id);
            }).pipe(Effect.flatMap(() => listAll(id))),
    };
    const runtime = ManagedRuntime.make(Layer.succeed(SkillStoreTag, spy));
    return { facade: makeSkillsFacade({ agentId, runtime }), runtime };
}

function facadeWithoutStore(agentId: string): FacadeAndRuntime {
    // ManagedRuntime's R is contravariant (runPromise accepts Effect<_,_,R>),
    // so a never-providing runtime is NOT assignable to the deps'
    // ManagedRuntime<any, never>. Provide an unrelated dummy service: the
    // runtime is real, SkillStoreService remains absent (the None path under
    // test), and R lines up without casts.
    const DummyTag = Context.GenericTag<{ readonly unused: true }>("SeamDummyService");
    const runtime = ManagedRuntime.make(Layer.succeed(DummyTag, { unused: true }));
    return { facade: makeSkillsFacade({ agentId, runtime }), runtime };
}

describe("agent-family seam — makeSkillsFacade (direct, no ReactiveAgent)", () => {
    it("skills() returns [] when no SkillStoreService is configured (None path)", async () => {
        const { facade, runtime } = facadeWithoutStore("seam-agent");
        expect(await runtime.runPromise(facade.skills())).toEqual([]);
    });

    it("skills() calls the store's listAll with the facade's agentId and passes the EXACT array through", async () => {
        const stored: readonly SkillRecord[] = Object.freeze([]);
        const calls: string[] = [];
        const { facade, runtime } = facadeWithStore(() => Effect.succeed<readonly SkillRecord[]>(stored), calls, "seam-agent");
        const result = await runtime.runPromise(facade.skills());
        expect(calls).toEqual(["seam-agent"]);
        // Identity, not emptiness: proves this came from the store, not a [] fallback.
        expect(result === stored).toBe(true);
    });

    it("skills() swallows a store failure and still returns [] (documented resilience)", async () => {
        const calls: string[] = [];
        const { facade, runtime } = facadeWithStore(
            () => Effect.fail(new Error("store down")),
            calls,
            "seam-agent",
        );
        expect(await runtime.runPromise(facade.skills())).toEqual([]);
        expect(calls).toEqual(["seam-agent"]);
    });

    // ── Task 6 (D1 bridge) identity pins ─────────────────────────────────────
    // These run through the REAL shell path (agent/run-facade-effect.ts) — the
    // same bridge every ReactiveAgent delegate uses — and assert the rejection
    // VALUE itself: incidental fs failures reject with the raw ErrnoException
    // (`code` survives: a Cause- or string-wrap would lose it) and deliberate
    // not-found rejections reject with the exact Error instance and message
    // the pre-bridge async methods produced. Defect folding (Effect.sync /
    // Effect.promise) plus the bridge's either-fold is what makes this work;
    // families 2-4 reuse this pin shape, so this is their shared tripwire.

    it("exportSkill rejects unknown skills with the raw Error instance through the shell bridge (Task 6 pin)", async () => {
        const { facade, runtime } = facadeWithoutStore("seam-agent");
        const rejection = await runFacadeEffect(
            runtime,
            facade.exportSkill("missing-skill"),
        ).then(
            () => null,
            (err: unknown) => err,
        );
        expect(rejection).not.toBeNull();
        if (typeof rejection !== "object" || rejection === null) return;
        expect(Object.getPrototypeOf(rejection)?.constructor).toBe(Error);
        expect(Reflect.get(rejection, "message")).toBe(
            'Skill "missing-skill" not found',
        );
    });

    it("loadSkill rejects fs failures with the raw ErrnoException through the shell bridge (Task 6 pin)", async () => {
        const { facade, runtime } = facadeWithoutStore("seam-agent");
        const rejection = await runFacadeEffect(
            runtime,
            facade.loadSkill("/nonexistent-skill-path-qp-t6"),
        ).then(
            () => null,
            (err: unknown) => err,
        );
        expect(rejection).not.toBeNull();
        if (typeof rejection !== "object" || rejection === null) return;
        expect(Reflect.get(rejection, "code")).toBe("ENOENT");
    });

    // ── Living skills: refineSkills() result shape (2026-11-11) ──────────────
    // A provided SkillDistillerService wins and its pass is projected onto
    // { refined, unchanged, skipped, failed } (failures detail dropped); no
    // distiller and no SkillStore => zero counts; a pass that cannot run at
    // all => zero counts (E = never).

    it("refineSkills() returns zero counts when neither a distiller nor a SkillStore is present", async () => {
        const { facade, runtime } = facadeWithoutStore("seam-agent");
        expect(await runtime.runPromise(facade.refineSkills())).toEqual({ refined: 0, unchanged: 0, skipped: 0, failed: 0 });
    });

    it("refineSkills() projects a provided distiller's pass for the facade's agentId", async () => {
        const calls: string[] = [];
        const runtime = ManagedRuntime.make(
            Layer.succeed(SkillDistillerService, {
                distill: (agentId: string) =>
                    Effect.sync(() => {
                        calls.push(agentId);
                        return {
                            refined: 2,
                            unchanged: 1,
                            skipped: 3,
                            failed: 1,
                            failures: [{ skillId: "a", skillName: "a", cause: "boom" }],
                        };
                    }),
            }),
        );
        const facade = makeSkillsFacade({ agentId: "seam-agent", runtime });
        expect(await runtime.runPromise(facade.refineSkills())).toEqual({ refined: 2, unchanged: 1, skipped: 3, failed: 1 });
        expect(calls).toEqual(["seam-agent"]);
    });

    it("refineSkills() folds a distiller that cannot run into zero counts", async () => {
        const runtime = ManagedRuntime.make(
            Layer.succeed(SkillDistillerService, { distill: () => Effect.fail(new Error("store down")) }),
        );
        const facade = makeSkillsFacade({ agentId: "seam-agent", runtime });
        expect(await runtime.runPromise(facade.refineSkills())).toEqual({ refined: 0, unchanged: 0, skipped: 0, failed: 0 });
    });
});

// ── Wave 4B (GH #288): typed ReactiveAgent.runtime + runFacadeEffect boundary ──

describe("Wave 4B (#288) — typed ReactiveAgent.runtime & raw facade rejection identity", () => {
    it("narrows ReactiveAgent['runtime'] to ReactiveAgentRuntimeR (compile-time pin)", () => {
        type AgentRuntimeR = ReactiveAgent["runtime"] extends ManagedRuntime.ManagedRuntime<infer R, never> ? R : never;
        type AssertNotUnknown<T> = unknown extends T ? never : true;
        type AssertExactRuntimeR = [AgentRuntimeR] extends [ReactiveAgentRuntimeR]
            ? [ReactiveAgentRuntimeR] extends [AgentRuntimeR]
                ? true
                : never
            : never;
        const notUnknown: AssertNotUnknown<AgentRuntimeR> = true;
        const exactRuntimeR: AssertExactRuntimeR = true;
        const UndeclaredTag = Context.GenericTag<{ readonly secret: true }>("SeamUndeclaredService");
        const checkRejectsUndeclared = (agent: ReactiveAgent) => {
            // @ts-expect-error — undeclared service must not satisfy ReactiveAgentRuntimeR
            return agent.runtime.runPromise(UndeclaredTag);
        };
        expect(notUnknown).toBe(true);
        expect(exactRuntimeR).toBe(true);
        expect(typeof checkRejectsUndeclared).toBe("function");
    });

    it("runFacadeEffect rejects with exact raw error identity (===, not FiberFailure) for typed failures and defects", async () => {
        const runtime = ManagedRuntime.make(Layer.empty);
        const typedSentinel = { _tag: "SentinelFailure", code: "E_SENTINEL" };
        const defectSentinel = { _tag: "SentinelDefect", code: "E_DEFECT" };

        const typedErr = await runFacadeEffect(runtime, Effect.fail(typedSentinel)).then(
            () => null,
            (e: unknown) => e,
        );
        expect(typedErr === typedSentinel).toBe(true);
        expect(Runtime.isFiberFailure(typedErr)).toBe(false);

        const defectErr = await runFacadeEffect(runtime, Effect.die(defectSentinel)).then(
            () => null,
            (e: unknown) => e,
        );
        expect(defectErr === defectSentinel).toBe(true);
        expect(Runtime.isFiberFailure(defectErr)).toBe(false);
        await runtime.dispose();
    });

    it("runFacadeEffect forwards AbortSignal and interrupts a pending effect cleanly", async () => {
        const runtime = ManagedRuntime.make(Layer.empty);
        const controller = new AbortController();
        const pending = runFacadeEffect(runtime, Effect.never, { signal: controller.signal });
        controller.abort();
        const err = await pending.then(
            () => null,
            (e: unknown) => e,
        );
        expect(err).not.toBeNull();
        await runtime.dispose();
    });

    it("migrated ReactiveAgent facade methods reject with raw errors (not FiberFailure)", async () => {
        const agent = await ReactiveAgents.create()
            .withName("wave4b-facade-identity")
            .withProvider("test")
            .withModel("test")
            .build();
        try {
            // killSwitchAction (pause without .withKillSwitch()) -> raw Error, not FiberFailure
            const pauseErr = await agent.pause().then(
                () => null,
                (e: unknown) => e,
            );
            expect(pauseErr).not.toBeNull();
            expect(Runtime.isFiberFailure(pauseErr)).toBe(false);
            expect(Object.getPrototypeOf(pauseErr)?.constructor).toBe(Error);
            expect(String(Reflect.get(pauseErr as object, "message"))).toContain(".withKillSwitch()");
        } finally {
            await agent.dispose();
        }
    });

    it("migrated capabilities.audit and subscribe reject with exact sentinel identity (===, not FiberFailure)", async () => {
        const auditSentinel = { _tag: "AuditSentinel", detail: "audit-boom" };
        const subSentinel = { _tag: "SubscribeSentinel", detail: "sub-boom" };
        const failingLayer = Layer.merge(
            Layer.succeed(CapabilityRegistry, {
                register: () => Effect.void,
                recordLiftEvidence: () => Effect.void,
                get: () => Effect.die("unused"),
                list: () => Effect.succeed([]),
                defaultOnEntries: () => Effect.succeed([]),
                audit: () => Effect.die(auditSentinel),
            }),
            Layer.succeed(EventBus, {
                publish: () => Effect.void,
                subscribe: () => Effect.die(subSentinel),
                on: () => Effect.die(subSentinel),
            }),
        );
        const runtime = ManagedRuntime.make(failingLayer) as ManagedRuntime.ManagedRuntime<ReactiveAgentRuntimeR, never>;
        const dummyEngine = {
            execute: () => Effect.die("unused"),
            executeStream: () => Effect.die("unused"),
            cancel: () => Effect.void,
            getContext: () => Effect.succeed(null),
        };
        const agent = new ReactiveAgent(dummyEngine, "wave4b-sentinel-agent", runtime);
        try {
            const auditErr = await agent.capabilities.audit().then(
                () => null,
                (e: unknown) => e,
            );
            expect(auditErr === auditSentinel).toBe(true);
            expect(Runtime.isFiberFailure(auditErr)).toBe(false);

            const subErr = await agent.subscribe(() => {}).then(
                () => null,
                (e: unknown) => e,
            );
            expect(subErr === subSentinel).toBe(true);
            expect(Runtime.isFiberFailure(subErr)).toBe(false);
        } finally {
            await agent.dispose();
        }
    });

    it("AbortSignal cancels run() and pre-aborted runStream() cleanly", async () => {
        const agent = await ReactiveAgents.create()
            .withName("wave4b-abort-signal")
            .withProvider("test")
            .withModel("test")
            .withTestScenario([{ text: "FINAL ANSWER: slow.", delayMs: 3000 }])
            .withMaxIterations(2)
            .build();
        try {
            const runCtl = new AbortController();
            setTimeout(() => runCtl.abort(), 50);
            const runErr = await agent.run("slow run", { signal: runCtl.signal }).then(
                () => null,
                (e: unknown) => e,
            );
            expect(runErr).not.toBeNull();

            const streamCtl = new AbortController();
            streamCtl.abort();
            const tags: string[] = [];
            for await (const ev of agent.runStream("pre-aborted", { signal: streamCtl.signal })) {
                tags.push(ev._tag);
            }
            expect(tags).toEqual(["StreamCancelled"]);
        } finally {
            await agent.dispose();
        }
    }, 15000);
});
