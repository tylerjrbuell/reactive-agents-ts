import type { Action } from "svelte/action";
import { tooltip as raTooltip, type TooltipActionParam } from "@reactive-agents/svelte/components";
import type { TooltipParam } from "@reactive-agents/ui-core";
import { settings } from "../stores/settings.js";

/**
 * Cortex tooltip: `use:tooltip={"Delete run"}` on any element, in place of a native `title=`.
 * The behaviour (shared bubble, hover delay, keyboard focus, Escape, placement) is the
 * framework's `tooltip` action from `@reactive-agents/svelte/components`; its bubble is styled by
 * `.ra-tip` in the package stylesheet. This adapter adds the one Cortex-specific input: the
 * Settings, Appearance "Hover tooltips" switch, read each time a tooltip would open.
 */

export type { TooltipParam };

const enabled = (): boolean => settings.get().tooltipsEnabled !== false;

function withSetting(param: TooltipParam): TooltipActionParam {
  if (param === null || param === undefined || param === false) return param;
  return typeof param === "string" ? { text: param, enabled } : { ...param, enabled };
}

/** Svelte action: the framework tooltip, gated by the Hover tooltips setting. */
export const tooltip: Action<HTMLElement, TooltipParam> = (node, param) => {
  const inner = raTooltip(node, withSetting(param));
  return {
    update(next: TooltipParam) {
      inner?.update?.(withSetting(next));
    },
    destroy() {
      inner?.destroy?.();
    },
  };
};
