/**
 * Icon registry context for the Vue components. The registry type, the built-in icon set and
 * `iconMarkup` live in `@reactive-agents/ui-core` (shared by every binding) and are re-exported
 * here; this file adds only the Vue provide/inject glue: the app hands over a registry (an `icons`
 * prop, or `provideIconRegistry` for a subtree) and ids it does not define fall back to the
 * built-in set.
 *
 * Registry values are static developer-supplied markup rendered with `innerHTML`. Never put user
 * or model text in a registry.
 */
import { inject, provide } from "vue";
import type { IconRegistry } from "@reactive-agents/ui-core";

export { RA_DEFAULT_ICONS, iconMarkup, type IconRegistry } from "@reactive-agents/ui-core";

const ICONS_KEY = Symbol.for("reactive-agents.vue.icons");

/** Make `registry` the icon registry of every component below the calling component. Call from `setup`. */
export function provideIconRegistry(registry: IconRegistry): void {
  provide(ICONS_KEY, registry);
}

/** The icon registry provided above the calling component (empty when none). Call from `setup`. */
export function useIconRegistry(): IconRegistry {
  return inject<IconRegistry>(ICONS_KEY, {});
}
