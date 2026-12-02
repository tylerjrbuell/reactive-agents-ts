/**
 * Icon registry for the Vue components. Icons are plain string ids; the registry maps an id to
 * the inner markup of a 24x24 stroked SVG (paths, circles, rects). Components never import an
 * app's icon type: the app hands over a registry (an `icons` prop, or `provideIconRegistry` for a
 * subtree) and ids it does not define fall back to the small built-in set below.
 *
 * Registry values are static developer-supplied markup rendered with `innerHTML`. Never put user
 * or model text in a registry.
 */
import { inject, provide } from "vue";

/** Icon id to inner SVG markup (24x24 viewBox, stroked with `currentColor`). */
export type IconRegistry = Readonly<Record<string, string>>;

/** The ids the built-in components use, drawn on a 24x24 grid (the same set as the Svelte binding). */
export const RA_DEFAULT_ICONS: IconRegistry = {
  play: '<path d="M7 5v14l11-7z"/>',
  retry: '<path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.6"/><path d="M4 4v4.6h4.6"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  alert: '<path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17v.5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/>',
  bolt: '<path d="M13 3 5 14h6l-1 7 8-11h-6z"/>',
  "check-circle": '<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  "alert-circle": '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v5M12 16v.5"/>',
  send: '<path d="M5 12h13M13 6l6 6-6 6"/>',
  steps: '<path d="M4 7h10l-3-3M20 17H10l3 3"/>',
  back: '<path d="m15 6-6 6 6 6"/>',
  square: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  "check-square": '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
};

const ICONS_KEY = Symbol.for("reactive-agents.vue.icons");

/** Make `registry` the icon registry of every component below the calling component. Call from `setup`. */
export function provideIconRegistry(registry: IconRegistry): void {
  provide(ICONS_KEY, registry);
}

/** The icon registry provided above the calling component (empty when none). Call from `setup`. */
export function useIconRegistry(): IconRegistry {
  return inject<IconRegistry>(ICONS_KEY, {});
}

/** The markup for `id`: the first registry that defines it, then the built-in set; `undefined` when unknown. */
export function iconMarkup(id: string, ...registries: readonly (IconRegistry | undefined)[]): string | undefined {
  for (const r of registries) {
    const m = r?.[id];
    if (m !== undefined) return m;
  }
  return RA_DEFAULT_ICONS[id];
}
