/**
 * Repair, not refuse (Skills Spec 12.5 F4). A native call to a permitted tool
 * that the think surface withheld still runs; this records its name in the
 * run's discovered set so the next iteration's surface keeps it, as if the
 * model had called discover-tools first. Disclosure never widens permission:
 * only names in the live catalog (the same set availableToolGuard reads) are
 * recorded, so an unknown name stays refused and unrecorded.
 */
import { Effect, Ref } from "effect";
import { currentDiscoveredToolsStore } from "@reactive-agents/tools";

/**
 * What the assistant-turn resolver resolves a call against: the think surface
 * plus the permitted catalog (deny-list removed), so a native call to a pruned
 * tool resolves and reaches act instead of vanishing as unresolved.
 */
export const resolvableSurface = <T extends { readonly name: string }>(
  universe: readonly T[],
  catalog: readonly T[],
  denied: readonly string[],
): readonly T[] => {
  const seen = new Set(universe.map((s) => s.name));
  return [...universe, ...catalog.filter((s) => !seen.has(s.name) && !denied.includes(s.name))];
};

/** Add `name` to the run's discovered set when it is cataloged but off the surface. */
export const recordRepairedCall = (
  name: string,
  surface: ReadonlySet<string>,
  catalog: readonly { readonly name: string }[],
): Effect.Effect<void> =>
  surface.has(name) || !catalog.some((s) => s.name === name)
    ? Effect.void
    : Effect.flatMap(currentDiscoveredToolsStore, (ref) => Ref.update(ref, (s) => new Set([...s, name])));
