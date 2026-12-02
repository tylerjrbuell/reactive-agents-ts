import type { Directive } from "vue";
import { attachTooltip, type TooltipActionParam, type TooltipHandle } from "@reactive-agents/ui-core";

export type { TooltipActionParam, TooltipOptions } from "@reactive-agents/ui-core";

/**
 * Tooltip directive: `v-tooltip="'Delete run'"` on any element, in place of a native `title=`
 * (which ignores the theme, the type scale and keyboard focus).
 *
 * The bubble, its timing and its placement are ui-core's `attachTooltip` (one bubble for the whole
 * page, portalled to `<body>`; see there for the full behaviour). The bubble is styled by `.ra-tip`
 * in `@reactive-agents/vue/styles.css` (import it once), themed by the `--ra-*` variables, and
 * carries `data-ra-tooltip` and `data-side` for host overrides.
 */

const bound = new WeakMap<HTMLElement, TooltipHandle>();

/**
 * Vue directive: the shared tooltip on any element. Use it as
 * `<button v-tooltip="'Delete run'">` after `app.directive("tooltip", vTooltip)`, or locally with
 * `withDirectives(h("button"), [[vTooltip, "Delete run"]])`.
 */
export const vTooltip: Directive<HTMLElement, TooltipActionParam> = {
  mounted(el, binding) {
    bound.set(el, attachTooltip(el, binding.value));
  },
  updated(el, binding) {
    bound.get(el)?.update(binding.value);
  },
  unmounted(el) {
    bound.get(el)?.destroy();
    bound.delete(el);
  },
};
