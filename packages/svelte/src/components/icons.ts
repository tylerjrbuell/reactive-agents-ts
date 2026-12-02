/**
 * Icon registry context for the Svelte components. The registry type, the built-in icon set and
 * `iconMarkup` live in `@reactive-agents/ui-core` (shared by every binding) and are re-exported
 * here; this file adds only the Svelte context glue: the app hands over a registry (a prop, or
 * `setIconRegistry` for a subtree) and ids it does not define fall back to the built-in set.
 *
 * Registry values are static developer-supplied markup rendered with `{@html}`. Never put
 * user or model text in a registry.
 */
import { getContext, setContext } from "svelte";
import type { IconRegistry } from "@reactive-agents/ui-core";

export { RA_DEFAULT_ICONS, iconMarkup, type IconRegistry } from "@reactive-agents/ui-core";

const ICONS_KEY = Symbol.for("reactive-agents.svelte.icons");

/** Make `registry` the icon registry of every component below the calling component. Call during component init. */
export function setIconRegistry(registry: IconRegistry): void {
  setContext(ICONS_KEY, registry);
}

/** The icon registry in context (empty when none was set). Call during component init. */
export function getIconRegistry(): IconRegistry {
  return getContext<IconRegistry | undefined>(ICONS_KEY) ?? {};
}
