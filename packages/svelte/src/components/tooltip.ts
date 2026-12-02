import type { Action } from "svelte/action";
import { attachTooltip, type TooltipActionParam } from "@reactive-agents/ui-core";

export type { TooltipActionParam, TooltipOptions } from "@reactive-agents/ui-core";

/**
 * Tooltip action: `use:tooltip={"Delete run"}` on any element, in place of a native `title=`
 * (which ignores the theme, the type scale and keyboard focus).
 *
 * The bubble, its timing and its placement are ui-core's `attachTooltip` (one bubble for the whole
 * page, portalled to `<body>`; see there for the full behaviour). The bubble is styled by `.ra-tip`
 * in `@reactive-agents/svelte/styles.css` (import it once), themed by the `--ra-*` variables, and
 * carries `data-ra-tooltip` and `data-side` for host overrides.
 */
export const tooltip: Action<HTMLElement, TooltipActionParam> = (node, param) => attachTooltip(node, param);
