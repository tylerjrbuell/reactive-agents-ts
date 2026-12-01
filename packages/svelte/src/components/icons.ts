/**
 * Icon registry for the Svelte components. Icons are plain string ids; the registry maps an id to
 * the inner markup of a 24x24 stroked SVG (paths, circles, rects). Components never import an
 * app's icon type: the app hands over a registry (a prop, or `setIconRegistry` for a subtree) and
 * ids it does not define fall back to the small built-in set below.
 *
 * Registry values are static developer-supplied markup rendered with `{@html}`. Never put
 * user or model text in a registry.
 */
import { getContext, setContext } from "svelte";

/** Icon id to inner SVG markup (24x24 viewBox, stroked with `currentColor`). */
export type IconRegistry = Readonly<Record<string, string>>;

/** The ids the built-in components use, drawn on a 24x24 grid. */
export const RA_DEFAULT_ICONS: IconRegistry = {
  play: '<path d="M7 5v14l11-7z"/>',
  retry: '<path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.6"/><path d="M4 4v4.6h4.6"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
};

const ICONS_KEY = Symbol.for("reactive-agents.svelte.icons");

/** Make `registry` the icon registry of every component below the calling component. Call during component init. */
export function setIconRegistry(registry: IconRegistry): void {
  setContext(ICONS_KEY, registry);
}

/** The icon registry in context (empty when none was set). Call during component init. */
export function getIconRegistry(): IconRegistry {
  return getContext<IconRegistry | undefined>(ICONS_KEY) ?? {};
}

/** The markup for `id`: the first registry that defines it, then the built-in set; `undefined` when unknown. */
export function iconMarkup(id: string, ...registries: readonly (IconRegistry | undefined)[]): string | undefined {
  for (const r of registries) {
    const m = r?.[id];
    if (m !== undefined) return m;
  }
  return RA_DEFAULT_ICONS[id];
}
