import * as React from "react";
import { iconMarkup, type IconRegistry } from "@reactive-agents/ui-core";

/**
 * Icon registry context for the drop-in blocks. Icons are plain string ids; wrap a subtree in
 * `<IconRegistryProvider icons={...}>` to map ids to your own markup, or pass `icons` to one block.
 * Ids the registry does not define fall back to the built-in set (`RA_DEFAULT_ICONS`).
 *
 * Registry values are static developer-supplied SVG markup. Never put user or model text in one.
 */
const IconContext = React.createContext<IconRegistry | undefined>(undefined);

/** Props of {@link IconRegistryProvider}. */
export interface IconRegistryProviderProps {
  /** Icon id to inner SVG markup (24x24 viewBox, stroked with `currentColor`). */
  readonly icons: IconRegistry;
  readonly children?: React.ReactNode;
}

/** Make `icons` the icon registry of every block below it. */
export function IconRegistryProvider({ icons, children }: IconRegistryProviderProps): React.ReactElement {
  return <IconContext.Provider value={icons}>{children}</IconContext.Provider>;
}

/** The icon registry in context (empty when none was set). */
export function useIconRegistry(): IconRegistry {
  return React.useContext(IconContext) ?? {};
}

/** Props of {@link RaIcon}. */
export interface RaIconProps {
  /** The icon id. */
  readonly name: string;
  /** Pixel size (square). Default 14. */
  readonly size?: number;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
}

/**
 * One icon by string id, drawn as inline SVG stroked with `currentColor`. The id resolves through
 * the `icons` prop, then the registry in context, then the built-in set. An unknown id renders
 * nothing. Always `aria-hidden`: the control around it carries the name. Hook: `data-ra-icon`.
 */
export function RaIcon({ name, size = 14, icons, className = "" }: RaIconProps): React.ReactElement | null {
  const inherited = useIconRegistry();
  const markup = iconMarkup(name, icons, inherited);
  if (markup === undefined) return null;
  return (
    <svg
      className={`ra-icon ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      data-ra-icon={name}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}
