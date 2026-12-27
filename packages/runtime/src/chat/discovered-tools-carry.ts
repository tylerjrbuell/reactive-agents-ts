/**
 * discovered-tools-carry.ts — tools found with `discover-tools`, carried across chat turns.
 *
 * Each chat turn is a new root run, and every root run starts with an empty
 * discovered set (tools `runToolStoresSlot`). Without a carry the model has to
 * rediscover, every turn, a tool it already found or used. The carry also holds
 * tools a turn used without discovering them. This module is the runtime side:
 *
 *  - {@link DiscoveredToolsOption}  — the per-run seed + report port (`run()`, `runStream()`).
 *  - {@link discoveredToolsBinding} — `startRun` seeds the run's discovered set with it.
 *  - {@link pruneDiscoveredTools}   — the engine drops seeded names the run may not use.
 *  - {@link reportCarriedTools}     — at run end, inside the run scope, hands back the
 *                                     discovered set plus the tools the run used.
 *  - {@link DiscoveredToolsCarry}   — the session's held names (newest {@link DISCOVERED_TOOLS_CARRY_LIMIT}).
 *  - {@link InitialCarriedToolsOption} — names a host restores into a rebuilt session.
 *
 * No seed and no report port ⇒ nothing is bound or read (bytes identical).
 */
import { Effect, Exit, Ref } from "effect";
import { META_TOOLS } from "@reactive-agents/core";
import { bindRun, currentRunContext, type RunBinding } from "@reactive-agents/core/internal/run-scope";
import { currentDiscoveredToolsStore, matchesAllowedTool } from "@reactive-agents/tools";
import { makeRunToolStoresSync, runToolStoresSlot } from "@reactive-agents/tools/internal/run-slots";
import { deriveMetadataToolCalls } from "../engine/finalize/derive-outcome.js";

/** Most discovered tool names a session carries into the next turn (newest kept). */
export const DISCOVERED_TOOLS_CARRY_LIMIT = 20;

/** Options-bag mixin: a run that starts from tools discovered earlier and reports what it discovered. */
export interface DiscoveredToolsOption {
  /**
   * Tool names found with `discover-tools` in earlier turns. They seed this
   * run's discovered set, so the model is offered them without rediscovering.
   * Names the run may not use (not registered, outside `allowedTools`, or
   * forbidden) are dropped before the first model call.
   */
  readonly discoveredTools?: readonly string[];
  /**
   * Called once at run end with the tool names to carry: the run's discovered
   * set (seed first, then new ones), then the non-meta tools it used without
   * discovering them. A failed or interrupted run reports its discovered set only.
   */
  readonly onDiscoveredTools?: (names: readonly string[]) => void;
}

/** Session option: tool names a host restores into a rebuilt chat session. */
export interface InitialCarriedToolsOption {
  /**
   * Tool names an earlier turn of this conversation discovered or used, as read
   * back from `session.carriedTools()` before the session was dropped. They seed
   * the first turn's run so those tools are visible at its first iteration
   * (newest {@link DISCOVERED_TOOLS_CARRY_LIMIT} kept). Presentation only: a name
   * the run may not use is dropped before the first model call.
   */
  readonly initialCarriedTools?: readonly string[];
}

/** Spread-ready forwarder: the seed (when non-empty) and the report port of `o` when present, `{}` otherwise. */
export const discoveredToolsCarry = (o: DiscoveredToolsOption | undefined): DiscoveredToolsOption => ({
  ...(o?.discoveredTools && o.discoveredTools.length > 0 ? { discoveredTools: o.discoveredTools } : {}),
  ...(o?.onDiscoveredTools ? { onDiscoveredTools: o.onDiscoveredTools } : {}),
});

/** Keep the newest {@link DISCOVERED_TOOLS_CARRY_LIMIT} distinct non-empty names (input order is oldest first). */
const capNewest = (names: readonly unknown[]): string[] =>
  [...new Set(names.filter((n): n is string => typeof n === "string" && n.length > 0))].slice(-DISCOVERED_TOOLS_CARRY_LIMIT);

/**
 * The run-scope binding that seeds the run's discovered set: a fresh
 * tool-store bundle whose discovered set starts with `seed`. Empty or absent
 * seed ⇒ no binding (the slot's own fresh bundle applies).
 */
export const discoveredToolsBinding = (seed: readonly string[] | undefined): RunBinding[] => {
  const names = capNewest(seed ?? []);
  return names.length === 0
    ? []
    : [bindRun(runToolStoresSlot, { ...makeRunToolStoresSync(), discoveredTools: Ref.unsafeMake(new Set(names)) })];
};

/** The tool policy a run resolved before its first model call. */
export interface DiscoveredToolsPolicy {
  /** Tools registered for the run. */
  readonly registered: ReadonlySet<string>;
  /** The run's effective allowlist; empty ⇒ unrestricted unless `allowListRestricted` is true. */
  readonly allowed: readonly string[];
  /** True when an allowlist was explicitly configured (an empty `allowed` then fails closed). */
  readonly allowListRestricted?: boolean;
  /** Tools the run may never use. */
  readonly forbidden?: readonly string[];
}

/**
 * Drop discovered names the run may not use. Called once the run's tool policy
 * is resolved, before the first model call, so a carried name that is now
 * forbidden, outside the allowlist or no longer registered is neither offered
 * nor carried on. An empty set is left untouched; outside a run scope (no
 * seed is possible there) nothing is read.
 */
export const pruneDiscoveredTools = (policy: DiscoveredToolsPolicy): Effect.Effect<void> =>
  Effect.flatMap(currentRunContext, (run) =>
    run === null
      ? Effect.void
      : Effect.flatMap(currentDiscoveredToolsStore, (ref) =>
          Ref.update(ref, (set) => {
            if (set.size === 0) return set;
            const restricted = policy.allowListRestricted === true || policy.allowed.length > 0;
            const permitted = (n: string) => !restricted || matchesAllowedTool(n, policy.allowed);
            const forbidden = new Set(policy.forbidden ?? []);
            const kept = [...set].filter((n) => policy.registered.has(n) && permitted(n) && !forbidden.has(n));
            return kept.length === set.size ? set : new Set(kept);
          }),
        ),
  );

/**
 * The non-meta tool names a finished run called, in call order (first call
 * wins), read from its result's `metadata.runLedger`. A run that failed or was
 * interrupted has no result, so it contributes no used names (its discovered
 * set, seed included, is still reported).
 */
export const usedToolNamesOfExit = (exit: Exit.Exit<unknown, unknown>): string[] => {
  if (!Exit.isSuccess(exit)) return [];
  const value = exit.value;
  const metadata = typeof value === "object" && value !== null ? (value as { metadata?: unknown }).metadata : undefined;
  const ledger = typeof metadata === "object" && metadata !== null ? (metadata as { runLedger?: unknown }).runLedger : undefined;
  if (!Array.isArray(ledger)) return [];
  return [...new Set(deriveMetadataToolCalls(ledger).map((c) => c.name).filter((n) => !META_TOOLS.has(n)))];
};

/**
 * Run-end report, for `Effect.onExit` inside the run scope: hands `report` the
 * run's discovered set (seed first, then new ones) followed by the tools the
 * run used that it never discovered (tool-schema allocator spec rule 1: tools
 * used or discovered this run are carried across chat turns). Success or
 * failure alike; no port ⇒ nothing is read.
 */
export const reportCarriedTools =
  (report: DiscoveredToolsOption["onDiscoveredTools"]) =>
  <A, E>(exit: Exit.Exit<A, E>): Effect.Effect<void> =>
    report === undefined
      ? Effect.void
      : Effect.flatMap(currentDiscoveredToolsStore, (ref) =>
          Effect.map(Ref.get(ref), (set) => report([...new Set([...set, ...usedToolNamesOfExit(exit)])])),
        );

/**
 * The session's held carried tool names. Each turn seeds the run from it and
 * the run's report replaces it, so it holds the last turn's discovered and used tools,
 * capped to the newest {@link DISCOVERED_TOOLS_CARRY_LIMIT} names.
 */
export class DiscoveredToolsCarry {
  #names: readonly string[];
  /** @param initial names restored from storage (e.g. a rebuilt session); capped like any update. */
  constructor(initial?: readonly string[]) {
    this.#names = capNewest(initial ?? []);
  }
  /** Held names, oldest first. */
  get names(): readonly string[] {
    return this.#names;
  }
  /** Take a run's discovered set (oldest first). */
  update(names: readonly string[]): void {
    this.#names = capNewest(names);
  }
  /** Spread into a turn's run options: the held names as the seed, and the port the run reports through. */
  ports(): DiscoveredToolsOption {
    return { ...(this.#names.length > 0 ? { discoveredTools: this.#names } : {}), onDiscoveredTools: (names) => this.update(names) };
  }
}
