/**
 * The tool disclosure a run gets when `rawConfig.tools.disclosure` is unset, for one model.
 * The framework decides it per tier (`auto` on local and mid, `discover` on large and
 * frontier); this asks the framework itself (`resolveProfile` for the model's tier, then
 * `defaultToolDisclosureMode`, the same two calls the builder and run envelope make), so the
 * UI picker marks the right "(default)" and never mirrors the tier table.
 */
import { defaultToolDisclosureMode, resolveProfile } from "@reactive-agents/reasoning";

/** Disclosure values the UI picker offers (`.withTools({ disclosure })`). */
export type DisclosureDefault = "auto" | "all" | "discover";

/** The framework's default disclosure for `model` on `provider`, in the picker's vocabulary. */
export function toolDisclosureDefaultFor(provider: string, model: string): DisclosureDefault {
  const mode = defaultToolDisclosureMode(resolveProfile(model, undefined, provider), provider);
  return mode === "full" ? "all" : mode === "discover" ? "discover" : "auto";
}
